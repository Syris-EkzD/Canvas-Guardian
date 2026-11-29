const { createCipheriv, createDecipheriv, randomBytes } = require("node:crypto");
const { CoreError } = require("./core-errors");
const fail=()=>{throw new CoreError("SERVICE_UNAVAILABLE");};
const validText=(x,n)=>typeof x==="string"&&x.length>0&&Buffer.byteLength(x)<=n;
function metadata(m) {
  if(!m||!validText(m.owner,256)||!validText(m.id,128)||
    !["canvas-oauth","canvas-developer"].includes(m.type)||!Number.isSafeInteger(m.revision)||m.revision<1)fail();
  return [m.owner,m.id,m.type,m.revision];
}
function decode(value,size,max=size) {
  if(typeof value!=="string"||value.length>Math.ceil(max*4/3)||!/^[A-Za-z0-9_-]+$/.test(value))fail();
  const bytes=Buffer.from(value,"base64url");
  if(bytes.length<size||bytes.length>max||bytes.toString("base64url")!==value)fail();
  return bytes;
}
function createVault({keys,activeVersion}) {
  if(!(keys instanceof Map)||!Number.isSafeInteger(activeVersion)||activeVersion<1)fail();
  const material=new Map();
  for(const [v,key] of keys) {
    if(!Number.isSafeInteger(v)||v<1||!Buffer.isBuffer(key)||key.length!==32)fail();
    material.set(v,Buffer.from(key));
  }
  if(!material.has(activeVersion))fail();
  function aad(meta,v){return Buffer.from(JSON.stringify(["guardian-vault",1,v,...metadata(meta)]));}
  function seal(meta,value) {
    try {
      const payload=Buffer.from(JSON.stringify(value));
      if(!payload.length||payload.length>16384)fail();
      const nonce=randomBytes(12), cipher=createCipheriv("aes-256-gcm",material.get(activeVersion),nonce);
      cipher.setAAD(aad(meta,activeVersion));
      const ciphertext=Buffer.concat([cipher.update(payload),cipher.final()]);
      return JSON.stringify({v:1,keyVersion:activeVersion,nonce:nonce.toString("base64url"),
        ciphertext:ciphertext.toString("base64url"),tag:cipher.getAuthTag().toString("base64url")});
    } catch {fail();}
  }
  function open(meta,envelope) {
    try {
      if(typeof envelope!=="string"||envelope.length>24000)fail();
      const e=JSON.parse(envelope);
      if(!e||Object.keys(e).sort().join(",")!=="ciphertext,keyVersion,nonce,tag,v"||e.v!==1||
        !Number.isSafeInteger(e.keyVersion)||!material.has(e.keyVersion))fail();
      const d=createDecipheriv("aes-256-gcm",material.get(e.keyVersion),decode(e.nonce,12));
      d.setAAD(aad(meta,e.keyVersion));d.setAuthTag(decode(e.tag,16));
      return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat([d.update(decode(e.ciphertext,1,16384)),d.final()])));
    }catch{fail();}
  }
  return Object.freeze({seal,open,reencrypt:(meta,envelope)=>seal(meta,open(meta,envelope))});
}
// Server-internal only; callers establish authority before using the resolver.
function createSecretStore(db,vault) {
  function get(meta) {
    metadata(meta);
    const row=db.prepare("SELECT * FROM p2_credentials WHERE id=? AND owner_scope=? AND type=? AND revision=?")
      .get(meta.id,meta.owner,meta.type,meta.revision);
    if(!row)fail();
    return vault.open(meta,row.envelope);
  }
  function insert(meta,value) {
    const envelope=vault.seal(meta,value);
    db.prepare("INSERT INTO p2_credentials VALUES (?,?,?,?,?)").run(meta.id,meta.owner,meta.type,meta.revision,envelope);
  }
  function replace(meta,next,value) {
    if(next!==meta.revision+1)fail();
    const envelope=vault.seal({...meta,revision:next},value);
    if(db.prepare("UPDATE p2_credentials SET revision=?,envelope=? WHERE id=? AND owner_scope=? AND type=? AND revision=?")
      .run(next,envelope,meta.id,meta.owner,meta.type,meta.revision).changes!==1)fail();
  }
  function remove(meta) {
    if(db.prepare("DELETE FROM p2_credentials WHERE id=? AND owner_scope=? AND type=? AND revision=?")
      .run(meta.id,meta.owner,meta.type,meta.revision).changes!==1)fail();
  }
  // Disconnect/cancel must invalidate local access even if a record is
  // absent or its metadata is damaged. Never delete a different scope.
  function discard(meta) {
    return db.prepare("DELETE FROM p2_credentials WHERE id=? AND owner_scope=? AND type=? AND revision=?")
      .run(meta.id,meta.owner,meta.type,meta.revision).changes===1;
  }
  return Object.freeze({get,insert,replace,remove,discard});
}
module.exports={createVault,createSecretStore};
