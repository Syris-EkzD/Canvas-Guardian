const {randomBytes,randomUUID,createHash}=require("node:crypto");
const {CoreError}=require("./core-errors");
const {createCoreCanvas,configuredOrigin,canonicalId}=require("./core-canvas");
const {createAcademicState}=require("./core-academic-state");
const {bindingFor,openAccount,initializeBoundAccount,verifyBoundAccount}=require("./p1-storage");
const {createVault,createSecretStore}=require("./p2-vault");
const {createCanvasTransport,destination}=require("./p2-transport");
const fail=code=>{throw new CoreError(code);};
const digest=x=>createHash("sha256").update(x).digest("hex");
const text=(x,n)=>typeof x==="string"&&x.length>0&&Buffer.byteLength(x)<=n;
const secret=x=>text(x,8192)&&/^[\x21-\x7e]+$/.test(x);
const STATE=/^[A-Za-z0-9_-]{43}$/;
const TTL=10*60_000;
const CALLBACK="/v1/canvas/oauth/callback";
const SCOPES=Object.freeze(["url:GET|/api/v1/users/:user_id/profile","url:GET|/api/v1/courses",
  "url:GET|/api/v1/courses/:course_id/assignments"]);
function catalogOf(entries) {
  if(!Array.isArray(entries)||!entries.length||entries.length>32)fail("SERVICE_UNAVAILABLE");
  const map=new Map(),origins=new Set(),keys=new Set();
  for(const c of entries) {
    let redirect,origin;
    try{redirect=new URL(c.redirectUri);origin=new URL(c.origin);}catch{fail("SERVICE_UNAVAILABLE");}
    if(!text(c.id,64)||!text(c.label,128)||!text(c.developerId,128)||!secret(c.clientId)||
      configuredOrigin(c.origin)!==c.origin||origin.port||origin.hostname.startsWith("[")||
      require("node:net").isIP(origin.hostname)||redirect.protocol!=="https:"||
      redirect.username||redirect.password||redirect.search||redirect.hash||redirect.pathname!==CALLBACK||
      redirect.href!==c.redirectUri||map.has(c.id)||origins.has(c.origin)||keys.has(c.developerId))
      fail("SERVICE_UNAVAILABLE");
    origins.add(c.origin);keys.add(c.developerId);
    map.set(c.id,Object.freeze({id:c.id,label:c.label,origin:c.origin,developerId:c.developerId,
      clientId:c.clientId,redirectUri:c.redirectUri}));
  }
  return map;
}
function createP2Lifecycle({db,root,now,tx,assertPrincipal,assertFamily,account,options}) {
  if(!options)fail("SERVICE_UNAVAILABLE");
  const catalog=catalogOf(options.institutions),vault=createVault(options.vault),store=createSecretStore(db,vault);
  const transport=options.transport||((origin,url,opts)=>createCanvasTransport(origin)(url,opts));
  const afterStage=options.afterStage||(()=>{}),afterStorage=options.afterStorage||(()=>{});
  const refreshing=new Set(),syncing=new Set();
  const binding=id=>db.prepare("SELECT * FROM p2_bindings WHERE account_id=?").get(id);
  const attempt=id=>db.prepare("SELECT * FROM p2_attempts WHERE account_id=?").get(id);
  const byState=state=>db.prepare("SELECT * FROM p2_attempts WHERE state_digest=?").get(digest(state));
  const credential=id=>db.prepare("SELECT * FROM p2_credentials WHERE id=?").get(id);
  const institution=id=>catalog.get(id)||fail("INVALID_REQUEST");
  function byOrigin(origin) {
    const c=[...catalog.values()].find(x=>x.origin===origin);
    if(!c)fail("ACCOUNT_UNVERIFIED");return c;
  }
  function keyMeta(c,revision) {
    const row=credential(c.developerId);
    if(!row||row.owner_scope!=="system:"+c.origin||row.type!=="canvas-developer"||
      revision!==undefined&&row.revision!==revision)fail("SERVICE_UNAVAILABLE");
    return {id:c.developerId,owner:"system:"+c.origin,type:"canvas-developer",revision:row.revision};
  }
  // Trusted local operator API, deliberately not mounted on HTTP.
  function installDeveloperKey(id,value,expected=0) {
    const c=institution(id);
    if(!secret(value)||!Number.isSafeInteger(expected)||expected<0)fail("INVALID_REQUEST");
    return tx(()=>{
      const meta={id:c.developerId,owner:"system:"+c.origin,type:"canvas-developer",revision:expected||1};
      if(expected===0){if(credential(meta.id))fail("VIEW_CHANGED");store.insert(meta,{clientSecret:value});}
      else {keyMeta(c,expected);store.replace(meta,expected+1,{clientSecret:value});}
      return {revision:expected+1};
    });
  }
  const oauthMeta=(a,id,revision)=>({owner:a.user_id+":"+a.account_id,id,type:"canvas-oauth",revision});
  function connectionStatus(a,b=binding(a.account_id)) {
    if(!b)return "unconnected";
    if(b.status!=="connected")return b.status;
    // Metadata eligibility only: no account file open, vault decryption or
    // provider request for status. Use the same checks as actual operations.
    try{credentialContext(a,b);}catch(error){
      if(error instanceof CoreError)return "reauthorization";
      throw error;
    }
    return b.expires_at<=now()?"auth_expired":"connected";
  }
  function syncStatus(a) {
    const b=binding(a.account_id);
    if(!b||connectionStatus(a,b)!=="connected")return "unavailable";
    return b.sync_status==="success"&&b.synced_revision!==a.binding_revision?"required":b.sync_status;
  }
  function attemptStatus(a) {
    const x=attempt(a.account_id);
    if(!x)return {state:"none",expiresAt:null};
    const active=["pending","exchanging","staged"].includes(x.status);
    return {state:active&&now()>=x.expires_at?"expired":x.status,
      expiresAt:new Date(x.expires_at).toISOString()};
  }
  function list(principal) {
    assertPrincipal(principal,"connection:manage:self");
    return {institutions:[...catalog.values()].map(({id,label,origin})=>({id,label,origin}))};
  }
  function cleanup(a,x) {
    if(!x)return;
    if(x.status==="staged") {
      // Unlink before deleting encrypted stage. Reserved identity survives abort.
      db.prepare("UPDATE p2_attempts SET status='cancelled',staged_id=NULL,staged_profile=NULL,staged_expires=NULL WHERE account_id=?").run(a.account_id);
      store.discard(oauthMeta(a,x.staged_id,x.expected_revision+1));
      db.prepare("UPDATE p2_bindings SET status='reauthorization' WHERE account_id=? AND status='staging'").run(a.account_id);
    } else db.prepare("UPDATE p2_attempts SET status='cancelled' WHERE account_id=?").run(a.account_id);
  }
  function start(principal,id) {
    const c=institution(id);
    const state=randomBytes(32).toString("base64url");
    return tx(()=>{
      const a=assertPrincipal(principal,"connection:manage:self"),b=binding(a.account_id),old=attempt(a.account_id);
      if(b&&b.origin!==c.origin||a.canvas_origin&&a.canvas_origin!==c.origin)fail("ACCOUNT_UNVERIFIED");
      const key=keyMeta(c);
      if(old?.status==="staged"&&old.expires_at>now())fail("VIEW_CHANGED");
      cleanup(a,old);
      if(b)db.prepare("UPDATE p2_bindings SET operation_revision=operation_revision+1,status=CASE WHEN status='refreshing' THEN 'uncertain' ELSE status END WHERE account_id=?").run(a.account_id);
      const op=binding(a.account_id)?.operation_revision??0;
      db.prepare("DELETE FROM p2_attempts WHERE account_id=?").run(a.account_id);
      const expires=now()+TTL;
      db.prepare("INSERT INTO p2_attempts VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL)")
        .run(a.account_id,digest(state),a.user_id,principal.deviceId,principal.sessionId,principal.authVersion,
          c.id,c.origin,c.developerId,key.revision,c.clientId,c.redirectUri,a.binding_revision,op,expires,"pending");
      const url=new URL(c.origin+"/login/oauth2/auth");
      url.search=new URLSearchParams({client_id:c.clientId,response_type:"code",redirect_uri:c.redirectUri,
        state,scope:SCOPES.join(" ")}).toString();
      return {authorizationUrl:url.href,expiresAt:new Date(expires).toISOString()};
    });
  }
  function checkedAttempt(x,status) {
    const latest=attempt(x.account_id);
    if(!latest||latest.state_digest!==x.state_digest||latest.status!==status||now()>=latest.expires_at)fail("INVALID_REQUEST");
    const a=assertFamily({userId:latest.user_id,accountId:latest.account_id,deviceId:latest.device_id,
      sessionId:latest.session_id,authVersion:latest.auth_version});
    const c=institution(latest.institution_id),b=binding(a.account_id);
    if(a.binding_revision!==latest.expected_revision||(b?.operation_revision??0)!==latest.operation_revision||
      c.origin!==latest.origin||c.developerId!==latest.developer_id||c.clientId!==latest.client_id||c.redirectUri!==latest.redirect_uri)
      fail("ACCOUNT_UNVERIFIED");
    keyMeta(c,latest.developer_revision);
    return {a,b,c,x:latest};
  }
  function tokenPayload(raw,oldRefresh) {
    if(!raw||typeof raw!=="object"||Array.isArray(raw)||raw.error!==undefined||
      !secret(raw.access_token)||typeof raw.token_type!=="string"||raw.token_type.toLowerCase()!=="bearer"||
      !Number.isSafeInteger(raw.expires_in)||raw.expires_in<1||raw.expires_in>3600||
      !secret(raw.refresh_token===undefined?oldRefresh:raw.refresh_token))fail("UPSTREAM_INVALID");
    const profile=raw.user===undefined?null:canonicalId(raw.user?.id);
    return {accessToken:raw.access_token,refreshToken:raw.refresh_token??oldRefresh,profile,
      expiresAt:now()+raw.expires_in*1000};
  }
  function fetchFor(c,fence) {
    return async(url,opts)=>{
      fence();destination(c.origin,url,opts.method||"GET");
      const res=await transport(c.origin,url,opts);
      fence();
      if(res.redirected||res.url&&res.url!==url||res.status>=300&&res.status<400)fail("UPSTREAM_INVALID");
      return res;
    };
  }
  async function exchange(c,keyRevision,parameters,fence,oldRefresh) {
    fence();
    const value=store.get(keyMeta(c,keyRevision));
    if(!secret(value?.clientSecret))fail("SERVICE_UNAVAILABLE");
    const payload=new URLSearchParams({...parameters,client_id:c.clientId,client_secret:value.clientSecret,redirect_uri:c.redirectUri});
    const signal=AbortSignal.timeout(15000);
    const response=await fetchFor(c,fence)(c.origin+"/login/oauth2/token",{method:"POST",
      headers:{"Content-Type":"application/x-www-form-urlencoded",Accept:"application/json"},
      body:payload.toString(),redirect:"manual",signal});
    if(!response.ok){
      const error=new CoreError("UPSTREAM_FAILED");error.reauthorization=[400,401,403].includes(response.status);throw error;
    }
    if(!response.body)fail("UPSTREAM_INVALID");
    let size=0;const chunks=[],reader=response.body.getReader();
    try{while(true){const {done,value}=await reader.read();fence();signal.throwIfAborted();if(done)break;
      size+=value.byteLength;if(size>65536)fail("UPSTREAM_INVALID");chunks.push(Buffer.from(value));}}
    finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
    fence();
    let raw;try{raw=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));}catch{fail("UPSTREAM_INVALID");}
    return tokenPayload(raw,oldRefresh);
  }
  function adapter(c,value,profile,fence) {
    return createCoreCanvas({baseUrl:c.origin,token:value.accessToken,profileId:profile,fetchImpl:fetchFor(c,fence)});
  }
  function stagedRow(a,b,x) {
    return {...a,connection_status:"verified",binding_id:b.binding_id,canvas_origin:b.origin,
      canvas_profile_id:x.staged_profile,binding_revision:x.expected_revision+1};
  }
  function publishStaged(x,accessFence=()=>{}) {
    accessFence();
    let {a,b,c,x:latest}=checkedAttempt(x,"staged");
    if(!b||b.profile_id!==latest.staged_profile||b.origin!==c.origin||latest.staged_expires<=now())fail("ACCOUNT_UNVERIFIED");
    const meta=oauthMeta(a,latest.staged_id,latest.expected_revision+1);
    const value=store.get(meta);
    if(!secret(value?.accessToken)||!secret(value?.refreshToken)||value.expiresAt!==latest.staged_expires)fail("SERVICE_UNAVAILABLE");
    initializeBoundAccount(root,stagedRow(a,b,latest),now);
    afterStorage(a.account_id);
    return tx(()=>{
      accessFence();
      const current=checkedAttempt(x,"staged");a=current.a;b=current.b;latest=current.x;
      if(!b||b.profile_id!==latest.staged_profile||b.origin!==c.origin||latest.staged_expires<=now())fail("ACCOUNT_UNVERIFIED");
      verifyBoundAccount(root,stagedRow(a,b,latest));
      const old=b.credential_id?oauthMeta(a,b.credential_id,b.credential_revision):null;
      if(db.prepare("UPDATE accounts SET connection_status='verified',binding_id=?,canvas_origin=?,canvas_profile_id=?,binding_revision=binding_revision+1 WHERE account_id=? AND binding_revision=?")
        .run(b.binding_id,b.origin,b.profile_id,a.account_id,latest.expected_revision).changes!==1)fail("VIEW_CHANGED");
      db.prepare("UPDATE p2_bindings SET developer_id=?,developer_revision=?,credential_id=?,credential_revision=?,expires_at=?,status='connected',synced_revision=NULL,sync_status='required' WHERE account_id=?")
        .run(latest.developer_id,latest.developer_revision,latest.staged_id,latest.expected_revision+1,latest.staged_expires,a.account_id);
      db.prepare("UPDATE p2_attempts SET status='completed',staged_id=NULL,staged_profile=NULL,staged_expires=NULL WHERE account_id=?").run(a.account_id);
      // A metadata-damaged old reference must not block verified reconnect.
      // Discard only an exact owned record; an unmatched orphan is left alone.
      if(old)store.discard(old);
      return {connectionStatus:"connected",syncRequired:true};
    });
  }
  async function callback(params) {
    if(!params||typeof params.state!=="string"||!STATE.test(params.state)||
      (params.code!==undefined) === (params.error!==undefined)||
      params.code!==undefined&&!secret(params.code)||params.error!==undefined&&!text(params.error,128))fail("INVALID_REQUEST");
    let x;
    tx(()=>{
      x=byState(params.state);if(!x)fail("INVALID_REQUEST");
      checkedAttempt(x,"pending");
      db.prepare("UPDATE p2_attempts SET status=? WHERE account_id=?").run(params.error!==undefined?"denied":"exchanging",x.account_id);
    });
    if(params.error!==undefined)return {connectionStatus:"denied"};
    const fence=()=>checkedAttempt(x,"exchanging");
    try {
      let {a,b,c}=fence();
      const value=await exchange(c,x.developer_revision,{grant_type:"authorization_code",code:params.code},fence);
      fence();
      if(!value.profile)fail("UPSTREAM_INVALID");
      if(b&&b.profile_id!==value.profile||a.canvas_profile_id&&a.canvas_profile_id!==value.profile)fail("ACCOUNT_UNVERIFIED");
      await adapter(c,value,value.profile,fence).verify();
      fence();
      tx(()=>{
        const current=fence();a=current.a;b=current.b;
        if(b&&b.profile_id!==value.profile||a.canvas_profile_id&&a.canvas_profile_id!==value.profile)fail("ACCOUNT_UNVERIFIED");
        const existing=db.prepare("SELECT account_id FROM p2_bindings WHERE origin=? AND profile_id=?").get(c.origin,value.profile);
        if(existing&&existing.account_id!==a.account_id)fail("ACCOUNT_UNVERIFIED");
        const id=randomUUID();
        store.insert(oauthMeta(a,id,x.expected_revision+1),{accessToken:value.accessToken,refreshToken:value.refreshToken,expiresAt:value.expiresAt});
        if(!b)db.prepare("INSERT INTO p2_bindings(account_id,binding_id,origin,profile_id,status,operation_revision) VALUES (?,?,?,?,'staging',?)")
          .run(a.account_id,a.binding_id||randomUUID(),c.origin,value.profile,x.operation_revision);
        db.prepare("UPDATE p2_attempts SET status='staged',staged_id=?,staged_profile=?,staged_expires=? WHERE account_id=?")
          .run(id,value.profile,value.expiresAt,a.account_id);
      });
    }catch(error){
      // Failure after a consumed code never retries the exchange. Only matching
      // in-flight attempt is changed; a valid old connection is not overwritten.
      tx(()=>db.prepare("UPDATE p2_attempts SET status='failed' WHERE state_digest=? AND status='exchanging'").run(x.state_digest));
      throw error instanceof CoreError?error:new CoreError("UPSTREAM_FAILED");
    }
    afterStage(x.account_id);
    return publishStaged(x);
  }
  function resume(principal) {
    const a=assertPrincipal(principal,"connection:manage:self"),x=attempt(a.account_id);
    if(!x||x.status!=="staged"||x.session_id!==principal.sessionId||x.device_id!==principal.deviceId)fail("INVALID_REQUEST");
    return publishStaged(x,()=>assertPrincipal(principal,"connection:manage:self"));
  }
  function cancel(principal) {
    return tx(()=>{
      const a=assertPrincipal(principal,"connection:manage:self");
      cleanup(a,attempt(a.account_id));
      return {cancelled:true};
    });
  }
  function credentialContext(a,b) {
    if(!b||b.account_id!==a.account_id||a.lifecycle!=="active"||a.storage_status!=="ready"||
      a.connection_status!=="verified"||a.binding_id!==b.binding_id||
      a.canvas_origin!==b.origin||a.canvas_profile_id!==b.profile_id||a.binding_revision!==b.credential_revision||
      !Number.isSafeInteger(b.credential_revision)||b.credential_revision<1||
      !Number.isSafeInteger(b.developer_revision)||b.developer_revision<1||
      !Number.isSafeInteger(b.expires_at)||b.expires_at<1)fail("ACCOUNT_UNVERIFIED");
    const c=byOrigin(b.origin);
    if(c.developerId!==b.developer_id)fail("ACCOUNT_UNVERIFIED");
    keyMeta(c,b.developer_revision);
    const meta=oauthMeta(a,b.credential_id,b.credential_revision),record=credential(meta.id);
    if(!record||record.owner_scope!==meta.owner||record.type!==meta.type||record.revision!==meta.revision)fail("SERVICE_UNAVAILABLE");
    return {a,b,c,meta};
  }
  function current(principal,scope="academic:read",allowExpired=false) {
    const a=assertPrincipal(principal,scope),b=binding(a.account_id);
    if(!b||b.status!=="connected")fail("ACCOUNT_UNVERIFIED");
    const context=credentialContext(a,b);
    if(!allowExpired&&b.expires_at<=now())fail("ACCOUNT_UNVERIFIED");
    return context;
  }
  function checkRead(principal) {
    const {a,b}=current(principal);
    if(b.synced_revision!==a.binding_revision||b.sync_status!=="success")fail("SNAPSHOT_UNAVAILABLE");
    return a;
  }
  function same(principal,captured,status,scope) {
    const a=assertPrincipal(principal,scope),b=binding(a.account_id);
    if(!b||a.binding_revision!==captured.a.binding_revision||a.connection_status!=="verified"||
      a.binding_id!==captured.a.binding_id||a.canvas_origin!==captured.a.canvas_origin||a.canvas_profile_id!==captured.a.canvas_profile_id||
      b.binding_id!==captured.b.binding_id||b.origin!==captured.b.origin||b.profile_id!==captured.b.profile_id||
      b.developer_id!==captured.b.developer_id||b.developer_revision!==captured.b.developer_revision||b.expires_at!==captured.b.expires_at||
      b.operation_revision!==captured.b.operation_revision||b.credential_id!==captured.b.credential_id||
      b.credential_revision!==captured.b.credential_revision||b.status!==status||
      status==="connected"&&b.expires_at<=now())fail("ACCOUNT_UNVERIFIED");
    credentialContext(a,b);
    return a;
  }
  function secretFor(captured) {
    const value=store.get(captured.meta);
    if(!secret(value?.accessToken)||!secret(value?.refreshToken)||value.expiresAt!==captured.b.expires_at)fail("SERVICE_UNAVAILABLE");
    return value;
  }
  function academicFor(captured,fence) {
    return createAcademicState({binding:bindingFor(root,captured.a),checkBinding:fence,
      openVerifiedState:write=>openAccount(root,captured.a,!write)});
  }
  async function sync(principal) {
    const actor=assertPrincipal(principal,"academic:read"),id=actor.account_id;
    if(syncing.has(id)||refreshing.has(id))fail("VIEW_CHANGED");
    const captured=current(principal);
    syncing.add(id);
    const fence=()=>same(principal,captured,"connected","academic:read");
    try{
      // Invalidate a previous success DURABLY before opening the account
      // DB or resolving a secret. Only this admitted, fenced operation may
      // re-enable reads after complete publication. No cross-file atomicity.
      tx(()=>{fence();db.prepare("UPDATE p2_bindings SET synced_revision=NULL,sync_status='required' WHERE account_id=?").run(id);});
      let academic,generation,providerIdentityFailed=false,authRejected=false;
      const attemptedAt=new Date(now()).toISOString();
      try{
        academic=academicFor(captured,fence);generation=academic.capture();
        const value=secretFor(captured);
        const guarded=async(url,opts)=>{
          const res=await fetchFor(captured.c,fence)(url,opts);
          if(res.status===401||res.status===403)authRejected=true;
          return res;
        };
        let candidate;
        try{
          candidate=await createCoreCanvas({baseUrl:captured.c.origin,token:value.accessToken,
            profileId:captured.b.profile_id,fetchImpl:guarded}).loadSnapshot();
        }catch(error){
          providerIdentityFailed=error.code==="ACCOUNT_UNVERIFIED";
          throw error;
        }
        fence();
        const next=academic.publish(generation,candidate,attemptedAt,new Date(now()).toISOString());
        // The previous marker is already invalid. A crash between this
        // account commit and the central success commit requires sync again.
        tx(()=>{fence();db.prepare("UPDATE p2_bindings SET synced_revision=?,sync_status='success' WHERE account_id=?")
          .run(captured.a.binding_revision,id);});
        return {generation:next,syncStatus:"success"};
      }catch(error){
        // Rejected/obsolete authority must not alter a superseding binding.
        // Record central failure first, even if the academic DB is unreadable.
        tx(()=>{fence();db.prepare("UPDATE p2_bindings SET synced_revision=NULL,sync_status='failed' WHERE account_id=?").run(id);});
        if(academic&&generation!==undefined){
          // Best effort account-local diagnostic. It cannot reopen the
          // central read gate or overwrite a newer generation (Core CAS).
          try{academic.recordFailure(generation,attemptedAt,error.code||"UPSTREAM_FAILED");}catch{}
        }
        if(authRejected||providerIdentityFailed)tx(()=>{
          fence();
          db.prepare("UPDATE p2_bindings SET status='reauthorization',operation_revision=operation_revision+1 WHERE account_id=?").run(id);
        });
        throw error instanceof CoreError?error:new CoreError("UPSTREAM_FAILED");
      }
    }finally{syncing.delete(id);}
  }
  async function refresh(principal) {
    const actor=assertPrincipal(principal,"connection:manage:self");
    if(refreshing.has(actor.account_id)||syncing.has(actor.account_id))fail("VIEW_CHANGED");
    const captured=current(principal,"connection:manage:self",true),id=captured.a.account_id;
    // Validate account storage before resolving a credential.
    verifyBoundAccount(root,captured.a);
    const value=secretFor(captured);
    refreshing.add(id);
    try{
      tx(()=>{
        const latest=current(principal,"connection:manage:self",true);
        if(latest.b.operation_revision!==captured.b.operation_revision||latest.a.binding_revision!==captured.a.binding_revision)fail("VIEW_CHANGED");
        db.prepare("UPDATE p2_bindings SET status='refreshing' WHERE account_id=?").run(id);
      });
      const fence=()=>same(principal,captured,"refreshing","connection:manage:self");
      try{
        const next=await exchange(captured.c,captured.b.developer_revision,{grant_type:"refresh_token",refresh_token:value.refreshToken},fence,value.refreshToken);
        fence();
        if(next.profile&&next.profile!==captured.b.profile_id)fail("ACCOUNT_UNVERIFIED");
        await adapter(captured.c,next,captured.b.profile_id,fence).verify();
        fence();
        return tx(()=>{
          fence();
          const revision=captured.a.binding_revision+1;
          store.replace(captured.meta,revision,{accessToken:next.accessToken,refreshToken:next.refreshToken,expiresAt:next.expiresAt});
          if(db.prepare("UPDATE accounts SET binding_revision=? WHERE account_id=? AND binding_revision=?").run(revision,id,captured.a.binding_revision).changes!==1)fail("VIEW_CHANGED");
          db.prepare("UPDATE p2_bindings SET credential_revision=?,expires_at=?,status='connected',operation_revision=operation_revision+1,synced_revision=NULL,sync_status='required' WHERE account_id=?")
            .run(revision,next.expiresAt,id);
          return {connectionStatus:"connected"};
        });
      }catch(error){
        // Internal failure bookkeeping, never activates a credential or retries.
        // Fence on operation identity even if the caller's access lease rotated.
        tx(()=>db.prepare("UPDATE p2_bindings SET status=? WHERE account_id=? AND status='refreshing' AND operation_revision=? AND credential_revision=?")
          .run(error.reauthorization||error.code==="ACCOUNT_UNVERIFIED"?"reauthorization":"uncertain",id,captured.b.operation_revision,captured.b.credential_revision));
        throw error instanceof CoreError?error:new CoreError("UPSTREAM_FAILED");
      }
    }finally{refreshing.delete(id);}
  }
  async function disconnect(principal) {
    const a=assertPrincipal(principal,"connection:manage:self"),b=binding(a.account_id);
    let revoke;
    if(b?.credential_id) {
      try{
        const value=store.get(oauthMeta(a,b.credential_id,b.credential_revision));
        const c=byOrigin(b.origin);if(secret(value?.accessToken))revoke={c,token:value.accessToken};
      }catch{} // Local disconnect must work even if the vault is unreadable.
    }
    tx(()=>{
      assertPrincipal(principal,"connection:manage:self");
      cleanup(a,attempt(a.account_id));
      if(b){
        db.prepare("UPDATE p2_bindings SET status='disconnected',credential_id=NULL,credential_revision=NULL,expires_at=NULL,operation_revision=operation_revision+1,synced_revision=NULL,sync_status='required' WHERE account_id=?").run(a.account_id);
        if(a.binding_revision>0)db.prepare("UPDATE accounts SET binding_revision=binding_revision+1 WHERE account_id=?").run(a.account_id);
        if(b.credential_id)store.discard(oauthMeta(a,b.credential_id,b.credential_revision));
      }
    });
    let upstreamRevocation=b?.credential_id?"unavailable":"not_attempted";
    if(revoke){
      try {
        const res=await fetchFor(revoke.c,()=>{})(revoke.c.origin+"/login/oauth2/token",{method:"DELETE",
          headers:{Authorization:"Bearer "+revoke.token,Accept:"application/json"},redirect:"manual",signal:AbortSignal.timeout(15000)});
        upstreamRevocation=res.ok?"accepted":"failed";
      }catch{upstreamRevocation="uncertain";}
    }
    assertPrincipal(principal,"connection:manage:self");
    return {connectionStatus:"disconnected",upstreamRevocation};
  }
  return Object.freeze({installDeveloperKey,list,start,callback,resume,cancel,sync,refresh,disconnect,connectionStatus,syncStatus,attemptStatus,checkRead});
}
module.exports={createP2Lifecycle,SCOPES,CALLBACK};
