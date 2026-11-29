const https=require("node:https");
const dns=require("node:dns/promises");
const net=require("node:net");
const {CoreError}=require("./core-errors");
const {configuredOrigin}=require("./core-canvas");
const invalid=()=>{throw new CoreError("UPSTREAM_INVALID");};
const unavailable=()=>{throw new CoreError("UPSTREAM_FAILED");};
function publicAddress(address) {
  if(typeof address!=="string"||address.includes("%"))return false;
  const family=net.isIP(address);
  if(family===4) {
    const [a,b,c]=address.split(".").map(Number);
    return !(a===0||a===10||a===127||a>=224||
      a===100&&b>=64&&b<=127||a===169&&b===254||a===172&&b>=16&&b<=31||
      a===192&&(b===0||b===168||b===88&&c===99)||a===198&&(b===18||b===19||b===51&&c===100)||
      a===203&&b===0&&c===113);
  }
  if(family!==6||address.includes("."))return false;
  // Conservative global-unicast allowlist; exclude special-use, transition and documentation ranges.
  const canonical=new URL("https://["+address+"]/").hostname.slice(1,-1);
  const [a,b]=canonical.split(":").map(x=>parseInt(x||"0",16));
  return a>=0x2000&&a<=0x3fff&&!(a===0x2001&&(b<=0x1ff||b===0xdb8))&&
    a!==0x2002&&a!==0x3fff;
}
function destination(origin,value,method) {
  let u;try{u=new URL(value);}catch{invalid();}
  if(u.origin!==origin||u.protocol!=="https:"||u.username||u.password||u.hash||
     u.href.length>8192||u.port||net.isIP(u.hostname.replace(/^\[|\]$/g,"")))invalid();
  const token=u.pathname==="/login/oauth2/token"&&!u.search;
  const academic=u.pathname==="/api/v1/users/self/profile"&&!u.search||
    u.pathname==="/api/v1/courses"||/^\/api\/v1\/courses\/[1-9]\d{0,63}\/assignments$/.test(u.pathname);
  if(!(token&&["POST","DELETE"].includes(method)||academic&&method==="GET"))invalid();
  for(const key of u.searchParams.keys())if(/^(access_token|auth_token|client_secret|client_id|password|authorization|as_user_id|as_user|user_id|account_id)$/i.test(key))invalid();
  return u;
}
function waitFor(promise,signal) {
  return new Promise((resolve,reject)=>{
    const abort=()=>reject(new CoreError("UPSTREAM_TIMEOUT"));
    if(signal.aborted){abort();return;}
    signal.addEventListener("abort",abort,{once:true});
    Promise.resolve(promise).then(resolve,reject).finally(()=>signal.removeEventListener("abort",abort));
  });
}
// Injection is a trusted test seam, not an HTTP/config bypass. Production default
// resolves all addresses, pins lookup to one validated address and retains TLS verification.
function createCanvasTransport(origin,{resolve=dns.lookup,request=https.request}={}) {
  if(configuredOrigin(origin)!==origin)invalid();
  return async (url,options={})=>{
    const method=options.method||"GET",u=destination(origin,url,method);
    const signal=options.signal?AbortSignal.any([options.signal,AbortSignal.timeout(15000)]):AbortSignal.timeout(15000);
    let records;
    try{records=await waitFor(resolve(u.hostname,{all:true,verbatim:true}),signal);}
    catch(e){if(e instanceof CoreError)throw e;unavailable();}
    if(!Array.isArray(records)||!records.length||records.length>64||records.some(x=>!x||
      net.isIP(x.address)!==x.family||!publicAddress(x.address)))invalid();
    const selected={...records[0]};
    const lookup=(hostname,opts,cb)=>{
      if(hostname!==u.hostname)return cb(new Error("Unapproved host"));
      if(opts?.all)return cb(null,[selected]);
      cb(null,selected.address,selected.family);
    };
    const body=options.body===undefined?null:Buffer.from(options.body);
    if(body&&body.length>16384)invalid();
    return new Promise((resolveResponse,reject)=>{
      let req;
      const fail=()=>reject(new CoreError(signal.aborted?"UPSTREAM_TIMEOUT":"UPSTREAM_FAILED"));
      try {
        req=request({protocol:"https:",hostname:u.hostname,port:443,servername:u.hostname,
          method,path:u.pathname+u.search,headers:options.headers,agent:false,family:selected.family,
          autoSelectFamily:false,lookup,rejectUnauthorized:true,signal},res=>{
          if(res.socket?.remoteAddress!==selected.address){res.destroy();reject(new CoreError("UPSTREAM_INVALID"));return;}
          if(res.statusCode>=300&&res.statusCode<400){res.destroy();reject(new CoreError("UPSTREAM_INVALID"));return;}
          let total=0;const chunks=[];
          res.on("data",chunk=>{total+=chunk.length;if(total>2*1024*1024){res.destroy();reject(new CoreError("UPSTREAM_INVALID"));}else chunks.push(chunk);});
          res.on("aborted",fail);res.on("error",fail);
          res.on("end",()=>{
            try{
              const headers=new Headers();
              for(const [k,v] of Object.entries(res.headers||{}))if(v!==undefined)headers.set(k,Array.isArray(v)?v.join(","):v);
              resolveResponse(new Response([204,205,304].includes(res.statusCode)?null:Buffer.concat(chunks),{status:res.statusCode,headers}));
            }catch{fail();}
          });
        });
        req.on("error",fail);
        req.end(body);
      }catch{fail();}
    });
  };
}
module.exports={publicAddress,destination,createCanvasTransport};
