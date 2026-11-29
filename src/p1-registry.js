const path = require("node:path");
const { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } = require("node:crypto");
const { promisify } = require("node:util");
const { CoreError } = require("./core-errors");
const { integrity } = require("./core-schema");
const { P2_SCHEMA } = require("./p2-schema");
const { createP2Lifecycle } = require("./p2-lifecycle");
const { protectedRoot, openExisting, publishNew, provisionAccount, bindingFor,
  accountAcademic } = require("./p1-storage");

const MIN = 60_000, DAY = 24 * 60 * MIN;
const INVITE_TTL = DAY, ACCESS_TTL = 15 * MIN, REFRESH_ABSOLUTE = 30 * DAY, REFRESH_IDLE = 14 * DAY;
const SESSION_LIMIT = 8, KDF = { N: 2 ** 17, r: 8, p: 1, maxmem: 192 * 1024 * 1024 };
const derive = promisify(scrypt);
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest = value => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const fail = code => { throw new CoreError(code); };
const validToken = value => typeof value === "string" && TOKEN.test(value);
const validName = value => typeof value === "string" && /^[a-z0-9][a-z0-9_.-]{2,63}$/.test(value);
// Creation/recovery policy is independent of the existing scrypt-v1 hash format.
const validPassword = value => typeof value === "string" && value.isWellFormed() &&
  [...value].length >= 15 && Buffer.byteLength(value) <= 256;
const validLoginPassword = value => validPassword(value) ||
  (typeof value === "string" && Buffer.byteLength(value) >= 12 && Buffer.byteLength(value) <= 128);
const validId = value => typeof value === "string" && UUID.test(value);
const registryFile = root => path.join(protectedRoot(root), "registry.sqlite");

const SCHEMA = [
  "CREATE TABLE users (user_id TEXT PRIMARY KEY NOT NULL, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, recovery_digest TEXT NOT NULL UNIQUE, role TEXT NOT NULL CHECK(role IN ('owner','member')), auth_version INTEGER NOT NULL CHECK(auth_version>=1), academic_read INTEGER NOT NULL CHECK(academic_read IN (0,1)))",
  "CREATE UNIQUE INDEX one_owner ON users(role) WHERE role='owner'",
  "CREATE TABLE accounts (account_id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL UNIQUE REFERENCES users(user_id), lifecycle TEXT NOT NULL CHECK(lifecycle IN ('active','suspended')), storage_status TEXT NOT NULL CHECK(storage_status IN ('pending','ready')), connection_status TEXT NOT NULL CHECK(connection_status IN ('unconnected','verified')), timezone TEXT NOT NULL, binding_id TEXT UNIQUE, canvas_origin TEXT, canvas_profile_id TEXT, binding_revision INTEGER NOT NULL DEFAULT 0 CHECK(binding_revision>=0), UNIQUE(canvas_origin,canvas_profile_id), CHECK((connection_status='unconnected' AND binding_id IS NULL AND canvas_origin IS NULL AND canvas_profile_id IS NULL AND binding_revision=0) OR (connection_status='verified' AND binding_id IS NOT NULL AND canvas_origin IS NOT NULL AND canvas_profile_id IS NOT NULL AND binding_revision>=1)))",
  "CREATE TABLE invites (digest TEXT PRIMARY KEY NOT NULL, issued_by TEXT NOT NULL REFERENCES users(user_id), expires_at INTEGER NOT NULL, consumed_at INTEGER, revoked_at INTEGER)",
  "CREATE TABLE sessions (session_id TEXT PRIMARY KEY NOT NULL, device_id TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL REFERENCES users(user_id), auth_version INTEGER NOT NULL, access_digest TEXT NOT NULL UNIQUE, access_expires INTEGER NOT NULL, refresh_digest TEXT NOT NULL UNIQUE, absolute_expires INTEGER NOT NULL, idle_expires INTEGER NOT NULL, revoked_at INTEGER)",
  "CREATE TABLE spent_refresh (digest TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(session_id))",
];
function initializeRegistry(root) {
  publishNew(registryFile(root), db => {
    for (const sql of SCHEMA) db.exec(sql);
    db.pragma("user_version = 1");
  });
}
function verifyRegistrySchema(db,version) {
  integrity(db);
  const expected=version===1?SCHEMA:version===2?[...SCHEMA,...P2_SCHEMA]:null;
  const schema=db.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL").all().map(x=>x.sql);
  if(!expected||schema.length!==expected.length||expected.some(sql=>!schema.includes(sql)))fail("SERVICE_UNAVAILABLE");
}
// Explicit local synthetic migration; never called by openRegistry or HTTP.
function migrateP2Registry(root) {
  const db=openExisting(registryFile(root));
  try{
    return db.transaction(()=>{
      const version=db.pragma("user_version",{simple:true});
      verifyRegistrySchema(db,version);
      if(version===2)return {version:2,migrated:false};
      for(const sql of P2_SCHEMA)db.exec(sql);
      // Existing P1 synthetic verified identities reserve history, but cannot
      // become connected without an OAuth credential and identity validation.
      db.exec("INSERT INTO p2_bindings(account_id,binding_id,origin,profile_id,status,operation_revision) "+
        "SELECT account_id,binding_id,canvas_origin,canvas_profile_id,'reauthorization',0 FROM accounts WHERE connection_status='verified'");
      db.pragma("user_version=2");
      verifyRegistrySchema(db,2);
      return {version:2,migrated:true};
    }).immediate();
  }finally{db.close();}
}
function openRegistry(root, { now = Date.now, monotonic = () => require("node:perf_hooks").performance.now(),
  afterProvision = () => {}, p2: p2Options } = {}) {
  const db = openExisting(registryFile(root));
  const version=db.pragma("user_version",{simple:true});
  try {
    verifyRegistrySchema(db,version);
    if((version===2)!==!!p2Options)fail("SERVICE_UNAVAILABLE");
    if(db.pragma("journal_mode = WAL",{simple:true})!=="wal") fail("SERVICE_UNAVAILABLE");
  } catch (e) { db.close(); throw e; }
  const tx = work => db.transaction(work).immediate();
  const account = id => db.prepare("SELECT * FROM accounts WHERE account_id=?").get(id);
  const user = id => db.prepare("SELECT * FROM users WHERE user_id=?").get(id);
  const byName = name => db.prepare("SELECT * FROM users WHERE username=?").get(name);
  const userAccount = id => db.prepare("SELECT * FROM accounts WHERE user_id=?").get(id);
  const session = id => db.prepare("SELECT * FROM sessions WHERE session_id=?").get(id);
  const requireOwner = id => {
    const u = user(id), a = userAccount(id);
    if (!u || u.role !== "owner" || a?.lifecycle !== "active" || a.storage_status !== "ready") fail("FORBIDDEN");
  };
  let kdfBusy = false, window = monotonic(), attempts = 0;
  const names = new Map();
  function limit(name) {
    const t = monotonic();
    if (t < window || t - window >= MIN) { window=t; attempts=0; names.clear(); }
    if (++attempts > 20) throw new CoreError("RATE_LIMITED",60);
    const count = (names.get(name) ?? 0) + 1;
    names.set(name,count);
    if (count > 5) throw new CoreError("RATE_LIMITED",60);
  }
  async function kdf(password, salt) {
    if (kdfBusy) throw new CoreError("RATE_LIMITED",1);
    kdfBusy = true;
    try { return await derive(password,salt,32,KDF); }
    finally { kdfBusy = false; }
  }
  async function hashPassword(password) {
    if (!validPassword(password)) fail("INVALID_REQUEST");
    const salt = randomBytes(16);
    const key = await kdf(password,salt);
    return "scrypt-v1$" + salt.toString("hex") + "$" + key.toString("hex");
  }
  async function matches(password, encoded) {
    const match = /^scrypt-v1\$([0-9a-f]{32})\$([0-9a-f]{64})$/.exec(encoded ?? "");
    const salt = match ? Buffer.from(match[1],"hex") : Buffer.alloc(16);
    const expected = match ? Buffer.from(match[2],"hex") : Buffer.alloc(32);
    const actual = await kdf(password,salt);
    return timingSafeEqual(actual,expected) && !!match;
  }
  function insertUser(username,passwordHash,role,recovery) {
    if (byName(username)) fail("INVALID_REQUEST");
    const userId = randomUUID(), accountId = randomUUID();
    db.prepare("INSERT INTO users VALUES (?,?,?,?,?,1,1)").run(userId,username,passwordHash,digest(recovery),role);
    db.prepare("INSERT INTO accounts(account_id,user_id,lifecycle,storage_status,connection_status,timezone) VALUES (?,?,'active','pending','unconnected','Asia/Manila')")
      .run(accountId,userId);
    return {userId,accountId,recoveryCode:recovery};
  }
  // Explicit local recovery of pending provisioning only. A ready account
  // never re-enters pending, even when its file has disappeared.
  function resumeProvisioning(accountId) {
    if (!validId(accountId)) fail("INVALID_REQUEST");
    const row = account(accountId);
    if (!row || row.storage_status !== "pending") fail("SERVICE_UNAVAILABLE");
    provisionAccount(root,row);
    afterProvision(accountId);
    tx(() => {
      const latest = account(accountId);
      if (!latest || latest.user_id !== row.user_id || latest.storage_status !== "pending") fail("SERVICE_UNAVAILABLE");
      db.prepare("UPDATE accounts SET storage_status='ready' WHERE account_id=?").run(accountId);
    });
  }
  async function bootstrapOwner(username,password) {
    if (!validName(username)) fail("INVALID_REQUEST");
    const hash = await hashPassword(password);
    const result = tx(() => {
      if (db.prepare("SELECT 1 FROM users LIMIT 1").get()) fail("FORBIDDEN");
      return insertUser(username,hash,"owner",token());
    });
    resumeProvisioning(result.accountId);
    return result;
  }
  function issueInvite(ownerId) {
    return tx(() => {
      requireOwner(ownerId);
      const invite = token(), expiresAt = now()+INVITE_TTL;
      db.prepare("INSERT INTO invites VALUES (?,?,?,NULL,NULL)").run(digest(invite),ownerId,expiresAt);
      return {invite,expiresAt:new Date(expiresAt).toISOString()};
    });
  }
  function revokeInvite(ownerId,invite) {
    if (!validToken(invite)) fail("INVALID_REQUEST");
    tx(() => {
      requireOwner(ownerId);
      db.prepare("UPDATE invites SET revoked_at=? WHERE digest=? AND consumed_at IS NULL AND revoked_at IS NULL")
        .run(now(),digest(invite));
    });
  }
  function usableInvite(invite) {
    const row = db.prepare("SELECT * FROM invites WHERE digest=?").get(digest(invite));
    return row && row.consumed_at === null && row.revoked_at === null && now() < row.expires_at;
  }
  async function redeem(invite,username,password) {
    limit(validName(username)?username:"invalid");
    if (!validToken(invite) || !validName(username) || !validPassword(password) || !usableInvite(invite))
      fail("INVALID_REQUEST");
    const hash = await hashPassword(password);
    const result = tx(() => {
      if (!usableInvite(invite)) fail("INVALID_REQUEST");
      const result = insertUser(username,hash,"member",token());
      db.prepare("UPDATE invites SET consumed_at=? WHERE digest=?").run(now(),digest(invite));
      return result;
    });
    resumeProvisioning(result.accountId);
    return result;
  }
  function issueTokens(userRow,existing) {
    const at = now(), accessToken=token(), refreshToken=token();
    const sessionId=existing?.session_id ?? randomUUID(), deviceId=existing?.device_id ?? randomUUID();
    const absolute=existing?.absolute_expires ?? at+REFRESH_ABSOLUTE;
    const accessExpires=Math.min(at+ACCESS_TTL,absolute), idle=Math.min(at+REFRESH_IDLE,absolute);
    if (existing) {
      db.prepare("INSERT INTO spent_refresh VALUES (?,?)").run(existing.refresh_digest,sessionId);
      db.prepare("UPDATE sessions SET access_digest=?,access_expires=?,refresh_digest=?,idle_expires=? WHERE session_id=?")
        .run(digest(accessToken),accessExpires,digest(refreshToken),idle,sessionId);
    } else {
      db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,NULL)").run(sessionId,deviceId,userRow.user_id,
        userRow.auth_version,digest(accessToken),accessExpires,digest(refreshToken),absolute,idle);
    }
    return {sessionId,deviceId,accessToken,refreshToken,accessExpiresAt:new Date(accessExpires).toISOString(),
      refreshExpiresAt:new Date(idle).toISOString(),refreshAbsoluteExpiresAt:new Date(absolute).toISOString()};
  }
  async function login(username,password) {
    limit(validName(username)?username:"invalid");
    if (!validName(username) || !validLoginPassword(password)) fail("UNAUTHENTICATED");
    const before=byName(username);
    if (!await matches(password,before?.password_hash)) fail("UNAUTHENTICATED");
    return tx(() => {
      const u=byName(username),a=u && userAccount(u.user_id);
      if (!u || u.password_hash!==before.password_hash || u.auth_version!==before.auth_version ||
          a?.lifecycle!=="active" || a.storage_status!=="ready") fail("UNAUTHENTICATED");
      const at=now();
      const count=db.prepare("SELECT count(*) n FROM sessions WHERE user_id=? AND revoked_at IS NULL AND absolute_expires>? AND idle_expires>?")
        .get(u.user_id,at,at).n;
      if(count>=SESSION_LIMIT) throw new CoreError("RATE_LIMITED",60);
      return issueTokens(u);
    });
  }
  function activeSession(s) {
    if (!s || s.revoked_at!==null || now()>=s.absolute_expires || now()>=s.idle_expires) return null;
    const u=user(s.user_id), a=userAccount(s.user_id);
    if (!u || u.auth_version!==s.auth_version || a?.lifecycle!=="active" || a.storage_status!=="ready") return null;
    return {u,a};
  }
  function refresh(refreshToken) {
    if (!validToken(refreshToken)) fail("UNAUTHENTICATED");
    const result=tx(() => {
      const hash=digest(refreshToken);
      const spent=db.prepare("SELECT session_id FROM spent_refresh WHERE digest=?").get(hash);
      if (spent) {
        db.prepare("UPDATE sessions SET revoked_at=COALESCE(revoked_at,?) WHERE session_id=?").run(now(),spent.session_id);
        return null; // Commit revocation BEFORE reporting the denial.
      }
      const s=db.prepare("SELECT * FROM sessions WHERE refresh_digest=?").get(hash);
      const current=activeSession(s);
      return current ? issueTokens(current.u,s) : null;
    });
    if (!result) fail("UNAUTHENTICATED");
    return result;
  }
  // Opaque in-process lease: never serialize the digest or retain a raw bearer.
  const leases = new WeakMap();
  function authenticate(header,requiredScope="academic:read") {
    if (typeof header!=="string" || !header.startsWith("Bearer ") || !validToken(header.slice(7))) fail("UNAUTHENTICATED");
    const s=db.prepare("SELECT * FROM sessions WHERE access_digest=?").get(digest(header.slice(7)));
    const current=activeSession(s);
    if (!current || now()>=s.access_expires) fail("UNAUTHENTICATED");
    const {u,a}=current;
    const scopes=["connection:manage:self","session:manage:self"];
    if (u.academic_read===1) scopes.push("academic:read");
    if (!scopes.includes(requiredScope)) fail("FORBIDDEN");
    const principal = Object.freeze({userId:u.user_id,accountId:a.account_id,deviceId:s.device_id,sessionId:s.session_id,
      role:u.role,scopes:Object.freeze(scopes),authVersion:u.auth_version});
    leases.set(principal,s.access_digest);
    return principal;
  }
  function assertPrincipal(principal,scope) {
    const s=session(principal.sessionId), current=activeSession(s);
    if (!current || s.device_id!==principal.deviceId || s.user_id!==principal.userId ||
        current.a.account_id!==principal.accountId || current.u.auth_version!==principal.authVersion ||
        now()>=s.access_expires || leases.get(principal)!==s.access_digest) fail("UNAUTHENTICATED");
    if (scope==="academic:read" && current.u.academic_read!==1) fail("FORBIDDEN");
    return current.a;
  }
  // Callback authority is reconstructed ONLY from a durable server-owned
  // attempt, not a caller-supplied principal. Access rotation is irrelevant;
  // family expiry/revocation and authVersion still apply.
  function assertFamily(authority) {
    const s=session(authority.sessionId),current=activeSession(s);
    if(!current||s.device_id!==authority.deviceId||s.user_id!==authority.userId||
      current.a.account_id!==authority.accountId||current.u.auth_version!==authority.authVersion)
      fail("UNAUTHENTICATED");
    return current.a;
  }
  let canvas;
  if(version===2){
    try{canvas=createP2Lifecycle({db,root,now,tx,assertPrincipal,assertFamily,account,options:p2Options});}
    catch(error){db.close();throw error;}
  }
  function connection(principal) {
    const a=assertPrincipal(principal);
    return {userId:principal.userId,accountId:a.account_id,role:principal.role,timezone:a.timezone,
      lifecycleStatus:a.lifecycle,connectionStatus:canvas?canvas.connectionStatus(a):a.connection_status,...(canvas?{academicSyncStatus:canvas.syncStatus(a),oauthAttempt:canvas.attemptStatus(a),bindingRevision:a.binding_revision,canvasOrigin:a.canvas_origin}:{}),storageStatus:a.storage_status,storageHealth:"unverified"};
  }
  function revokeDevice(principal,deviceId) {
    if(!validId(deviceId)) fail("INVALID_REQUEST");
    tx(() => {
      assertPrincipal(principal);
      const changed=db.prepare("UPDATE sessions SET revoked_at=COALESCE(revoked_at,?) WHERE user_id=? AND device_id=?")
        .run(now(),principal.userId,deviceId);
      if (!changed.changes) fail("NOT_FOUND");
    });
  }
  function suspend(ownerId,accountId) {
    tx(() => {
      requireOwner(ownerId);
      const a=account(accountId);
      if (!a || a.user_id===ownerId) fail("FORBIDDEN");
      db.prepare("UPDATE accounts SET lifecycle='suspended' WHERE account_id=?").run(accountId);
      db.prepare("UPDATE users SET auth_version=auth_version+1 WHERE user_id=?").run(a.user_id);
      db.prepare("UPDATE sessions SET revoked_at=COALESCE(revoked_at,?) WHERE user_id=?").run(now(),a.user_id);
    });
  }
  async function recover(username,recoveryCode,password) {
    limit(validName(username)?username:"invalid");
    if(!validName(username)||!validToken(recoveryCode)||!validPassword(password)) fail("UNAUTHENTICATED");
    const hash=await hashPassword(password);
    return tx(() => {
      const u=byName(username);
      if(!u || userAccount(u.user_id)?.lifecycle!=="active" ||
        !timingSafeEqual(Buffer.from(u.recovery_digest,"hex"),Buffer.from(digest(recoveryCode),"hex"))) fail("UNAUTHENTICATED");
      const next=token();
      db.prepare("UPDATE users SET password_hash=?,recovery_digest=?,auth_version=auth_version+1 WHERE user_id=?")
        .run(hash,digest(next),u.user_id);
      db.prepare("UPDATE sessions SET revoked_at=COALESCE(revoked_at,?) WHERE user_id=?").run(now(),u.user_id);
      return {recoveryCode:next};
    });
  }
  function resolveAcademic(principal) {
    const row=canvas?canvas.checkRead(principal):assertPrincipal(principal,"academic:read");
    const binding=bindingFor(root,row);
    const checkBinding=() => {
      const latest=canvas?canvas.checkRead(principal):assertPrincipal(principal,"academic:read");
      if (JSON.stringify(bindingFor(root,latest))!==JSON.stringify(binding) ||
        latest.binding_id!==row.binding_id || latest.binding_revision!==row.binding_revision) fail("ACCOUNT_UNVERIFIED");
    };
    const academic=accountAcademic(root,row,checkBinding);
    return {accountId:row.account_id,principalOrJob:principal,lifecycleStatus:row.lifecycle,
      storageHandle:academic,timezone:row.timezone,optionalVerifiedCanvasBinding:{
        bindingId:row.binding_id,accountId:row.account_id,origin:row.canvas_origin,profileId:row.canvas_profile_id,
        status:row.connection_status,revision:row.binding_revision}};
  }
  return {bootstrapOwner,issueInvite,revokeInvite,redeem,resumeProvisioning,login,refresh,authenticate,
    connection,revokeDevice,suspend,recover,resolveAcademic,assertPrincipal,...(canvas?{canvas}:{}),close:()=>db.close()};
}
module.exports={initializeRegistry,migrateP2Registry,openRegistry};
