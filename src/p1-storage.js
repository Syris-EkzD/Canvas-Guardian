const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const Database = require("better-sqlite3");
const { CoreError } = require("./core-errors");
const { integrity, verifySchema, initializeAcademicSchema } = require("./core-schema");
const { createAcademicState } = require("./core-academic-state");
const { readStatus } = require("./core-read-state");
const { configuredOrigin, canonicalId } = require("./core-canvas");
const IDENTITY_SQL = "CREATE TABLE p1_identity (slot INTEGER PRIMARY KEY CHECK(slot=1),account_id TEXT NOT NULL UNIQUE,user_id TEXT NOT NULL UNIQUE)";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const unavailable = () => { throw new CoreError("SERVICE_UNAVAILABLE"); };
const mismatch = () => { throw new CoreError("ACCOUNT_UNVERIFIED"); };

function protectedRoot(root) {
  try {
    if (typeof root !== "string" || !path.isAbsolute(root) || path.normalize(root) !== root ||
        fs.realpathSync(root) !== root || path.relative(path.resolve(__dirname, ".."), root).split(path.sep)[0] !== "..") unavailable();
    const s = fs.statSync(root);
    if (!s.isDirectory() || (s.mode & 0o077) !== 0 || s.uid !== process.getuid()) unavailable();
    return root;
  } catch { unavailable(); }
}
function checkedFile(file) {
  try {
    protectedRoot(path.dirname(file));
    const s = fs.lstatSync(file);
    if (!s.isFile() || fs.realpathSync(file) !== file || (s.mode & 0o077) !== 0 ||
        s.uid !== process.getuid()) unavailable();
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      try {
        const sidecar = fs.lstatSync(file + suffix);
        if (!sidecar.isFile() || sidecar.uid !== process.getuid() || (sidecar.mode & 0o077) !== 0) unavailable();
      } catch (e) { if (e.code !== "ENOENT") throw e; }
    }
  } catch { unavailable(); }
}
function openExisting(file, readonly = false) {
  checkedFile(file);
  let db;
  try {
    db = new Database(file, { fileMustExist: true, readonly, timeout: 250 });
    db.pragma("foreign_keys = ON");
    if(db.pragma("foreign_keys",{simple:true})!==1) unavailable();
    return db;
  } catch { db?.close(); unavailable(); }
}
// Publish a completed SQLite file without overwriting an existing destination.
// Interrupted unpublished staging files are never interpreted as account DBs.
function publishNew(file, initialize) {
  protectedRoot(path.dirname(file));
  const stage = path.join(path.dirname(file), ".stage-" + randomUUID());
  let db;
  try {
    fs.closeSync(fs.openSync(stage, "wx", 0o600));
    db = openExisting(stage);
    db.transaction(() => initialize(db)).immediate();
    integrity(db);
    db.close(); db = null;
    const fd = fs.openSync(stage, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.linkSync(stage, file);
    const dir = fs.openSync(path.dirname(file), "r");
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } finally {
    db?.close();
    try { fs.unlinkSync(stage); } catch (e) { if (e.code !== "ENOENT") throw e; }
  }
}
function accountPath(root, accountId) {
  if (typeof accountId !== "string" || !UUID.test(accountId)) mismatch();
  return path.join(protectedRoot(root), accountId + ".db");
}
function identity(db, accountId, userId) {
  const entry=db.prepare("SELECT type,sql FROM sqlite_master WHERE name='p1_identity'").get();
  if(entry?.type!=="table"||entry.sql!==IDENTITY_SQL) unavailable();
  const rows = db.prepare("SELECT slot,account_id,user_id FROM p1_identity").all();
  if (rows.length !== 1 || rows[0].slot !== 1 || rows[0].account_id !== accountId ||
      rows[0].user_id !== userId || db.pragma("user_version", {simple: true}) !== 1) mismatch();
}
function openAccount(root, row, readonly = true) {
  const db = openExisting(accountPath(root, row.account_id), readonly);
  try { identity(db, row.account_id, row.user_id); integrity(db); return db; }
  catch (e) { db.close(); if (e instanceof CoreError) throw e; unavailable(); }
}
function provisionAccount(root, row) {
  if (row.storage_status !== "pending") unavailable();
  const file = accountPath(root, row.account_id);
  // Only pending accounts may publish a new file; a pre-existing file MUST
  // already carry the same identity and empty unbound schema.
  try {
    fs.lstatSync(file);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    try {
      publishNew(file, db => {
        db.exec(IDENTITY_SQL); db.pragma("user_version=1");
        db.prepare("INSERT INTO p1_identity VALUES (1,?,?)").run(row.account_id,row.user_id);
      });
    } catch (e) { if (e.code !== "EEXIST") throw e; }
  }
  const db = openAccount(root,row);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    if (tables.length !== 1 || tables[0].name !== "p1_identity") unavailable();
  } finally { db.close(); }
}
function bindingFor(root,row) {
  if (row.storage_status !== "ready" || row.lifecycle !== "active" || row.connection_status !== "verified")
    mismatch();
  try {
    if (!UUID.test(row.user_id) || !UUID.test(row.binding_id) ||
      configuredOrigin(row.canvas_origin)!==row.canvas_origin || canonicalId(row.canvas_profile_id)!==row.canvas_profile_id ||
      !Number.isSafeInteger(row.binding_revision) || row.binding_revision<1) mismatch();
  } catch { mismatch(); }
  return {ownerId:row.user_id,accountId:row.account_id,canvasOrigin:row.canvas_origin,
    canvasProfileId:row.canvas_profile_id,statePath:accountPath(root,row.account_id)};
}
function accountAcademic(root,row,checkBinding) {
  const binding = bindingFor(root,row);
  return createAcademicState({binding,
    checkBinding,
    openVerifiedState: (write) => {
      if (write) unavailable();
      return openAccount(root,row);
    }});
}
// Explicit initialization for a separately verified binding. P2 resumes a
// previously committed account schema without reinitializing or replacing data.
function verifyBoundAccount(root,row) {
  const binding=bindingFor(root,row), db=openAccount(root,row);
  try{verifySchema(db,binding);readStatus(db);integrity(db);}
  finally{db.close();}
}
function initializeBoundAccount(root,row,now) {
  const binding = bindingFor(root,row);
  const db = openAccount(root,row,false);
  try {
    db.transaction(() => {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
      if(tables.some(t=>t.name==="guardian_schema_migrations")) {
        verifySchema(db,binding);readStatus(db);integrity(db);return;
      }
      if (tables.length !== 1 || tables[0].name !== "p1_identity") unavailable();
      initializeAcademicSchema(db,binding,now);
      // No monitoring or integration consent exists for a new account.
      db.exec("CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO app_settings VALUES ('monitoring_state','stopped'),('calendar_sync_enabled','false')");
      verifySchema(db,binding);
      integrity(db);
    }).immediate();
  } finally { db.close(); }
}
module.exports = { protectedRoot, openExisting, publishNew, accountPath, openAccount,
  provisionAccount, bindingFor, accountAcademic, initializeBoundAccount, verifyBoundAccount };
