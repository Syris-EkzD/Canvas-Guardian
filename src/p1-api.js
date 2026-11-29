const { randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { createCoreApi, activityDto } = require("./core-api");
const { readCourses, normalized } = require("./core-course-service");
const { CoreError } = require("./core-errors");

const fail = code => { throw new CoreError(code); };
const routes = {
  "/v1/auth/redeem": ["POST",["invite","username","password"]],
  "/v1/auth/login": ["POST",["username","password"]],
  "/v1/auth/refresh": ["POST",["refreshToken"]],
  "/v1/auth/logout": ["POST",[]],
  "/v1/auth/revoke-device": ["POST",["deviceId"]],
  "/v1/account": ["GET",[]],
};
const canvasRoutes={
  "/v1/canvas/institutions":["GET",[]],
  "/v1/canvas/oauth/start":["POST",["institutionId"]],
  "/v1/canvas/oauth/cancel":["POST",[]],
  "/v1/canvas/oauth/resume":["POST",[]],
  "/v1/canvas/refresh":["POST",[]],
  "/v1/canvas/disconnect":["POST",[]],
  "/v1/canvas/sync":["POST",[]],
  "/v1/canvas/oauth/callback":["GET",[]]
};
const callbackRoute="/v1/canvas/oauth/callback";
function callbackParams(target) {
  if(typeof target!=="string"||target.length>12288||!target.startsWith(callbackRoute+"?")||target.includes("#"))fail("INVALID_REQUEST");
  const raw=target.slice(callbackRoute.length+1);
  if(!raw||/%(?![0-9a-f]{2})/i.test(raw))fail("INVALID_REQUEST");
  const p=new URLSearchParams(raw),fields=[...p.keys()];
  if(fields.length!==2||new Set(fields).size!==2||!p.has("state")||
    !(p.has("code")||p.has("error")))fail("INVALID_REQUEST");
  return Object.fromEntries(p);
}
function createP1Api({registry,now=Date.now,monotonic=()=>performance.now()}) {
  const activeRoutes=registry.canvas?{...routes,...canvasRoutes}:routes;
  // This slice has no upstream transport, so it never reports a fresh live
  // generation. Older or unsuccessful snapshots fail closed until P2.
  function resolveService(principal) {
    const context=registry.resolveAcademic(principal);
    const academic=context.storageHandle, accountId=context.accountId;
    return {
      status:()=>({accountId,timezone:context.timezone,...academic.status(),
        scheduleConfiguredMinutes:10,runtimeHealth:"unverified"}),
      activities(query) {
        return academic.read({activities:true}, ({sync,assignments,overrides})=>{
          const at=now(), fetchedAt=sync.last_success_at, age=at-Date.parse(fetchedAt);
          if (!sync.generation || sync.last_result!=="success" || !Number.isFinite(age) || age<0 || age>=60_000)
            fail("SNAPSHOT_UNAVAILABLE");
          if(context.timezone!=="Asia/Manila")fail("SERVICE_UNAVAILABLE");
          return activityDto(query,{snapshot:{fetchedAt},state:"cached"},assignments.map(normalized),overrides,
            {accountId,evaluatedAt:new Date(at),ageSeconds:Math.floor(age/1000),
              revisionContext:[context.optionalVerifiedCanvasBinding.revision,sync.generation]});
        });
      },
      courses(route,courseId,query) {
        const result=academic.read({},({sync})=>{
          const age=now()-Date.parse(sync.last_success_at);
          if (!sync.generation || sync.last_result!=="success" || !Number.isFinite(age) || age<0 || age>=60_000)
            fail("SNAPSHOT_UNAVAILABLE");
          return {generation:sync.generation,state:"cached"};
        });
        return readCourses({academic,accountId,result,route,courseId,query,now:now()});
      }
    };
  }
  const server=createCoreApi({authenticate:header=>registry.authenticate(header),resolveService,
    allowedRoutes:["status","courses","course","assignments",...(registry.canvas?["activities"]:[])],monotonic});
  const core=server.listeners("request")[0];
  server.removeListener("request",core);
  let start=monotonic(), count=0;
  function budget() {
    const tick=monotonic();
    if(tick<start || tick-start>=60_000){start=tick;count=0;}
    if(++count>120) throw new CoreError("RATE_LIMITED",60);
  }
  function send(res,status,data,headers={}) {
    if(res.destroyed||res.writableEnded)return;
    const body=JSON.stringify(data);
    res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store",
      "X-Content-Type-Options":"nosniff","Content-Length":Buffer.byteLength(body),Connection:"close",...headers});
    res.end(body);
  }
  function principal(req,scope) {
    const auth=req.headersDistinct.authorization;
    if(auth?.length!==1)fail("UNAUTHENTICATED");
    return registry.authenticate(auth[0],scope);
  }
  async function body(req,fields) {
    const length=req.headers["content-length"];
    if(!fields.length){
      if(length!==undefined&&length!=="0")fail("INVALID_REQUEST");
      return {};
    }
    if(req.headers["content-type"]!=="application/json" || typeof length!=="string" ||
        !/^[1-9]\d{0,3}$/.test(length)||Number(length)>4096)fail("INVALID_REQUEST");
    const chunks=[];let bytes=0;
    for await(const chunk of req){
      bytes+=chunk.length;
      if(bytes>4096||bytes>Number(length))fail("INVALID_REQUEST");
      chunks.push(chunk);
    }
    if(bytes!==Number(length))fail("INVALID_REQUEST");
    let data;
    try{data=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));}
    catch{fail("INVALID_REQUEST");}
    if(!data||typeof data!=="object"||Array.isArray(data)||Object.keys(data).length!==fields.length||
      fields.some(key=>!Object.hasOwn(data,key)||typeof data[key]!=="string"))fail("INVALID_REQUEST");
    return data;
  }
  async function authRoute(req,res,route) {
    const requestId=randomUUID(), [method,fields]=activeRoutes[route];
    try{
      budget();
      if(req.method!==method)fail("METHOD_NOT_ALLOWED");
      if(Object.values(req.headersDistinct).some(values=>values.length!==1)||
        req.headers["transfer-encoding"]!==undefined||req.headers.expect!==undefined)fail("INVALID_REQUEST");
      let actor,scope;
      if(route==="/v1/account"||route.startsWith("/v1/canvas/")&&route!==callbackRoute)
        scope=route==="/v1/canvas/sync"?"academic:read":"connection:manage:self";
      if(route==="/v1/auth/logout"||route==="/v1/auth/revoke-device")scope="session:manage:self";
      if(scope)actor=principal(req,scope);
      const data=await body(req,fields);
      // Body receipt can yield to refresh/revocation. Revalidate the exact
      // presented token, not merely the session ID, before any effect/read.
      if(actor) {
        const latest=principal(req,scope);
        if (["userId","accountId","deviceId","sessionId","authVersion"].some(key=>latest[key]!==actor[key]))
          fail("UNAUTHENTICATED");
        actor=latest;
      }
      let result;
      switch(route){
        case "/v1/auth/redeem": result=await registry.redeem(data.invite,data.username,data.password);break;
        case "/v1/auth/login": result=await registry.login(data.username,data.password);break;
        case "/v1/auth/refresh":result=registry.refresh(data.refreshToken);break;
        case "/v1/auth/logout":registry.revokeDevice(actor,actor.deviceId);result={revoked:true};break;
        case "/v1/auth/revoke-device":registry.revokeDevice(actor,data.deviceId);result={revoked:true};break;
        case "/v1/account":result=registry.connection(actor);break;
        case "/v1/canvas/institutions":result=registry.canvas.list(actor);break;
        case "/v1/canvas/oauth/start":result=registry.canvas.start(actor,data.institutionId);break;
        case "/v1/canvas/oauth/cancel":result=registry.canvas.cancel(actor);break;
        case "/v1/canvas/oauth/resume":result=registry.canvas.resume(actor);break;
        case "/v1/canvas/oauth/callback":result=await registry.canvas.callback(callbackParams(req.url));break;
        case "/v1/canvas/refresh":result=await registry.canvas.refresh(actor);break;
        case "/v1/canvas/disconnect":result=await registry.canvas.disconnect(actor);break;
        case "/v1/canvas/sync":result=await registry.canvas.sync(actor);break;
      }
      if(actor&&route.startsWith("/v1/canvas/"))registry.assertPrincipal(actor,scope);
      send(res,route==="/v1/auth/redeem"?201:200,result);
    }catch(error){
      const safe=error instanceof CoreError?error:new CoreError("INTERNAL_ERROR"), headers={};
      if(safe.status===401)headers["WWW-Authenticate"]="Bearer";
      if(safe.status===405)headers.Allow=method;
      if(safe.retryAfter)headers["Retry-After"]=String(safe.retryAfter);
      send(res,safe.status,{error:{code:safe.code,message:safe.message,requestId}},headers);
    }
  }
  server.on("request",(req,res)=>{
    if(registry.canvas&&typeof req.url==="string"&&req.url.startsWith(callbackRoute+"?"))void authRoute(req,res,callbackRoute);
    else if(Object.hasOwn(activeRoutes,req.url))void authRoute(req,res,req.url);
    else void core(req,res);
  });
  return server;
}
async function startP1Api({registry,now,monotonic,port=0}){
  const server=createP1Api({registry,now,monotonic});
  await new Promise((resolve,reject)=>{
    server.once("error",reject);
    server.listen(port,"127.0.0.1",()=>{server.off("error",reject);resolve();});
  });
  return {server,stop:()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();})};
}
module.exports={createP1Api,startP1Api};
