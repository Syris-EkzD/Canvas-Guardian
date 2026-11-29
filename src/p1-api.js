const { randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { createCoreApi } = require("./core-api");
const { readCourses } = require("./core-course-service");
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
function createP1Api({registry,now=Date.now,monotonic=()=>performance.now()}) {
  // This slice has no upstream transport, so it never reports a fresh live
  // generation. Older or unsuccessful snapshots fail closed until P2.
  function resolveService(principal) {
    const context=registry.resolveAcademic(principal);
    const academic=context.storageHandle, accountId=context.accountId;
    return {
      status:()=>({accountId,timezone:context.timezone,...academic.status(),
        scheduleConfiguredMinutes:10,runtimeHealth:"unverified"}),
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
    allowedRoutes:["status","courses","course","assignments"],monotonic});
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
    const requestId=randomUUID(), [method,fields]=routes[route];
    try{
      budget();
      if(req.method!==method)fail("METHOD_NOT_ALLOWED");
      if(Object.values(req.headersDistinct).some(values=>values.length!==1)||
        req.headers["transfer-encoding"]!==undefined||req.headers.expect!==undefined)fail("INVALID_REQUEST");
      let actor;
      if(route==="/v1/account")actor=principal(req,"connection:manage:self");
      if(route==="/v1/auth/logout"||route==="/v1/auth/revoke-device")actor=principal(req,"session:manage:self");
      const data=await body(req,fields);
      // Body receipt can yield to refresh/revocation. Revalidate the exact
      // presented token, not merely the session ID, before any effect/read.
      if(actor) {
        const latest=principal(req,route==="/v1/account"?"connection:manage:self":"session:manage:self");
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
      }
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
    if(Object.hasOwn(routes,req.url))void authRoute(req,res,req.url);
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
