const {test,before,after}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const net=require("node:net");
const http=require("node:http");
const {createHash,randomUUID}=require("node:crypto");
const {initializeRegistry,openRegistry}=require("../src/p1-registry");
const {accountPath,openExisting,openAccount,initializeBoundAccount}=require("../src/p1-storage");
const {createAcademicState}=require("../src/core-academic-state");
const {startP1Api}=require("../src/p1-api");

const initial=Date.parse("2026-11-29T12:00:00Z"), MIN=60_000, DAY=1440*MIN;
const password="synthetic-P1-password";
const otherPassword="synthetic-P1-changed";
const hash=x=>createHash("sha256").update(x).digest("hex");
const rejectsCode=(fn,code)=>assert.rejects(fn,e=>e.code===code);
const throwsCode=(fn,code)=>assert.throws(fn,e=>e.code===code);
const headers=token=> "Bearer "+token;

// Process-local outbound guard. Real loopback HTTP only; external TCP/fetch
// fails explicitly. This is not runner-wide network isolation.
const originalConnect=net.Socket.prototype.connect, originalFetch=global.fetch;
before(()=>{
  net.Socket.prototype.connect=function(...args){
    const opts=Array.isArray(args[0])?args[0][0]:args[0];
    if(!opts||typeof opts!=="object"||opts.host!=="127.0.0.1")
      throw Error("P1 fixture blocked outbound TCP");
    return originalConnect.apply(this,args);
  };
  global.fetch=(url,options)=>{
    const target=new URL(url);
    if(target.protocol!=="http:"||target.hostname!=="127.0.0.1"||target.username||target.password)
      throw Error("P1 fixture blocked outbound fetch");
    return originalFetch(url,{...options,redirect:"error"});
  };
});
after(()=>{net.Socket.prototype.connect=originalConnect;global.fetch=originalFetch;});

async function fixture(t,options={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"cg-p1-"));
  const clock={at:initial,tick:0};
  const now=()=>clock.at,monotonic=()=>clock.tick;
  initializeRegistry(root);
  let registry=openRegistry(root,{now,monotonic,...options}), app;
  const local=work=>{
    const db=openExisting(path.join(root,"registry.sqlite"));
    try{return work(db);}finally{db.close();}
  };
  t.after(async()=>{await app?.stop();registry.close();fs.rmSync(root,{recursive:true,force:true});});
  return {root,clock,now,monotonic,local,get registry(){return registry;},
    reopen(){registry.close();registry=openRegistry(root,{now,monotonic});},
    get port(){return app.server.address().port;},
    async start(){
      app=await startP1Api({registry,now,monotonic});
      return async(route,{method="GET",token,body,extraHeaders={}}={})=>{
        const response=await fetch("http://127.0.0.1:"+app.server.address().port+route,{
          method,headers:{...(token?{Authorization:headers(token)}:{}),
            ...(body===undefined?{}:{"Content-Type":"application/json"}),...extraHeaders},
          ...(body===undefined?{}:{body:JSON.stringify(body)})});
        return {status:response.status,body:await response.json(),headers:response.headers};
      };
    }};
}
function bind(f,accountId,profile,title){
  const row=f.local(db=>db.prepare("SELECT * FROM accounts WHERE account_id=?").get(accountId));
  const bound={...row,connection_status:"verified",canvas_origin:"https://fixture.example.edu",
    canvas_profile_id:profile,binding_id:randomUUID(),binding_revision:1};
  // Synthetic-only fixture. No production/provider binding or public endpoint.
  initializeBoundAccount(f.root,bound,f.now);
  f.local(db=>db.prepare("UPDATE accounts SET connection_status='verified',canvas_origin=?,canvas_profile_id=?,binding_id=?,binding_revision=1 WHERE account_id=?")
    .run(bound.canvas_origin,profile,bound.binding_id,accountId));
  const binding={ownerId:bound.user_id,accountId,canvasOrigin:bound.canvas_origin,
    canvasProfileId:profile,statePath:accountPath(f.root,accountId)};
  const academic=createAcademicState({binding,checkBinding:()=>{},openVerifiedState:write=>openAccount(f.root,bound,!write)});
  const at=new Date(f.now()).toISOString();
  academic.publish(academic.capture(),{courses:[{id:"42",course_code:"Course "+title},...(profile==="72"?[{id:"99",course_code:"B private course"}]:[])],
    items:[{id:"101",courseId:"42",name:title,dueAt:at,
      htmlUrl:bound.canvas_origin+"/courses/42/assignments/101",published:true,submitted:false,excused:null},
      {id:"102",courseId:"42",name:"Unpublished "+title,published:false,submitted:false,excused:null}]},at,at);
  return bound;
}
function readFile(f,id){return fs.readFileSync(accountPath(f.root,id));}
function noLegacy(f,id){
  const db=openExisting(accountPath(f.root,id),true);
  try{
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'guardian_%' ORDER BY name").all()
      .map(x=>x.name),["app_settings","p1_identity"]);
    assert.deepEqual(db.prepare("SELECT * FROM app_settings ORDER BY key").all(),
      [{key:"calendar_sync_enabled",value:"false"},{key:"monitoring_state",value:"stopped"}]);
  }finally{db.close();}
}
test("P1 real HTTP/SQLite: invited A/B with colliding IDs, strict account and scope isolation",async t=>{
  const f=await fixture(t),r=f.registry;
  assert.throws(()=>fetch("https://fixture.example.edu"),/blocked outbound/);
  const owner=await r.bootstrapOwner("owner",password);
  const inviteA=r.issueInvite(owner.userId).invite,inviteB=r.issueInvite(owner.userId).invite;
  const req=await f.start();
  const post=(route,body,token)=>req(route,{method:"POST",body,token});
  const a=(await post("/v1/auth/redeem",{invite:inviteA,username:"student-a",password}));
  const b=(await post("/v1/auth/redeem",{invite:inviteB,username:"student-b",password}));
  assert.equal(a.status,201);assert.equal(b.status,201);
  const A=a.body,B=b.body;
  throwsCode(()=>r.issueInvite(A.userId),"FORBIDDEN");
  const login=async username=>{
    const result=await post("/v1/auth/login",{username,password});
    assert.equal(result.status,200);return result.body;
  };
  const sa=await login("student-a"),sb=await login("student-b"),so=await login("owner");
  assert.notEqual(sa.deviceId,sb.deviceId);
  const own=await req("/v1/account",{token:sa.accessToken});
  assert.equal(own.status,200);
  assert.equal(own.body.accountId,A.accountId);assert.equal(own.body.connectionStatus,"unconnected");
  assert.equal(own.body.storageHealth,"unverified");
  assert.equal((await req("/v1/courses",{token:sa.accessToken})).body.error.code,"ACCOUNT_UNVERIFIED");
  const boundA=bind(f,A.accountId,"71","A-only"),boundB=bind(f,B.accountId,"72","B-only");
  assert.throws(()=>f.local(db=>db.prepare("UPDATE accounts SET canvas_profile_id=? WHERE account_id=?")
    .run(boundA.canvas_profile_id,B.accountId)),/UNIQUE/);
  noLegacy(f,A.accountId);noLegacy(f,B.accountId);
  const beforeA=readFile(f,A.accountId),beforeB=readFile(f,B.accountId);
  const route="/v1/courses/42/assignments?limit=1";
  const aa=await req(route,{token:sa.accessToken}),bb=await req(route,{token:sb.accessToken});
  for(const result of [aa,bb]){
    assert.equal(result.status,200);assert.equal(result.headers.get("cache-control"),"no-store");
    assert.equal(result.body.items.length,1);assert.equal(result.body.items[0].key,"42:101");
    assert.equal(result.body.page.total,1);assert.equal(result.body.sync.state,"cached");
    assert.equal(result.body.freshness.state,"cached");
  }
  assert.equal(aa.body.accountId,A.accountId);assert.equal(bb.body.accountId,B.accountId);
  assert.equal(aa.body.items[0].title,"A-only");assert.equal(bb.body.items[0].title,"B-only");
  assert.notEqual(aa.body.page.revision,bb.body.page.revision);
  assert.equal((await req(route+"&revision="+bb.body.page.revision,{token:sa.accessToken})).body.error.code,"VIEW_CHANGED");
  assert.equal((await req(route+"&accountId="+B.accountId,{token:sa.accessToken})).body.error.code,"INVALID_QUERY");
  const ignored=await req(route,{token:sa.accessToken,extraHeaders:{"X-Account-Id":B.accountId,"X-Role":"owner"}});
  assert.equal(ignored.body.items[0].title,"A-only");
  assert.equal((await req("/v1/accounts/"+B.accountId+"/courses",{token:sa.accessToken})).status,404);
  assert.equal((await req("/v1/courses/99",{token:sa.accessToken})).status,404);
  assert.equal((await req("/v1/courses/99",{token:sb.accessToken})).body.course.courseName,"B private course");
  assert.equal((await post("/v1/auth/revoke-device",{deviceId:sb.deviceId},sa.accessToken)).status,404);
  assert.equal((await req("/v1/account",{token:sb.accessToken})).status,200);
  assert.equal((await req("/v1/courses/42",{token:sa.accessToken})).body.course.courseName,"Course A-only");
  assert.equal((await req("/v1/status",{token:sa.accessToken})).body.monitoring,"stopped");
  assert.equal((await req("/v1/status",{token:sa.accessToken})).body.calendarSyncEnabled,false);
  assert.equal((await req(route,{token:so.accessToken})).body.error.code,"ACCOUNT_UNVERIFIED");
  assert.equal((await post("/v1/auth/invite",{role:"owner"},sa.accessToken)).body.error.code,"INVALID_REQUEST");
  assert.equal((await post("/v1/auth/invite",undefined,sa.accessToken)).status,404);
  assert.equal((await post("/v1/courses/42",{accountId:B.accountId},sa.accessToken)).status,400);
  assert.equal((await req("/v1/activities",{token:sa.accessToken})).status,404);
  let resolveCalls=0;
  const original=r.resolveAcademic;
  r.resolveAcademic=p=>{resolveCalls++;return original(p);};
  assert.equal((await req(route)).status,401);
  assert.equal((await req(route,{token:Buffer.alloc(32,7).toString("base64url")})).status,401);
  f.local(db=>db.prepare("UPDATE users SET academic_read=0 WHERE user_id=?").run(A.userId));
  assert.equal((await req(route,{token:sa.accessToken})).status,403);
  assert.equal(resolveCalls,0);
  assert.equal((await req("/v1/account",{token:sa.accessToken})).status,200);
  f.local(db=>db.prepare("UPDATE users SET academic_read=1 WHERE user_id=?").run(A.userId));
  f.clock.at+=MIN;
  assert.equal((await req(route,{token:sa.accessToken})).body.error.code,"SNAPSHOT_UNAVAILABLE");
  f.clock.at=initial;
  assert.deepEqual(readFile(f,A.accountId),beforeA);assert.deepEqual(readFile(f,B.accountId),beforeB);
  // Swapping, removing, corrupting and symlinking an existing account file
  // must never reconstruct it or return another user's records.
  const ap=accountPath(f.root,A.accountId),bp=accountPath(f.root,B.accountId),saved=ap+".saved";
  fs.renameSync(ap,saved);
  assert.equal((await req(route,{token:sa.accessToken})).status,503);assert.equal(fs.existsSync(ap),false);
  throwsCode(()=>r.resumeProvisioning(A.accountId),"SERVICE_UNAVAILABLE");
  fs.copyFileSync(bp,ap);fs.chmodSync(ap,0o600);
  assert.equal((await req(route,{token:sa.accessToken})).body.error.code,"ACCOUNT_UNVERIFIED");
  fs.unlinkSync(ap);fs.symlinkSync(bp,ap);
  assert.equal((await req(route,{token:sa.accessToken})).status,503);
  fs.unlinkSync(ap);fs.writeFileSync(ap,"corrupt",{mode:0o600});
  assert.equal((await req(route,{token:sa.accessToken})).status,503);
  fs.unlinkSync(ap);fs.renameSync(saved,ap);
  throwsCode(()=>accountPath(f.root,"../registry"),"ACCOUNT_UNVERIFIED");
  assert.equal((await req(route,{token:sb.accessToken})).body.items[0].title,"B-only");
  assert.deepEqual(readFile(f,B.accountId),beforeB);
  r.suspend(owner.userId,A.accountId);
  assert.equal((await req(route,{token:sa.accessToken})).status,401);
  assert.equal((await req(route,{token:sb.accessToken})).body.items[0].title,"B-only");
  assert.equal(boundB.canvas_profile_id,"72");
});

test("P1 invite consumption, credential storage, provisioning interruption and retry",async t=>{
  let interrupt=false;
  const f=await fixture(t,{afterProvision:()=>{if(interrupt)throw Error("synthetic interruption");}}),r=f.registry;
  const owner=await r.bootstrapOwner("owner",password);
  await rejectsCode(()=>r.bootstrapOwner("other",password),"FORBIDDEN");
  const expiring=r.issueInvite(owner.userId).invite;
  f.clock.at+=DAY;
  await rejectsCode(()=>r.redeem(expiring,"expired",password),"INVALID_REQUEST");
  const revoked=r.issueInvite(owner.userId).invite;r.revokeInvite(owner.userId,revoked);
  await rejectsCode(()=>r.redeem(revoked,"revoked",password),"INVALID_REQUEST");
  const invite=r.issueInvite(owner.userId).invite;
  const race=await Promise.allSettled([r.redeem(invite,"race-a",password),r.redeem(invite,"race-b",password)]);
  assert.equal(race.filter(x=>x.status==="fulfilled").length,1);
  const winner=race.find(x=>x.status==="fulfilled").value;
  await rejectsCode(()=>r.redeem(invite,"replay",password),"INVALID_REQUEST");
  const duplicate=r.issueInvite(owner.userId).invite;
  await rejectsCode(()=>r.redeem(duplicate,"owner",password),"INVALID_REQUEST");
  const reused=await r.redeem(duplicate,"unique",password);
  assert.ok(reused.accountId);
  const interrupted=r.issueInvite(owner.userId).invite;
  interrupt=true;
  await assert.rejects(()=>r.redeem(interrupted,"pending",password),/synthetic interruption/);
  const pending=f.local(db=>db.prepare("SELECT a.* FROM accounts a JOIN users u USING(user_id) WHERE username='pending'").get());
  assert.equal(pending.storage_status,"pending");assert.ok(fs.existsSync(accountPath(f.root,pending.account_id)));
  await rejectsCode(()=>r.redeem(interrupted,"replay2",password),"INVALID_REQUEST");
  await rejectsCode(()=>r.login("pending",password),"UNAUTHENTICATED");
  f.reopen();f.registry.resumeProvisioning(pending.account_id);
  const session=await f.registry.login("pending",password);
  assert.ok(session.accessToken);
  const raw=f.local(db=>{
    const users=db.prepare("SELECT * FROM users").all();
    const invites=db.prepare("SELECT * FROM invites").all();
    const sessions=db.prepare("SELECT * FROM sessions").all();
    assert.ok(users.every(u=>/^scrypt-v1\$[a-f0-9]{32}\$[a-f0-9]{64}$/.test(u.password_hash)));
    assert.equal(new Set(users.map(u=>u.password_hash.split("$")[1])).size,users.length);
    assert.equal(invites.find(i=>i.digest===hash(invite)).consumed_at!==null,true);
    assert.equal(sessions[0].access_digest,hash(session.accessToken));
    assert.equal(sessions[0].refresh_digest,hash(session.refreshToken));
    return JSON.stringify({users,invites,sessions});
  });
  for(const secret of [password,invite,interrupted,session.accessToken,session.refreshToken,owner.recoveryCode,winner.recoveryCode])
    assert.equal(raw.includes(secret),false);
});

test("P1 generic login failures, rate limits, rotation race, independent devices and recovery",async t=>{
  const f=await fixture(t),r=f.registry;
  const owner=await r.bootstrapOwner("owner",password);
  const a=await r.redeem(r.issueInvite(owner.userId).invite,"member",password);
  const req=await f.start(),post=(route,body,token)=>req(route,{method:"POST",body,token});
  const wrong=await post("/v1/auth/login",{username:"member",password:otherPassword});
  const absent=await post("/v1/auth/login",{username:"absent",password:otherPassword});
  assert.equal(wrong.status,401);assert.equal(absent.status,401);
  assert.equal(wrong.body.error.message,absent.body.error.message);
  const login=async()=>{const result=await post("/v1/auth/login",{username:"member",password});
    assert.equal(result.status,200);return result.body;};
  const one=await login(),two=await login();
  assert.notEqual(one.sessionId,two.sessionId);
  const p=r.authenticate(headers(one.accessToken));
  assert.deepEqual(Object.keys(p).sort(),["accountId","authVersion","deviceId","role","scopes","sessionId","userId"].sort());
  const rotation=await Promise.all([post("/v1/auth/refresh",{refreshToken:one.refreshToken}),
    post("/v1/auth/refresh",{refreshToken:one.refreshToken})]);
  assert.deepEqual(rotation.map(x=>x.status).sort(),[200,401]);
  const rotated=rotation.find(x=>x.status===200).body;
  assert.equal(rotated.deviceId,one.deviceId);assert.equal(rotated.sessionId,one.sessionId);
  assert.equal((await req("/v1/account",{token:one.accessToken})).status,401);
  assert.equal((await req("/v1/account",{token:rotated.accessToken})).status,401);
  assert.equal((await req("/v1/account",{token:two.accessToken})).status,200);
  f.clock.tick+=MIN;
  const three=await login();
  const fresh=await post("/v1/auth/refresh",{refreshToken:three.refreshToken});
  assert.equal(fresh.status,200);
  assert.equal((await req("/v1/account",{token:three.accessToken})).status,401);
  assert.equal((await req("/v1/account",{token:fresh.body.accessToken})).status,200);
  assert.equal((await post("/v1/auth/revoke-device",{deviceId:two.deviceId},fresh.body.accessToken)).status,200);
  assert.equal((await req("/v1/account",{token:two.accessToken})).status,401);
  assert.equal((await post("/v1/auth/logout",undefined,fresh.body.accessToken)).status,200);
  assert.equal((await req("/v1/account",{token:fresh.body.accessToken})).status,401);
  const four=await login();
  // Hold the HTTP body after initial authorization, then rotate the caller's
  // token. A stale access token must not revoke another device.
  const target=await login();
  let reached;
  const entered=new Promise(resolve=>{reached=resolve;});
  const originalAuth=r.authenticate;
  r.authenticate=(header,scope)=>{
    const result=originalAuth(header,scope);
    if(header===headers(four.accessToken)&&scope==="session:manage:self")reached();
    return result;
  };
  const payload=JSON.stringify({deviceId:target.deviceId});
  let request;
  const response=new Promise((resolve,reject)=>{
    request=http.request({host:"127.0.0.1",port:f.port,path:"/v1/auth/revoke-device",method:"POST",
      headers:{Authorization:headers(four.accessToken),"Content-Type":"application/json","Content-Length":Buffer.byteLength(payload)}},
      res=>{res.resume();res.on("end",()=>resolve(res.statusCode));});
    request.on("error",reject);
    request.flushHeaders();
  });
  await entered;
  const fourRotated=r.refresh(four.refreshToken);
  request.end(payload);
  assert.equal(await response,401);
  assert.equal((await req("/v1/account",{token:target.accessToken})).status,200);
  r.authenticate=originalAuth;
  f.clock.at+=15*MIN;
  assert.equal((await req("/v1/account",{token:fourRotated.accessToken})).status,401);
  const renewed=r.refresh(fourRotated.refreshToken);
  f.clock.at+=14*DAY;
  throwsCode(()=>r.refresh(renewed.refreshToken),"UNAUTHENTICATED");
  f.clock.tick+=MIN;
  const five=await login();
  const recovered=await r.recover("member",a.recoveryCode,otherPassword);
  assert.ok(recovered.recoveryCode);
  throwsCode(()=>r.authenticate(headers(five.accessToken)),"UNAUTHENTICATED");
  f.clock.tick+=MIN;
  await rejectsCode(()=>r.recover("member",a.recoveryCode,password),"UNAUTHENTICATED");
  await rejectsCode(()=>r.login("member",password),"UNAUTHENTICATED");
  const next=await r.login("member",otherPassword);
  f.local(db=>db.prepare("UPDATE users SET auth_version=auth_version+1 WHERE user_id=?").run(a.userId));
  throwsCode(()=>r.authenticate(headers(next.accessToken)),"UNAUTHENTICATED");
  throwsCode(()=>r.refresh(next.refreshToken),"UNAUTHENTICATED");
  f.clock.tick+=MIN;
  for(let i=0;i<5;i++) await rejectsCode(()=>r.login("missing",password),"UNAUTHENTICATED");
  await rejectsCode(()=>r.login("missing",password),"RATE_LIMITED");
  // Absolute expiry survives idle refresh rotations.
  f.clock.tick+=MIN;
  let current=await r.login("member",otherPassword);
  const absolute=current.refreshAbsoluteExpiresAt;
  for(let i=0;i<2;i++){
    f.clock.at+=10*DAY;current=r.refresh(current.refreshToken);
    assert.equal(current.refreshAbsoluteExpiresAt,absolute);
  }
  f.clock.at+=10*DAY;throwsCode(()=>r.refresh(current.refreshToken),"UNAUTHENTICATED");
});

test("P1-H1/H2: retained lease invalidated by rotation, expiry and revoke; Unicode password policy",async t=>{
  const f=await fixture(t),r=f.registry;
  await rejectsCode(()=>r.bootstrapOwner("owner","😀".repeat(4)),"INVALID_REQUEST");
  const long="😀".repeat(64);
  const owner=await r.bootstrapOwner("owner",long);
  const invite=r.issueInvite(owner.userId).invite;
  await rejectsCode(()=>r.redeem(invite,"member","😀".repeat(14)),"INVALID_REQUEST");
  const a=await r.redeem(invite,"member",long);
  const one=await r.login("member",long);
  const p=r.authenticate(headers(one.accessToken),"connection:manage:self");
  const rotated=r.refresh(one.refreshToken);
  throwsCode(()=>r.assertPrincipal(p),"UNAUTHENTICATED");
  throwsCode(()=>r.assertPrincipal({...r.authenticate(headers(rotated.accessToken))}),"UNAUTHENTICATED");
  const current=r.authenticate(headers(rotated.accessToken));
  f.clock.at+=15*MIN;
  throwsCode(()=>r.assertPrincipal(current),"UNAUTHENTICATED");
  const next=r.refresh(rotated.refreshToken), q=r.authenticate(headers(next.accessToken));
  r.revokeDevice(q,q.deviceId);
  throwsCode(()=>r.assertPrincipal(q),"UNAUTHENTICATED");
  await rejectsCode(()=>r.recover("member",a.recoveryCode,"😀".repeat(14)),"UNAUTHENTICATED");
  const last=await r.login("member",long);
  const retained=r.authenticate(headers(last.accessToken));
  f.clock.tick+=MIN;
  await r.recover("member",a.recoveryCode,"漢".repeat(64));
  throwsCode(()=>r.assertPrincipal(retained),"UNAUTHENTICATED");
  f.clock.tick+=MIN;
  assert.ok((await r.login("member","漢".repeat(64))).accessToken);
  // Synthetic pre-policy scrypt-v1 credential; legacy login remains compatible.
  const old="legacy-12pwd",salt=Buffer.alloc(16,5);
  const digest=require("node:crypto").scryptSync(old,salt,32,{N:2**17,r:8,p:1,maxmem:192*1024*1024});
  f.local(d=>d.prepare("UPDATE users SET password_hash=? WHERE user_id=?")
    .run("scrypt-v1$"+salt.toString("hex")+"$"+digest.toString("hex"),owner.userId));
  assert.ok((await r.login("owner",old)).accessToken);
});
