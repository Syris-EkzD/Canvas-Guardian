const {test,before,after}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path"),net=require("node:net");
const {randomBytes,randomUUID}=require("node:crypto");
const {EventEmitter}=require("node:events");
const Database=require("better-sqlite3");
const {initializeRegistry,migrateP2Registry,openRegistry}=require("../src/p1-registry");
const {accountPath,openExisting,openAccount,initializeBoundAccount,bindingFor}=require("../src/p1-storage");
const {createAcademicState}=require("../src/core-academic-state");
const {createVault,createSecretStore}=require("../src/p2-vault");
const {P2_SCHEMA}=require("../src/p2-schema");
const {createCanvasTransport,publicAddress}=require("../src/p2-transport");
const {SCOPES}=require("../src/p2-lifecycle");
const {startP1Api}=require("../src/p1-api");
const origin="https://canvas.fixture.example",otherOrigin="https://other.fixture.example",redirectUri="https://guardian.fixture.example/v1/canvas/oauth/callback";
const institutions=[{id:"fixture",label:"Synthetic institution",origin,developerId:"fixture-key",clientId:"1234",redirectUri},
  {id:"other",label:"Other synthetic institution",origin:otherOrigin,developerId:"other-key",clientId:"1235",redirectUri}];
const password="synthetic-P2-password",MIN=60000;
const originalConnect=net.Socket.prototype.connect,originalFetch=global.fetch;
before(()=>{
  net.Socket.prototype.connect=function(...args){
    const o=Array.isArray(args[0])?args[0][0]:args[0];
    if(!o||typeof o!=="object"||o.host!=="127.0.0.1")throw Error("P2 blocked external TCP");
    return originalConnect.apply(this,args);
  };
  global.fetch=(url,opts)=>{
    const u=new URL(url);
    if(u.protocol!=="http:"||u.hostname!=="127.0.0.1"||u.username||u.password)throw Error("P2 blocked external fetch");
    return originalFetch(url,{...opts,redirect:"error"});
  };
});
after(()=>{net.Socket.prototype.connect=originalConnect;global.fetch=originalFetch;});
const json=(data,status=200,headers={})=>new Response(JSON.stringify(data),{status,headers});
const code=(fn,name)=>assert.throws(fn,e=>e.code===name);
function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};}
function provider(){
  const calls=[],tokens=new Map(),codes=new Map(),flags={};
  let serial=0;
  function issue(profile,label,ttl=3600){
    const code="synthetic-code-"+(++serial);
    codes.set(code,{profile,label,ttl});return code;
  }
  function tokenFor(record,refreshToken){
    const access="synthetic-access-"+(++serial)+"-"+record.label;
    const refresh=refreshToken||"synthetic-refresh-"+serial+"-"+record.label;
    tokens.set(access,{...record,refresh});
    return {access_token:access,refresh_token:refresh,token_type:"Bearer",expires_in:record.ttl,user:{id:record.profile}};
  }
  async function transport(host,url,opts){
    assert.ok([origin,otherOrigin].includes(host));const u=new URL(url);assert.equal(u.origin,host);
    assert.equal(opts.redirect,"manual");calls.push({host,path:u.pathname,method:opts.method});
    if(u.pathname==="/login/oauth2/token"&&opts.method==="POST"){
      const p=new URLSearchParams(opts.body);
      assert.equal(p.get("redirect_uri"),redirectUri);
      assert.equal(p.get("client_secret"),host===origin?"synthetic-dev-secret":"synthetic-other-secret");
      assert.equal(p.get("client_id"),host===origin?"1234":"1235");
      if(p.get("grant_type")==="authorization_code"){
        const record=codes.get(p.get("code"));codes.delete(p.get("code"));
        if(!record)return json({error:"invalid_grant"},400);
        if(flags.exchange){flags.exchange.enter.resolve();await flags.exchange.leave.promise;}
        if(flags.invalidToken)return json({access_token:"bad",token_type:"Bearer"});
        return json(tokenFor(record));
      }
      assert.equal(p.get("grant_type"),"refresh_token");
      const record=[...tokens.values()].find(x=>x.refresh===p.get("refresh_token"));
      assert.ok(record);
      if(flags.refresh){flags.refresh.enter.resolve();await flags.refresh.leave.promise;}
      if(flags.ambiguousRefresh)throw Error("synthetic transport failure");
      const out=tokenFor(record,record.refresh);delete out.refresh_token;
      return json(out);
    }
    const bearer=opts.headers.Authorization,record=tokens.get(bearer?.slice(7));
    assert.ok(record,"only a scoped fixture access token may be used");
    if(u.pathname==="/login/oauth2/token"&&opts.method==="DELETE")return flags.revokeFail?json({},500):json({});
    assert.equal(opts.method,"GET");
    if(u.pathname==="/api/v1/users/self/profile")return json({id:flags.badProfile?"999":record.profile});
    if(u.pathname==="/api/v1/courses")return json([{id:42,course_code:"Course "+record.label}]);
    assert.equal(u.pathname,"/api/v1/courses/42/assignments");
    if(flags.sync){flags.sync.enter.resolve();await flags.sync.leave.promise;}
    if(flags.unauthorized)return json({},401);
    if(flags.partial&&u.searchParams.has("page"))return json({},500);
    const rows=[{id:101,course_id:42,name:record.label,published:true,due_at:"2026-12-01T00:00:00Z",
      submission:{workflow_state:"unsubmitted",user_id:record.profile}},
      {id:102,name:"private "+record.label,published:false}];
    if(flags.empty)return json([]);
    if(flags.paging)rows.push({id:103,name:record.label+'-extra',published:true,due_at:'2026-11-30T07:00:00Z',submission:{workflow_state:'unsubmitted',user_id:record.profile}});
    if(flags.foreignLink)return json(rows,200,{link:"<https://evil.fixture.example/api/v1/courses/42/assignments?page=2>; rel=next"});
    if(flags.partial)return json(rows,200,{link:"<"+host+u.pathname+"?page=2>; rel=next"});
    return json(rows);
  }
  return {calls,tokens,codes,flags,issue,transport};
}
async function fixture(t,options={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"cg-p2-")),clock={at:Date.parse("2026-11-30T00:00:00Z"),tick:0};
  const now=()=>clock.at,monotonic=()=>clock.tick,p=provider();
  const key=randomBytes(32),vault={keys:new Map([[1,key]]),activeVersion:1};
  const p2={institutions,vault,transport:p.transport,...options};
  initializeRegistry(root);
  let registry=openRegistry(root,{now,monotonic});
  const owner=await registry.bootstrapOwner("owner",password);
  const oldOwnerSession=await registry.login("owner",password);
  registry.close();
  assert.deepEqual(migrateP2Registry(root),{version:2,migrated:true});
  assert.deepEqual(migrateP2Registry(root),{version:2,migrated:false});
  code(()=>openRegistry(root,{now,monotonic}),"SERVICE_UNAVAILABLE");
  registry=openRegistry(root,{now,monotonic,p2});
  assert.equal(registry.connection(registry.authenticate("Bearer "+oldOwnerSession.accessToken)).accountId,owner.accountId);
  registry.canvas.installDeveloperKey("fixture","synthetic-dev-secret");
  registry.canvas.installDeveloperKey("other","synthetic-other-secret");
  const local=work=>{const d=openExisting(path.join(root,"registry.sqlite"));try{return work(d);}finally{d.close();}};
  const a=await registry.redeem(registry.issueInvite(owner.userId).invite,"student-a",password);
  const b=await registry.redeem(registry.issueInvite(owner.userId).invite,"student-b",password);
  const sa=await registry.login("student-a",password),sb=await registry.login("student-b",password);
  let app=await startP1Api({registry,now,monotonic});
  t.after(async()=>{await app.stop();registry.close();fs.rmSync(root,{recursive:true,force:true});});
  async function req(route,{method="GET",token,body}={}){
    const response=await fetch("http://127.0.0.1:"+app.server.address().port+route,{
      method,headers:{...(token?{Authorization:"Bearer "+token}:{}),...(body===undefined?{}:{"Content-Type":"application/json"})},
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:response.status,body:await response.json(),headers:response.headers};
  }
  const post=(route,token,body)=>req(route,{method:"POST",token,body});
  async function start(token,id="fixture"){
    const response=await post("/v1/canvas/oauth/start",token,{institutionId:id});
    assert.equal(response.status,200,JSON.stringify(response.body));
    const url=new URL(response.body.authorizationUrl);
    assert.equal(url.pathname,"/login/oauth2/auth");assert.equal(url.searchParams.get("redirect_uri"),redirectUri);
    assert.deepEqual(url.searchParams.get("scope").split(" "),SCOPES);
    assert.equal(url.searchParams.has("client_secret"),false);
    return url.searchParams.get("state");
  }
  const cb=(state,params)=>req("/v1/canvas/oauth/callback?"+new URLSearchParams({state,...params}));
  async function connect(token,profile,label,ttl,institution="fixture"){
    const result=await cb(await start(token,institution),{code:p.issue(profile,label,ttl)});
    assert.equal(result.status,200,JSON.stringify(result.body));assert.equal(result.body.connectionStatus,"connected");
  }
  const generation=id=>{const d=openExisting(accountPath(root,id),true);try{return d.prepare("SELECT generation FROM guardian_sync").get().generation;}finally{d.close();}};
  const state=id=>local(d=>d.prepare("SELECT * FROM p2_bindings WHERE account_id=?").get(id));
  return {root,clock,baseUrl:()=>"http://127.0.0.1:"+app.server.address().port,get registry(){return registry;},owner,a,b,sa,sb,ownerSession:oldOwnerSession,p,req,post,start,cb,connect,local,generation,state,
    async reopen(work=async()=>{},overrides={}){await app.stop();registry.close();try{await work();}finally{
      Object.assign(p2,overrides);registry=openRegistry(root,{now,monotonic,p2});app=await startP1Api({registry,now,monotonic});}},
    key};

}
test("vault AEAD metadata, nonce, corruption, key version, CAS and re-encryption",()=>{
  const k1=randomBytes(32),k2=randomBytes(32),m={owner:"user:account",id:"secret-id",type:"canvas-oauth",revision:1};
  const v=createVault({keys:new Map([[1,k1]]),activeVersion:1});
  const one=v.seal(m,{secret:"synthetic-secret"}),two=v.seal(m,{secret:"synthetic-secret"});
  assert.notEqual(JSON.parse(one).nonce,JSON.parse(two).nonce);
  assert.equal(one.includes("synthetic-secret"),false);
  assert.deepEqual(v.open(m,one),{secret:"synthetic-secret"});
  for(const altered of [{owner:"other"},{id:"other"},{type:"canvas-developer"},{revision:2}])
    code(()=>v.open({...m,...altered},one),"SERVICE_UNAVAILABLE");
  for(const field of ["tag","nonce","ciphertext"]){
    const altered=JSON.parse(one);const b=Buffer.from(altered[field],"base64url");b[0]^=1;altered[field]=b.toString("base64url");
    code(()=>v.open(m,JSON.stringify(altered)),"SERVICE_UNAVAILABLE");
  }
  code(()=>createVault({keys:new Map([[1,k2]]),activeVersion:1}).open(m,one),"SERVICE_UNAVAILABLE");
  code(()=>createVault({keys:new Map(),activeVersion:1}),"SERVICE_UNAVAILABLE");
  const rotated=createVault({keys:new Map([[1,k1],[2,k2]]),activeVersion:2});
  const reencrypted=rotated.reencrypt(m,one);assert.equal(JSON.parse(reencrypted).keyVersion,2);
  assert.deepEqual(createVault({keys:new Map([[2,k2]]),activeVersion:2}).open(m,reencrypted),{secret:"synthetic-secret"});
  code(()=>v.open(m,reencrypted),"SERVICE_UNAVAILABLE");
  const db=new Database(":memory:");try{
    db.exec(P2_SCHEMA[0]);const s=createSecretStore(db,rotated);s.insert(m,{secret:"old"});
    s.replace(m,2,{secret:"new"});code(()=>s.replace(m,2,{secret:"stale"}),"SERVICE_UNAVAILABLE");
    code(()=>s.get(m),"SERVICE_UNAVAILABLE");assert.deepEqual(s.get({...m,revision:2}),{secret:"new"});
    code(()=>s.get({...m,revision:2,owner:"other"}),"SERVICE_UNAVAILABLE");
  }finally{db.close();}
});
test("transport denies unsafe DNS and endpoints, pins lookup, keeps TLS hostname, rejects redirect and socket mismatch",async()=>{
  for(const ip of ["127.0.0.1","0.0.0.0","10.0.0.1","100.64.0.1","169.254.169.254","172.16.0.1","192.168.1.1","192.0.2.1","198.18.0.1","203.0.113.1","224.0.0.1","::1","::ffff:127.0.0.1","::ffff:7f00:1","fc00::1","fe80::1","64:ff9b::a00:1","2001:db8::1","2002:7f00:1::1"])
    assert.equal(publicAddress(ip),false,ip);
  assert.equal(publicAddress("8.8.8.8"),true);assert.equal(publicAddress("2606:4700:4700::1111"),true);
  let resolutions=0,requests=0,status=200,remote="8.8.8.8";
  const resolve=async(host,opts)=>{resolutions++;assert.equal(host,"canvas.fixture.example");assert.equal(opts.all,true);return [{address:"8.8.8.8",family:4},{address:"1.1.1.1",family:4}];};
  const request=(opts,callback)=>{
    requests++;assert.equal(opts.servername,"canvas.fixture.example");assert.equal(opts.hostname,opts.servername);
    assert.equal(opts.rejectUnauthorized,true);assert.equal(opts.agent,false);assert.equal(opts.autoSelectFamily,false);
    opts.lookup(opts.hostname,{all:true},(e,records)=>{assert.ifError(e);assert.deepEqual(records,[{address:"8.8.8.8",family:4}]);});
    opts.lookup(opts.hostname,{},(e,address,family)=>{assert.ifError(e);assert.equal(address,"8.8.8.8");assert.equal(family,4);});
    opts.lookup("evil.fixture.example",{},e=>assert.ok(e));
    const req=new EventEmitter();req.end=()=>{
      const res=new EventEmitter();res.socket={remoteAddress:remote};res.statusCode=status;res.headers={};res.destroy=()=>{};
      callback(res);if(status===200&&remote==="8.8.8.8"){res.emit("data",Buffer.from("[]"));res.emit("end");}
    };return req;
  };
  const fetcher=createCanvasTransport(origin,{resolve,request});
  assert.deepEqual(await (await fetcher(origin+"/api/v1/courses",{method:"GET"})).json(),[]);
  assert.equal(resolutions,1);assert.equal(requests,1);
  for(const [url,method] of [[otherOrigin+"/api/v1/courses","GET"],[origin+"/api/v1/courses","POST"],[origin+"/api/v1/users/99/profile","GET"],[origin+"/api/v1/courses?access_token=x","GET"],[origin+"/api/v1/courses?as_user_id=99","GET"],[origin+"/login/oauth2/token?x=y","POST"]])
    await assert.rejects(fetcher(url,{method}),{code:"UPSTREAM_INVALID"});
  assert.equal(requests,1);
  assert.deepEqual(await (await fetcher(origin+"/api/v1/courses?page_token=opaque",{method:"GET"})).json(),[]);
  assert.equal(requests,2);
  const mixed=createCanvasTransport(origin,{resolve:async()=>[{address:"8.8.8.8",family:4},{address:"127.0.0.1",family:4}],request});
  await assert.rejects(mixed(origin+"/api/v1/courses"),{code:"UPSTREAM_INVALID"});assert.equal(requests,2);
  status=302;await assert.rejects(fetcher(origin+"/api/v1/courses"),{code:"UPSTREAM_INVALID"});
  status=200;remote="127.0.0.1";await assert.rejects(fetcher(origin+"/api/v1/courses"),{code:"UPSTREAM_INVALID"});
});
test("two invited accounts: HTTP OAuth, durable callback, verified isolation, full snapshot, no partial publication",async t=>{
  const f=await fixture(t),{p,req,post,registry:r}=f;let a=f.sa.accessToken;const b=f.sb.accessToken;
  assert.throws(()=>fetch(origin),/blocked external/);
  const catalog=await req("/v1/canvas/institutions",{token:a});
  assert.deepEqual(catalog.body.institutions,institutions.map(({id,label,origin})=>({id,label,origin})));
  assert.equal((await post("/v1/canvas/oauth/start",undefined,{institutionId:"fixture"})).status,401);
  assert.equal((await post("/v1/canvas/oauth/start","synthetic-legacy",{institutionId:"fixture"})).status,401);
  assert.equal((await post("/v1/canvas/oauth/start",a,{institutionId:"https://evil.example"})).status,400);
  assert.equal((await req("/v1/courses",{token:f.ownerSession.accessToken})).status,503);assert.equal(p.calls.length,0);
  const denied=await f.start(a);
  assert.equal((await f.cb(denied,{error:"access_denied"})).body.connectionStatus,"denied");
  assert.equal((await f.cb(denied,{code:p.issue("71","A")})).status,400);
  const expired=await f.start(a);f.clock.at+=10*MIN;
  assert.equal((await f.cb(expired,{code:p.issue("71","A")})).status,400);
  const superseded=await f.start(a),state=await f.start(a);
  assert.equal((await f.cb(superseded,{code:p.issue("71","A")})).status,400);
  assert.equal((await req("/v1/canvas/oauth/callback?state="+state+"&state="+state+"&code=x")).status,400);
  const rotated=r.refresh(f.sa.refreshToken);a=rotated.accessToken;
  const callback=await f.cb(state,{code:p.issue("71","A-only")});
  assert.equal(callback.status,200,JSON.stringify(callback.body));assert.equal(callback.headers.get("cache-control"),"no-store");
  assert.equal((await f.cb(state,{code:p.issue("71","A")})).status,400);
  assert.equal((await f.cb(await f.start(b),{code:p.issue("71","duplicate")})).body.error.code,"ACCOUNT_UNVERIFIED");
  await f.connect(b,"72","B-only");
  assert.equal((await req("/v1/courses",{token:a})).body.error.code,"SNAPSHOT_UNAVAILABLE");
  for(const token of [a,b])assert.equal((await post("/v1/canvas/sync",token)).status,200);
  const route="/v1/courses/42/assignments",aa=await req(route,{token:a}),bb=await req(route,{token:b});
  assert.equal(aa.status,200);assert.equal(bb.status,200);assert.equal(aa.body.items[0].title,"A-only");
  assert.equal(bb.body.items[0].title,"B-only");assert.equal(aa.body.items[0].key,bb.body.items[0].key);
  assert.equal(aa.body.items.length,1);assert.equal(bb.body.items.length,1);
  assert.notEqual(aa.body.page.revision,bb.body.page.revision);
  assert.equal((await req(route+"?revision="+bb.body.page.revision,{token:a})).status,409);
  assert.equal((await req(route+"?accountId="+f.b.accountId,{token:a})).status,400);
  assert.equal((await req("/v1/status",{token:a})).body.monitoring,"stopped");
  assert.equal((await req("/v1/status",{token:b})).body.calendarSyncEnabled,false);
  const count=p.calls.length;
  f.local(d=>d.prepare("UPDATE users SET academic_read=0 WHERE user_id=?").run(f.a.userId));
  assert.equal((await post("/v1/canvas/sync",a)).status,403);assert.equal(p.calls.length,count);
  f.local(d=>d.prepare("UPDATE users SET academic_read=1 WHERE user_id=?").run(f.a.userId));
  const before=f.state(f.a.accountId);
  assert.equal((await post("/v1/canvas/oauth/start",a,{institutionId:"other"})).status,503);
  assert.equal((await f.cb(await f.start(a),{code:p.issue("999","wrong")})).status,503);
  assert.equal(f.state(f.a.accountId).credential_id,before.credential_id);
  p.flags.badProfile=true;assert.equal((await f.cb(await f.start(a),{code:p.issue("71","wrong")})).status,503);p.flags.badProfile=false;
  p.flags.invalidToken=true;assert.equal((await f.cb(await f.start(a),{code:p.issue("71","wrong")})).status,502);p.flags.invalidToken=false;
  assert.equal((await req(route,{token:a})).body.items[0].title,"A-only");
  p.flags.partial=true;assert.equal((await post("/v1/canvas/sync",a)).status,502);p.flags.partial=false;
  assert.equal(f.generation(f.a.accountId),1);assert.equal((await req(route,{token:a})).status,503);
  assert.equal((await req("/v1/account",{token:a})).body.academicSyncStatus,"failed");
  assert.equal((await req(route,{token:b})).body.items[0].title,"B-only");
  p.flags.foreignLink=true;assert.equal((await post("/v1/canvas/sync",a)).status,502);p.flags.foreignLink=false;
  assert.equal(f.generation(f.a.accountId),1);
  assert.equal((await post("/v1/canvas/sync",a)).status,200);assert.equal(f.generation(f.a.accountId),2);
  const file=accountPath(f.root,f.a.accountId),saved=file+".saved";fs.renameSync(file,saved);
  assert.equal((await req(route,{token:a})).status,503);assert.equal((await post("/v1/canvas/sync",a)).status,503);
  assert.equal(fs.existsSync(file),false);
  fs.writeFileSync(file,"corrupt",{mode:0o600});const callsBeforeCorruption=p.calls.length;
  assert.equal((await post("/v1/canvas/sync",a)).status,503);assert.equal(p.calls.length,callsBeforeCorruption);
  fs.unlinkSync(file);fs.renameSync(saved,file);
  const rows=f.local(d=>JSON.stringify({credentials:d.prepare("SELECT * FROM p2_credentials").all(),attempts:d.prepare("SELECT * FROM p2_attempts").all()}));
  for(const s of [state,"synthetic-dev-secret","synthetic-other-secret",...p.tokens.keys(),...[...p.tokens.values()].map(x=>x.refresh)])assert.equal(rows.includes(s),false);
  assert.ok(p.calls.every(x=>x.method==="GET"||x.path==="/login/oauth2/token"));
});
test("binding publication interruptions resume without re-exchange; cancelled or revoked authority cannot publish",async t=>{
  let interruptStage=true,interruptStorage=true;
  const f=await fixture(t,{afterStage:()=>{if(interruptStage)throw Error("synthetic stage interruption");},
    afterStorage:()=>{if(interruptStorage)throw Error("synthetic storage interruption");}});
  const {p,req,post}=f;let r=f.registry,a=f.sa.accessToken;const b=f.sb.accessToken;
  const state=await f.start(a);assert.equal((await f.cb(state,{code:p.issue("71","A")})).status,500);
  assert.equal(f.state(f.a.accountId).status,"staging");
  assert.equal((await req("/v1/courses",{token:a})).status,503);
  assert.equal((await f.cb(state,{code:p.issue("71","A")})).status,400);
  const exchangeCount=()=>p.calls.filter(x=>x.method==="POST").length;
  const before=exchangeCount();interruptStage=false;
  await f.reopen();r=f.registry;
  assert.equal((await post("/v1/canvas/oauth/resume",a)).status,500);
  assert.equal(f.generation(f.a.accountId),0);assert.equal((await req("/v1/courses",{token:a})).status,503);
  interruptStorage=false;await f.reopen();r=f.registry;a=r.refresh(f.sa.refreshToken).accessToken;
  assert.equal((await post("/v1/canvas/oauth/resume",a)).status,200);assert.equal(exchangeCount(),before);
  assert.equal((await post("/v1/canvas/sync",a)).status,200);
  const gate={enter:deferred(),leave:deferred()};p.flags.exchange=gate;
  const pending=await f.start(b),response=f.cb(pending,{code:p.issue("72","B")});
  await gate.enter.promise;r.revokeDevice(r.authenticate("Bearer "+b),f.sb.deviceId);gate.leave.resolve();
  assert.equal((await response).status,401);delete p.flags.exchange;
  assert.equal(f.state(f.b.accountId),undefined);
  const newB=await r.login("student-b",password);
  interruptStage=true;
  assert.equal((await f.cb(await f.start(newB.accessToken),{code:p.issue("72","B")})).status,500);
  assert.equal((await post("/v1/canvas/oauth/cancel",newB.accessToken)).status,200);
  assert.equal((await post("/v1/canvas/oauth/resume",newB.accessToken)).status,400);
  assert.equal(f.state(f.b.accountId).status,"reauthorization");
  interruptStage=false;
  await f.connect(newB.accessToken,"72","B");
  assert.equal((await post("/v1/canvas/sync",newB.accessToken)).status,200);
});
test("refresh serialization, omitted refresh token, uncertainty, disconnect before revoke, stale response fencing",async t=>{
  const f=await fixture(t),{p,post,req,registry:r}=f;let a=f.sa.accessToken,b=f.sb.accessToken;
  await f.connect(a,"71","A",30);await f.connect(b,"72","B");
  assert.equal((await post("/v1/canvas/sync",a)).status,200);assert.equal((await post("/v1/canvas/sync",b)).status,200);
  f.clock.at+=31_000;
  assert.equal((await req("/v1/account",{token:a})).body.connectionStatus,"auth_expired");
  assert.equal((await req("/v1/courses",{token:a})).status,503);
  const gate={enter:deferred(),leave:deferred()};p.flags.refresh=gate;
  const pending=post("/v1/canvas/refresh",a);await gate.enter.promise;
  assert.equal((await post("/v1/canvas/refresh",a)).status,409);
  gate.leave.resolve();assert.equal((await pending).status,200);delete p.flags.refresh;
  assert.equal((await post("/v1/canvas/sync",a)).status,200);
  // A second refresh must reuse the original token omitted from the first response.
  assert.equal((await post("/v1/canvas/refresh",a)).status,200);
  assert.equal((await post("/v1/canvas/sync",a)).status,200);
  p.flags.ambiguousRefresh=true;assert.equal((await post("/v1/canvas/refresh",a)).status,502);p.flags.ambiguousRefresh=false;
  assert.equal(f.state(f.a.accountId).status,"uncertain");assert.equal((await req("/v1/courses",{token:a})).status,503);
  await f.connect(a,"71","A");assert.equal((await post("/v1/canvas/sync",a)).status,200);
  const before=f.generation(f.a.accountId);
  const syncGate={enter:deferred(),leave:deferred()};p.flags.sync=syncGate;
  const sync=post("/v1/canvas/sync",a);await syncGate.enter.promise;
  const rotated=r.refresh(f.sa.refreshToken);a=rotated.accessToken;syncGate.leave.resolve();
  assert.equal((await sync).status,401);delete p.flags.sync;
  assert.equal(f.generation(f.a.accountId),before);
  const gate2={enter:deferred(),leave:deferred()};p.flags.refresh=gate2;
  const refresh=post("/v1/canvas/refresh",a);await gate2.enter.promise;p.flags.revokeFail=true;
  const disconnected=await post("/v1/canvas/disconnect",a);
  assert.deepEqual(disconnected.body,{connectionStatus:"disconnected",upstreamRevocation:"failed"});
  assert.equal((await req("/v1/courses",{token:a})).status,503);
  gate2.leave.resolve();assert.equal((await refresh).status,503);delete p.flags.refresh;
  assert.equal(f.state(f.a.accountId).status,"disconnected");assert.equal(f.state(f.a.accountId).credential_id,null);
  assert.equal(f.generation(f.a.accountId),before);
  assert.equal((await req("/v1/courses/42/assignments",{token:b})).body.items[0].title,"B");
  await f.connect(a,"71","A");assert.equal((await post("/v1/canvas/sync",a)).status,200);
  p.flags.revokeFail=false;assert.equal((await post("/v1/canvas/disconnect",a)).body.upstreamRevocation,"accepted");
});

test("durable callback survives access expiry but denies superseded key, concurrent state, reset, family expiry and suspension",async t=>{
  const f=await fixture(t),{p,post,req,registry:r}=f;let a=f.sa.accessToken,b=f.sb.accessToken;
  // Start with a still-valid access lease, let only that lease expire.
  f.clock.at+=14*MIN;
  const state=await f.start(a);
  f.clock.at+=2*MIN;
  assert.equal((await req("/v1/account",{token:a})).status,401);
  assert.equal((await f.cb(state,{code:p.issue("71","A")})).status,200);
  a=r.refresh(f.sa.refreshToken).accessToken;b=r.refresh(f.sb.refreshToken).accessToken;
  // Explicit system key CAS supersedes the saved revision before any exchange.
  const staleKey=await f.start(b);
  r.canvas.installDeveloperKey("fixture","synthetic-dev-secret",1);
  const count=p.calls.length;
  assert.equal((await f.cb(staleKey,{code:p.issue("72","B")})).status,503);assert.equal(p.calls.length,count);
  await f.connect(a,"71","A");
  const concurrentState=await f.start(b),gate={enter:deferred(),leave:deferred()};p.flags.exchange=gate;
  const response=f.cb(concurrentState,{code:p.issue("72","B")});
  await gate.enter.promise;
  assert.equal((await f.cb(concurrentState,{code:p.issue("72","B")})).status,400);
  await r.recover("student-b",f.b.recoveryCode,"synthetic-P2-new-password");
  gate.leave.resolve();assert.equal((await response).status,401);delete p.flags.exchange;
  assert.equal(f.state(f.b.accountId),undefined);
  const newB=await r.login("student-b","synthetic-P2-new-password");b=newB.accessToken;
  const expires=await f.start(b);
  f.local(d=>d.prepare("UPDATE sessions SET absolute_expires=?,idle_expires=? WHERE session_id=?")
    .run(f.clock.at+1000,f.clock.at+1000,newB.sessionId));
  f.clock.at+=1001;
  assert.equal((await f.cb(expires,{code:p.issue("72","B")})).status,401);
  const lastB=await r.login("student-b","synthetic-P2-new-password");
  const suspended=await f.start(lastB.accessToken),gate2={enter:deferred(),leave:deferred()};p.flags.exchange=gate2;
  const result=f.cb(suspended,{code:p.issue("72","B")});await gate2.enter.promise;
  r.suspend(f.owner.userId,f.b.accountId);gate2.leave.resolve();
  assert.equal((await result).status,401);delete p.flags.exchange;
  assert.equal(f.state(f.b.accountId),undefined);
  assert.equal((await post("/v1/canvas/sync",a)).status,200);
});
test("rotated access lease cannot publish refresh; staged resume requires current lease and matching schema",async t=>{
  let interrupt=false,storageHook=()=>{};
  const f=await fixture(t,{afterStage:()=>{if(interrupt)throw Error("stage interrupted");},afterStorage:()=>storageHook()});
  const {p,post,req,registry:r}=f;let a=f.sa.accessToken;
  await f.connect(a,"71","A");await f.connect(f.sb.accessToken,"72","B");
  assert.equal((await post("/v1/canvas/sync",a)).status,200);
  const old=f.state(f.a.accountId);
  const gate={enter:deferred(),leave:deferred()};p.flags.refresh=gate;
  const pending=post("/v1/canvas/refresh",a);await gate.enter.promise;
  const rotated=r.refresh(f.sa.refreshToken);a=rotated.accessToken;gate.leave.resolve();
  assert.equal((await pending).status,401);delete p.flags.refresh;
  assert.equal(f.state(f.a.accountId).credential_revision,old.credential_revision);
  assert.equal(f.state(f.a.accountId).status,"uncertain");
  interrupt=true;
  const state=await f.start(a);
  assert.equal((await f.cb(state,{code:p.issue("71","A")})).status,500);
  interrupt=false;
  let fresh;
  storageHook=()=>{fresh=r.refresh(rotated.refreshToken);storageHook=()=>{};};
  assert.equal((await post("/v1/canvas/oauth/resume",a)).status,401);
  assert.equal(f.state(f.a.accountId).credential_revision,old.credential_revision);
  assert.equal((await post("/v1/canvas/oauth/resume",fresh.accessToken)).status,200);
  assert.equal((await req("/v1/courses",{token:fresh.accessToken})).status,503);
  assert.equal((await post("/v1/canvas/sync",fresh.accessToken)).status,200);
  // Denied profile on an expired/failed credential never exposes stale data.
  p.flags.unauthorized=true;
  assert.equal((await post("/v1/canvas/sync",fresh.accessToken)).status,502);
  p.flags.unauthorized=false;
  assert.equal(f.state(f.a.accountId).status,"reauthorization");
  assert.equal((await req("/v1/courses",{token:fresh.accessToken})).status,503);
});

test("explicit registry migration preserves an existing P1 binding, academic generation, draft and auth rows",async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"cg-p2-migrate-")),now=()=>Date.parse("2026-11-30T00:00:00Z"),p=provider();
  initializeRegistry(root);let r=openRegistry(root,{now});
  t.after(()=>{r.close();fs.rmSync(root,{recursive:true,force:true});});
  const owner=await r.bootstrapOwner("owner",password);
  const a=await r.redeem(r.issueInvite(owner.userId).invite,"member",password);
  const s=await r.login("member",password);
  const local=work=>{const db=openExisting(path.join(root,"registry.sqlite"));try{return work(db);}finally{db.close();}};
  const row=local(db=>db.prepare("SELECT * FROM accounts WHERE account_id=?").get(a.accountId));
  const bound={...row,connection_status:"verified",binding_id:randomUUID(),canvas_origin:origin,canvas_profile_id:"71",binding_revision:1};
  // Only reconstruct a previously accepted P1 synthetic fixture, not P2 binding code.
  initializeBoundAccount(root,bound,now);
  local(db=>db.prepare("UPDATE accounts SET connection_status='verified',binding_id=?,canvas_origin=?,canvas_profile_id='71',binding_revision=1 WHERE account_id=?")
    .run(bound.binding_id,origin,a.accountId));
  const academic=createAcademicState({binding:bindingFor(root,bound),checkBinding:()=>{},openVerifiedState:write=>openAccount(root,bound,!write)});
  const at=new Date(now()).toISOString();
  academic.publish(0,{courses:[{id:"42",course_code:"P1 course"}],items:[{id:"101",courseId:"42",name:"P1 historical",
    published:true,submitted:false,excused:null}]},at,at);
  const db=openAccount(root,bound,false);let draft;
  try{draft=require("../src/ai-workspace").saveDraft(db,42,{courseId:"42",assignmentId:"101"},{draft:"synthetic prior draft"});}
  finally{db.close();}
  const authRows=()=>local(db=>JSON.stringify(["users","accounts","invites","sessions","spent_refresh"].map(name=>db.prepare("SELECT * FROM "+name+" ORDER BY 1").all())));
  const before=authRows();r.close();
  assert.deepEqual(migrateP2Registry(root),{version:2,migrated:true});
  assert.equal(authRows(),before);
  r=openRegistry(root,{now,p2:{institutions,vault:{keys:new Map([[1,randomBytes(32)]]),activeVersion:1},transport:p.transport}});
  r.canvas.installDeveloperKey("fixture","synthetic-dev-secret");
  const principal=r.authenticate("Bearer "+s.accessToken);
  assert.equal(r.connection(principal).connectionStatus,"reauthorization");
  code(()=>r.resolveAcademic(principal),"ACCOUNT_UNVERIFIED");
  const state=new URL(r.canvas.start(principal,"fixture").authorizationUrl).searchParams.get("state");
  await r.canvas.callback({state,code:p.issue("71","P2-updated")});
  const inspect=()=>{const d=openAccount(root,bound);try{return {
    generation:d.prepare("SELECT generation FROM guardian_sync").get().generation,
    draft:d.prepare("SELECT body FROM ai_drafts WHERE id=?").get(draft).body,
    binding:d.prepare("SELECT canvas_profile_id FROM guardian_account").get().canvas_profile_id
  };}finally{d.close();}};
  assert.deepEqual(inspect(),{generation:1,draft:"synthetic prior draft",binding:"71"});
  code(()=>r.resolveAcademic(principal),"SNAPSHOT_UNAVAILABLE");
  assert.deepEqual(await r.canvas.sync(principal),{generation:2,syncStatus:"success"});
  assert.deepEqual(inspect(),{generation:2,draft:"synthetic prior draft",binding:"71"});
  assert.equal(r.resolveAcademic(principal).optionalVerifiedCanvasBinding.bindingId,bound.binding_id);
});

test("R1-A: interrupted second publication cannot reuse an earlier success marker",async t=>{
  const f=await fixture(t),a=f.sa.accessToken,b=f.sb.accessToken;
  await f.connect(a,"71","A");await f.connect(b,"72","B",3600,"other");
  for(const token of [a,b])assert.equal((await f.post("/v1/canvas/sync",token)).status,200);
  assert.equal(f.generation(f.a.accountId),1);
  // Worker exits at the precise central success write, after real account DB
  // publication. No catch/finally in sync runs. Parent registry is closed.
  const {Worker}=require("node:worker_threads");
  const source=String.raw`
    const {workerData:w}=require("node:worker_threads");
    const Database=require(w.database);
    global.fetch=()=>{throw Error("external fetch prohibited");};
    require("node:net").Socket.prototype.connect=()=>{throw Error("external TCP prohibited");};
    const {openRegistry}=require(w.registry);
    const json=x=>new Response(JSON.stringify(x));
    const r=openRegistry(w.root,{now:()=>w.at,p2:{institutions:w.institutions,
      vault:{keys:new Map([[1,Buffer.from(w.key)]]),activeVersion:1},
      transport:async(origin,url,opts)=>{
        if(origin!==w.origin||opts.method!=="GET")throw Error("unexpected upstream");
        const p=new URL(url).pathname;
        if(p==="/api/v1/users/self/profile")return json({id:"71"});
        if(p==="/api/v1/courses")return json([{id:42,course_code:"Course A"}]);
        if(p==="/api/v1/courses/42/assignments")return json([{id:101,name:"A-second",published:true}]);
        throw Error("unexpected endpoint");
      }}});
    const prepare=Database.prototype.prepare;
    Database.prototype.prepare=function(sql){
      const stmt=prepare.call(this,sql);
      if(sql.includes("UPDATE p2_bindings SET synced_revision=?,sync_status='success'"))
        stmt.run=()=>process.exit(77);
      return stmt;
    };
    r.canvas.sync(r.authenticate("Bearer "+w.token)).then(()=>process.exit(2),()=>process.exit(3));
  `;
  await f.reopen(async()=>{
    const worker=new Worker(source,{eval:true,workerData:{database:require.resolve("better-sqlite3"),
      registry:require.resolve("../src/p1-registry"),root:f.root,at:f.clock.at,institutions,
      key:f.key,origin,token:a}});
    const exit=await new Promise((resolve,reject)=>{worker.once("error",reject);worker.once("exit",resolve);});
    assert.equal(exit,77,"must reach interrupted central write");
  });
  assert.equal(f.generation(f.a.accountId),2,"account commit survived interruption");
  assert.equal((await f.req("/v1/courses/42/assignments",{token:b})).body.items[0].title,"B");
  const status=await f.req("/v1/account",{token:a});
  const read=await f.req("/v1/courses/42/assignments",{token:a});
  assert.deepEqual({sync:status.body.academicSyncStatus,read:read.status},{sync:"required",read:503});
  assert.equal((await f.post("/v1/canvas/sync",a)).status,200);
  assert.equal(f.generation(f.a.accountId),3);
  assert.equal((await f.req("/v1/courses/42/assignments",{token:a})).body.items[0].title,"A");
});
test("R1-A: accepted sync preflight failures deny old success and preserve history",async t=>{
  const f=await fixture(t),a=f.sa.accessToken,b=f.sb.accessToken;
  await f.connect(a,"71","A");await f.connect(b,"72","B",3600,"other");
  for(const token of [a,b])assert.equal((await f.post("/v1/canvas/sync",token)).status,200);
  const route="/v1/courses/42/assignments",file=accountPath(f.root,f.a.accountId),saved=file+".saved";
  const assertFailed=async()=>{
    assert.equal((await f.req("/v1/account",{token:a})).body.academicSyncStatus,"failed");
    assert.equal((await f.req(route,{token:a})).status,503);
    assert.equal((await f.req(route,{token:b})).body.items[0].title,"B");
  };
  const observed=[];
  for(const corrupt of [false,true]){
    fs.renameSync(file,saved);
    if(corrupt)fs.writeFileSync(file,"corrupt",{mode:0o600});
    const count=f.p.calls.length;
    assert.equal((await f.post("/v1/canvas/sync",a)).status,503);
    assert.equal(f.p.calls.length,count);
    if(corrupt)fs.unlinkSync(file);else assert.equal(fs.existsSync(file),false);
    fs.renameSync(saved,file);
    observed.push({status:(await f.req("/v1/account",{token:a})).body.academicSyncStatus,read:(await f.req(route,{token:a})).status});
    assert.equal((await f.post("/v1/canvas/sync",a)).status,200);
  }
  const id=f.state(f.a.accountId).credential_id;
  const envelope=f.local(d=>d.prepare("SELECT envelope FROM p2_credentials WHERE id=?").get(id).envelope);
  f.local(d=>d.prepare("UPDATE p2_credentials SET envelope='corrupt' WHERE id=?").run(id));
  const count=f.p.calls.length;
  assert.equal((await f.post("/v1/canvas/sync",a)).status,503);assert.equal(f.p.calls.length,count);
  f.local(d=>d.prepare("UPDATE p2_credentials SET envelope=? WHERE id=?").run(envelope,id));
  observed.push({status:(await f.req("/v1/account",{token:a})).body.academicSyncStatus,read:(await f.req(route,{token:a})).status});
  assert.deepEqual(observed,Array(3).fill({status:"failed",read:503}));
  await assertFailed();assert.equal(f.generation(f.a.accountId),3);
  assert.equal((await f.post("/v1/canvas/sync",a)).status,200);assert.equal(f.generation(f.a.accountId),4);
});
test("R1-B: status and read/refresh eligibility agree on key drift and missing metadata",async t=>{
  const f=await fixture(t),a=f.sa.accessToken,b=f.sb.accessToken;
  await f.connect(a,"71","A");await f.connect(b,"72","B",3600,"other");
  for(const token of [a,b])assert.equal((await f.post("/v1/canvas/sync",token)).status,200);
  const route="/v1/courses/42/assignments",observed=[];
  async function denied(){
    const count=f.p.calls.length,status=await f.req("/v1/account",{token:a});
    observed.push([status.body.connectionStatus,status.body.academicSyncStatus]);
    assert.equal((await f.req(route,{token:a})).status,503);
    assert.equal((await f.post("/v1/canvas/refresh",a)).status,503);
    assert.equal((await f.post("/v1/canvas/sync",a)).status,503);
    assert.equal(f.p.calls.length,count);
    assert.equal((await f.req(route,{token:b})).body.items[0].title,"B");
  }
  f.registry.canvas.installDeveloperKey("fixture","synthetic-dev-secret",1);
  await denied();
  await f.connect(a,"71","A-reconnected");assert.equal((await f.post("/v1/canvas/sync",a)).status,200);
  f.local(d=>d.prepare("DELETE FROM p2_credentials WHERE id='fixture-key'").run());
  await denied();
  f.registry.canvas.installDeveloperKey("fixture","synthetic-dev-secret");
  await f.connect(a,"71","A-recovered");assert.equal((await f.post("/v1/canvas/sync",a)).status,200);
  const id=f.state(f.a.accountId).credential_id;
  f.local(d=>d.prepare("UPDATE p2_credentials SET owner_scope='wrong-scope' WHERE id=?").run(id));
  await denied();
  // Reconnect safely replaces the damaged reference without deleting an
  // unmatched row that could belong to another scope.
  await f.connect(a,"71","A-restored");assert.equal((await f.post("/v1/canvas/sync",a)).status,200);
  assert.equal(f.local(d=>d.prepare("SELECT owner_scope FROM p2_credentials WHERE id=?").get(id).owner_scope),"wrong-scope");
  await f.reopen(async()=>{},{institutions:[institutions[1]]});await denied();
  await f.reopen(async()=>{},{institutions});
  assert.deepEqual(observed,Array(4).fill(["reauthorization","unavailable"]));
  await f.connect(a,"71","A-final");assert.equal((await f.post("/v1/canvas/sync",a)).status,200);
  assert.equal((await f.req(route,{token:a})).body.items[0].title,"A-final");
});

test("R1: admission, concurrent and obsolete sync fences protect the superseding binding",async t=>{
  const f=await fixture(t),a=f.sa.accessToken,b=f.sb.accessToken,r=f.registry;
  await f.connect(a,"71","A");await f.connect(b,"72","B",3600,"other");
  for(const token of [a,b])assert.equal((await f.post("/v1/canvas/sync",token)).status,200);
  const route="/v1/courses/42/assignments",original=f.state(f.a.accountId),old=r.authenticate("Bearer "+a);
  const fresh=r.refresh(f.sa.refreshToken).accessToken;
  await assert.rejects(r.canvas.sync(old),{code:"UNAUTHENTICATED"});
  f.local(d=>d.prepare("UPDATE users SET academic_read=0 WHERE user_id=?").run(f.a.userId));
  assert.equal((await f.post("/v1/canvas/sync",fresh)).status,403);
  f.local(d=>d.prepare("UPDATE users SET academic_read=1 WHERE user_id=?").run(f.a.userId));
  assert.deepEqual(f.state(f.a.accountId),original);
  const gate={enter:deferred(),leave:deferred()};f.p.flags.sync=gate;
  const pending=f.post("/v1/canvas/sync",fresh);await gate.enter.promise;
  try{
    const during=f.state(f.a.accountId);
    assert.equal(during.sync_status,"required");assert.equal(during.synced_revision,null);
    assert.equal((await f.req(route,{token:fresh})).status,503);
    assert.equal((await f.post("/v1/canvas/sync",fresh)).status,409);
    assert.equal((await f.post("/v1/canvas/refresh",fresh)).status,409);
    assert.deepEqual(f.state(f.a.accountId),during);
    await f.connect(fresh,"71","A-new");
    const superseding=f.state(f.a.accountId);
    assert.notEqual(superseding.credential_id,original.credential_id);
    gate.leave.resolve();assert.equal((await pending).status,503);
    assert.deepEqual(f.state(f.a.accountId),superseding);
    assert.equal(f.generation(f.a.accountId),1);
  }finally{gate.leave.resolve();delete f.p.flags.sync;}
  assert.equal((await f.post("/v1/canvas/sync",fresh)).status,200);
  const final=f.state(f.a.accountId);
  await assert.rejects(r.canvas.sync(old),{code:"UNAUTHENTICATED"});
  assert.deepEqual(f.state(f.a.accountId),final);
  assert.equal((await f.req(route,{token:fresh})).body.items[0].title,"A-new");
  assert.equal((await f.req(route,{token:b})).body.items[0].title,"B");
  assert.equal(f.generation(f.b.accountId),1);
  // A mismatched marker must not report success when the read gate denies.
  f.local(d=>d.prepare("UPDATE p2_bindings SET synced_revision=NULL WHERE account_id=?").run(f.a.accountId));
  assert.equal((await f.req("/v1/account",{token:fresh})).body.academicSyncStatus,"required");
  assert.equal((await f.req(route,{token:fresh})).status,503);
  assert.equal((await f.post("/v1/canvas/sync",fresh)).status,200);
});

test("P3 stored activity reads isolate accounts and generations, never fetch provider",async t=>{
  const f=await fixture(t),a=f.sa.accessToken,b=f.sb.accessToken;
  const read=(token,q="view=pending")=>f.req("/v1/activities?"+q,{token});
  assert.equal((await read(a)).status,503);
  await f.connect(a,"901","P3-A");await f.connect(b,"902","P3-B");
  assert.equal((await read(a)).status,503);
  for(const token of [a,b])assert.equal((await f.post("/v1/canvas/sync",token)).status,200);
  const count=f.p.calls.length;
  const ar=await read(a),br=await read(b);
  assert.equal(ar.status,200);assert.equal(br.status,200);
  assert.equal(ar.body.accountId,f.a.accountId);assert.equal(br.body.accountId,f.b.accountId);
  assert.equal(ar.body.items[0].key,"42:101");assert.equal(br.body.items[0].key,"42:101");
  assert.equal(ar.body.items[0].title,"P3-A");assert.equal(br.body.items[0].title,"P3-B");
  assert.notEqual(ar.body.page.revision,br.body.page.revision);
  assert.deepEqual(ar.body.freshness,{source:"canvas",fetchedAt:new Date(f.clock.at).toISOString(),ageSeconds:0,maxAgeSeconds:60,state:"cached"});
  assert.equal((await read(a,"view=week")).body.items.length,1);
  assert.equal((await read(a,"view=saved")).body.page.total,0);
  assert.equal((await read(a,"view=today")).body.page.total,0);
  assert.equal((await read(b,"view=pending&offset=1&revision="+ar.body.page.revision)).status,409);
  assert.equal((await read(a,"view=pending&offset=1&revision="+ar.body.page.revision)).body.items.length,0);
  assert.equal((await read("legacy-token")).status,401);
  assert.equal(f.p.calls.length,count);
  f.clock.at+=59000;
  assert.equal((await read(a)).body.freshness.ageSeconds,59);
  f.clock.at+=1000;
  assert.equal((await read(a)).status,503);
  assert.equal(f.p.calls.length,count);
  assert.equal((await f.post("/v1/canvas/sync",a)).status,200);
  assert.equal((await read(a,"view=pending&offset=1&revision="+ar.body.page.revision)).status,409);
  f.p.flags.partial=true;
  assert.notEqual((await f.post("/v1/canvas/sync",a)).status,200);
  assert.equal((await read(a)).status,503);
  f.p.flags.partial=false;
  assert.equal((await f.post("/v1/canvas/sync",a)).status,200);
  assert.equal((await read(a)).status,200);
  assert.equal((await f.post("/v1/auth/logout",a)).status,200);
  assert.equal((await read(a)).status,401);
});

test("P3 actual mobile client and store: invite, OAuth, explicit sync, cancellation, isolation and recovery",async t=>{
  const {createLoopbackTestClient,memorySessionStorage}=await import("../mobile/src/api/auth-client.ts");
  const {createMobileRuntime}=await import("../mobile/src/api/runtime.ts");
  const f=await fixture(t),{p}=f,storage=memorySessionStorage();
  let gate,preSync,loseStatus=false,loseSync=false,loseRefresh=false,refreshCalls=0,readCalls=0;
  const transport=async(url,options)=>{
    assert.equal(new URL(url).origin,f.baseUrl());assert.equal(options.redirect,"error");assert.equal(options.credentials,"omit");
    const path=new URL(url).pathname;
    if(path==="/v1/canvas/sync"&&preSync){const pending=preSync;preSync=undefined;pending.enter.resolve();await pending.leave.promise;}
    const response=await fetch(url,options);
    if(path==="/v1/account"&&loseStatus){await response.text();throw Error("synthetic lost status");}
    if(path==="/v1/canvas/sync"&&loseSync){await response.text();throw Error("synthetic lost sync");}
    if(path==="/v1/auth/refresh"){refreshCalls++;if(loseRefresh){await response.text();throw Error("synthetic lost response");}}
    if(path==="/v1/activities"){
      readCalls++;
      if(gate){const pending=gate;gate=undefined;pending.enter.resolve();await pending.leave.promise;}
    }
    return response;
  };
  const client=createLoopbackTestClient(f.baseUrl(),transport,()=>f.clock.at,storage);
  const runtime=createMobileRuntime(client,()=>f.clock.at);
  const state=()=>runtime.getState(),store=()=>state().store;
  const tick=()=>{f.clock.tick+=60000;};
  const signIn=async(username)=>{
    assert.equal(await runtime.redeem(f.registry.issueInvite(f.owner.userId).invite,username,password),true);
    assert.match(state().recoveryCode,/^[A-Za-z0-9_-]{43}$/);
    runtime.acknowledgeRecovery();assert.equal(state().recoveryCode,undefined);
    assert.equal(await runtime.login(username,password),true);
    assert.equal(state().account.connectionStatus,"unconnected");assert.equal(runtime.ready(),false);
    return state().account.accountId;
  };
  const authorize=async(profile,label,deny=false)=>{
    const institution=state().institutions.find(i=>i.id==="fixture");
    let callback;
    assert.equal(await runtime.begin(institution,async url=>{
      const u=new URL(url);assert.equal(u.origin,origin);assert.equal(u.pathname,"/login/oauth2/auth");
      callback=await f.cb(u.searchParams.get("state"),deny?{error:"access_denied"}:{code:p.issue(profile,label)});
    }),true);
    assert.equal(callback.status,200);
    assert.equal(await runtime.check(),true);
  };
  const a=await signIn("mobile-a");
  await authorize("91","Mobile-A",true);assert.equal(state().account.oauthAttempt.state,"denied");
  await authorize("91","Mobile-A");assert.equal(state().account.connectionStatus,"connected");
  assert.equal(state().account.academicSyncStatus,"required");
  p.flags.paging=true;
  assert.equal(await runtime.sync(["today","pending"]),true);assert.equal(runtime.ready(),true);
  const first=store().getState();
  assert.equal(first.views.today.snapshot.data.items[0].title,"Mobile-A-extra");
  assert.equal(first.views.pending.snapshot.data.page.total,2);
  assert.equal(first.status.data.accountId,a);
  const providerCalls=p.calls.length;
  await store().load("week");await store().load("saved");
  assert.equal(store().getState().views.saved.snapshot.data.page.total,0);
  assert.equal(p.calls.length,providerCalls);
  await store().load("pending",false,1);
  const prefix=store().getState().views.pending.snapshot;
  assert.equal(prefix.data.page.nextOffset,1);
  const pageGate={enter:deferred(),leave:deferred()};gate=pageGate;
  const pending=store().load("pending",true);await pageGate.enter.promise;
  store().cancel("pending");pageGate.leave.resolve();await pending;
  assert.deepEqual(store().getState().views.pending.snapshot,prefix);
  // Same account resync produces a different generation even if content is unchanged.
  tick();
  const previousStore=store(),pre={enter:deferred(),leave:deferred()};preSync=pre;
  const priorReads=readCalls,priorProvider=p.calls.length,resync=runtime.sync(),coalesced=runtime.sync();
  await pre.enter.promise;
  await previousStore.load("week");await store().load("pending");await store().loadStatus();
  assert.equal(readCalls,priorReads);assert.equal(p.calls.length,priorProvider);assert.equal(runtime.ready(),false);
  pre.leave.resolve();assert.equal(await resync,true);assert.equal(await coalesced,true);
  assert.equal(previousStore.getState().views.pending.snapshot,undefined);
  const conflict=await client.academic.activities({view:"pending",limit:1,offset:1,revision:prefix.data.page.revision});
  assert.equal(conflict.status,409);
  await store().load("pending");
  assert.equal(store().getState().views.pending.snapshot.data.accountId,a);
  // A late response cannot appear after local sign-out and B login.
  const late={enter:deferred(),leave:deferred()};gate=late;
  const oldStore=store(),delayed=oldStore.load("week");await late.enter.promise;
  assert.equal(await runtime.signOut(),true);
  assert.equal(runtime.ready(),false);
  assert.equal(oldStore.getState().views.pending.snapshot,undefined);
  tick();const b=await signIn("mobile-b");assert.notEqual(a,b);
  // Reusing A's verified Canvas identity is denied by the real registry.
  let mismatch;
  const institution=state().institutions[0];
  assert.equal(await runtime.begin(institution,async url=>{
    mismatch=await f.cb(new URL(url).searchParams.get("state"),{code:p.issue("91","Wrong")});
  }),true);
  assert.equal(mismatch.status,503);assert.equal(state().account.oauthAttempt.state,"failed");
  await authorize("92","Mobile-B");
  assert.equal(await runtime.sync(["today","pending"]),true);
  late.leave.resolve();await delayed;
  assert.equal(store().getState().views.pending.snapshot.data.accountId,b);
  assert.equal(store().getState().views.pending.snapshot.data.items.find(i=>i.key==="42:101").title,"Mobile-B");
  assert.equal(store().getState().views.today.snapshot.data.items[0].title,"Mobile-B-extra");
  assert.equal(oldStore.getState().views.week.snapshot,undefined);
  // A real successful response held across the access deadline cannot publish,
  // including into a blank view, even without a tick.
  const delayedExpiry={enter:deferred(),leave:deferred()};gate=delayedExpiry;
  const expiryStore=store(),expiryLoad=expiryStore.load("week");
  await delayedExpiry.enter.promise;
  f.clock.at=Date.parse(storage.get().accessExpiresAt);tick();
  delayedExpiry.leave.resolve();await expiryLoad;
  assert.equal(expiryStore.getState().views.week.snapshot,undefined);
  // Clock expiry hides cached content; preemptive rotation is serialized.
  runtime.tick();
  assert.equal(store().getState().views.pending.snapshot,undefined);
  const oldToken=storage.get().accessToken;
  const before=refreshCalls;await Promise.all([client.renew(),client.renew()]);
  assert.equal(refreshCalls,before+1);assert.notEqual(storage.get().accessToken,oldToken);
  assert.equal((await f.req("/v1/activities",{token:oldToken})).status,401);
  assert.equal(await runtime.sync("pending"),true);
  // A successful real sync with lost metadata response must remain hidden.
  loseStatus=true;tick();
  assert.equal(await runtime.sync("pending"),false);assert.equal(runtime.ready(),false);
  assert.equal(state().account,undefined);assert.equal(store().getState().views.pending.snapshot,undefined);
  loseStatus=false;assert.equal(await runtime.check(),true);assert.equal(runtime.ready(),true);
  // A committed sync with a lost response is ambiguous, even with success metadata.
  loseSync=true;tick();
  assert.equal(await runtime.sync("pending"),false);assert.equal(runtime.ready(),false);
  assert.equal(state().account,undefined);
  loseSync=false;assert.equal(await runtime.check(),true);assert.equal(runtime.ready(),true);
  p.flags.partial=true;tick();
  assert.equal(await runtime.sync("pending"),false);
  assert.equal(runtime.ready(),false);assert.equal(store().getState().views.pending.snapshot,undefined);
  assert.equal(state().account.academicSyncStatus,"failed");
  p.flags.partial=false;p.flags.empty=true;
  assert.equal(await runtime.sync("pending"),true);
  assert.equal(store().getState().views.pending.snapshot.data.page.total,0);
  assert.equal(store().getState().views.pending.snapshot.data.items.length,0);
  // Lose the actual refresh response after the server rotated it; no replay.
  loseRefresh=true;const beforeLoss=refreshCalls;
  await assert.rejects(client.renew(),{code:"OFFLINE"});
  assert.equal(refreshCalls,beforeLoss+1);assert.equal(storage.get(),undefined);
  assert.equal(runtime.ready(),false);assert.equal(store().getState().views.pending.snapshot,undefined);
  assert.ok(readCalls>0);
  loseRefresh=false;tick();
  assert.equal(await runtime.login("mobile-b",password),true);
  const revoked=storage.get();
  assert.equal((await f.post("/v1/auth/logout",revoked.accessToken)).status,200);
  await assert.rejects(client.checkAccount(),{code:"UNAUTHENTICATED"});
  assert.equal(storage.get(),undefined);assert.equal(runtime.ready(),false);
});
