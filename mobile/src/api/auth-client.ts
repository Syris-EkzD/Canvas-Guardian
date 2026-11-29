import type { FixtureClient, Query, Result } from './types.ts';
import { DemoError, responseBody } from './validate.ts';

const protocol = (): never => { throw new DemoError('PROTOCOL'); };
const str = (x: unknown): x is string => typeof x === 'string';
const uuid = (x: unknown): x is string => str(x) && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(x);
const token = (x: unknown): x is string => str(x) && /^[A-Za-z0-9_-]{43}$/.test(x);
const iso = (x: unknown): x is string => str(x) && Number.isFinite(Date.parse(x)) && new Date(x).toISOString()===x;
const object = (x: unknown): x is Record<string, unknown> => typeof x==='object'&&x!==null&&!Array.isArray(x);
const exact = (x: Record<string,unknown>,keys:string[]) => Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const choice = <T extends string>(x: unknown, values: readonly T[]): x is T => typeof x==='string'&&values.some(v=>v===x);
const connectionStates=['unconnected','staging','connected','auth_expired','refreshing','uncertain','reauthorization','disconnected'] as const;
const attemptStates=['none','pending','exchanging','staged','completed','denied','failed','cancelled','expired'] as const;
const syncStates=['required','success','failed','unavailable'] as const;
export type Account = {
  userId:string; accountId:string; role:'owner'|'member'; timezone:'Asia/Manila';
  lifecycleStatus:'active'; storageStatus:'ready'; storageHealth:'unverified';
  connectionStatus:typeof connectionStates[number]; academicSyncStatus:typeof syncStates[number];
  oauthAttempt:{state:typeof attemptStates[number];expiresAt:string|null}; bindingRevision:number; canvasOrigin:string|null;
};
export type Institution={id:string;label:string;origin:string};
type Session = {sessionId:string;deviceId:string;accessToken:string;refreshToken:string;accessExpiresAt:string;refreshExpiresAt:string;refreshAbsoluteExpiresAt:string};
// Injectable synchronous boundary; initial implementation is deliberately memory-only.
export type SessionStorage={get:()=>Session|undefined;set:(value:Session)=>void;clear:()=>void};
export function memorySessionStorage(): SessionStorage {
  let session:Session|undefined;
  return {get:()=>session,set:value=>{session=value;},clear:()=>{session=undefined;}};
}
type RequestOptions={method:'GET'|'POST';headers:Record<string,string>;body?:string;signal:AbortSignal;redirect:'error';credentials:'omit'};
export type Transport=(url:string,options:RequestOptions)=>Promise<{
  status:number;url:string;redirected:boolean;headers:{get:(key:string)=>string|null};text:()=>Promise<string>;
}>;
function httpsOrigin(value:string):string {
  let u:URL;
  try{u=new URL(value);}catch{return protocol();}
  if(u.protocol!=='https:'||u.username||u.password||u.origin!==value||u.port||!u.hostname.includes('.'))return protocol();
  return u.origin;
}
function sessionDto(b:Record<string,unknown>,now:number):Session {
  if(!exact(b,['sessionId','deviceId','accessToken','refreshToken','accessExpiresAt','refreshExpiresAt','refreshAbsoluteExpiresAt'])||
    !uuid(b.sessionId)||!uuid(b.deviceId)||!token(b.accessToken)||!token(b.refreshToken)||
    !iso(b.accessExpiresAt)||!iso(b.refreshExpiresAt)||!iso(b.refreshAbsoluteExpiresAt)||
    Date.parse(b.accessExpiresAt)<=now||Date.parse(b.refreshExpiresAt)<=now||
    Date.parse(b.accessExpiresAt)>Date.parse(b.refreshAbsoluteExpiresAt)||Date.parse(b.refreshExpiresAt)>Date.parse(b.refreshAbsoluteExpiresAt))return protocol();
  return b as Session;
}
function accountDto(b:Record<string,unknown>):Account {
  if(!exact(b,['userId','accountId','role','timezone','lifecycleStatus','connectionStatus','academicSyncStatus','storageStatus','storageHealth','oauthAttempt','bindingRevision','canvasOrigin'])||
    !uuid(b.userId)||!uuid(b.accountId)||!choice(b.role,['owner','member'])||b.timezone!=='Asia/Manila'||b.lifecycleStatus!=='active'||
    b.storageStatus!=='ready'||b.storageHealth!=='unverified'||!choice(b.connectionStatus,connectionStates)||!choice(b.academicSyncStatus,syncStates)||
    typeof b.bindingRevision!=='number'||!Number.isSafeInteger(b.bindingRevision)||b.bindingRevision<0||
    !(b.canvasOrigin===null||str(b.canvasOrigin)&&httpsOrigin(b.canvasOrigin)===b.canvasOrigin)||
    !object(b.oauthAttempt)||!exact(b.oauthAttempt,['state','expiresAt'])||!choice(b.oauthAttempt.state,attemptStates)||
    !(b.oauthAttempt.expiresAt===null||iso(b.oauthAttempt.expiresAt)))return protocol();
  if(b.connectionStatus==='connected'&&(!b.canvasOrigin||b.bindingRevision<1))return protocol();
  return b as Account;
}
function institutionDto(b:Record<string,unknown>):Institution[] {
  if(!exact(b,['institutions'])||!Array.isArray(b.institutions)||b.institutions.length>100)return protocol();
  const result:Institution[]=[];
  for(const i of b.institutions){
    if(!object(i)||!exact(i,['id','label','origin'])||!str(i.id)||!/^[a-zA-Z0-9_-]{1,64}$/.test(i.id)||
      !str(i.label)||!i.label.trim()||i.label.length>256||!str(i.origin)||httpsOrigin(i.origin)!==i.origin||result.some(x=>x.id===i.id||x.origin===i.origin))return protocol();
    result.push({id:i.id,label:i.label,origin:i.origin});
  }
  return result;
}
function createClient(origin:string,transport:Transport,now:()=>number,storage:SessionStorage) {
  let epoch=0, account:Account|undefined, rotation:Promise<void>|undefined;
  const controllers=new Set<AbortController>(),listeners=new Set<()=>void>();
  const emit=()=>listeners.forEach(fn=>fn());
  function clear(){
    epoch++;account=undefined;storage.clear();rotation=undefined;
    for(const c of controllers)c.abort();controllers.clear();emit();
  }
  async function request(path:string,method:'GET'|'POST',body?:Record<string,string>,access?:string,signal?:AbortSignal):Promise<Result>{
    const url=origin+path,controller=new AbortController();controllers.add(controller);
    const abort=()=>controller.abort();
    if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});
    const timeout=setTimeout(abort,method==='POST'&&path==='/v1/canvas/sync'?65000:20000);
    let rejectAbort:()=>void=()=>{};
    const interrupted=new Promise<never>((_,reject)=>{rejectAbort=()=>reject(new DemoError('OFFLINE'));});
    controller.signal.addEventListener('abort',rejectAbort,{once:true});
    try{
      if(controller.signal.aborted)throw new DemoError('OFFLINE');
      const res=await Promise.race([interrupted,transport(url,{method,headers:{Accept:'application/json',...(access?{Authorization:'Bearer '+access}:{}),...(body?{'Content-Type':'application/json'}:{})},
        ...(body?{body:JSON.stringify(body)}:{}),signal:controller.signal,redirect:'error',credentials:'omit'})]);
      if(res.redirected||res.url!==url||res.status>=300&&res.status<400) return protocol();
      if(res.status===401||res.status===403)return {status:res.status,body:undefined};
      const len=res.headers.get('content-length');
      if(len!==null&&(!/^\d+$/.test(len)||Number(len)>1048576))return protocol();
      if(!res.headers.get('content-type')?.toLowerCase().startsWith('application/json'))return protocol();
      const raw=await Promise.race([interrupted,res.text()]);if(raw.length>1048576)return protocol();
      let parsed:unknown;try{parsed=JSON.parse(raw);}catch{return protocol();}
      const retry=res.headers.get('retry-after');
      return {status:res.status,body:parsed,...(retry&&/^\d+$/.test(retry)?{retryAfter:Number(retry)}:{})};
    }catch(error){throw error instanceof DemoError?error:new DemoError('OFFLINE');}
    finally{clearTimeout(timeout);signal?.removeEventListener('abort',abort);controller.signal.removeEventListener('abort',rejectAbort);controllers.delete(controller);}
  }
  function fence(ticket:number){if(ticket!==epoch)throw new DemoError('UNAUTHENTICATED');}
  async function renew(){
    if(rotation)return rotation;
    const current=storage.get(),ticket=epoch;
    if(!current||Date.parse(current.refreshExpiresAt)<=now()){clear();throw new DemoError('UNAUTHENTICATED');}
    const task=(async()=>{
      try{
        const next=sessionDto(responseBody(await request('/v1/auth/refresh','POST',{refreshToken:current.refreshToken})),now());
        fence(ticket);
        if(next.sessionId!==current.sessionId||next.deviceId!==current.deviceId||next.refreshToken===current.refreshToken||
          next.accessToken===current.accessToken||next.refreshAbsoluteExpiresAt!==current.refreshAbsoluteExpiresAt)return protocol();
        storage.set(next);
      }catch(error){if(ticket===epoch)clear();throw error;}
    })();
    rotation=task;
    try{await task;}finally{if(rotation===task)rotation=undefined;}
  }
  async function authenticated(path:string,method:'GET'|'POST',body?:Record<string,string>,signal?:AbortSignal):Promise<Result>{
    const ticket=epoch;
    if(rotation)await rotation;
    fence(ticket);
    let current=storage.get();
    if(!current)throw new DemoError('UNAUTHENTICATED');
    if(Date.parse(current.accessExpiresAt)<=now()){await renew();fence(ticket);current=storage.get()!;}
    if(signal?.aborted)throw new DemoError('OFFLINE');
    let used=current;
    let result=await request(path,method,body,current.accessToken,signal);fence(ticket);
    if(signal?.aborted)throw new DemoError('OFFLINE');
    if(result.status===401&&method==='GET'){
      // If a concurrent read already rotated the token, use the current one.
      if(storage.get()?.accessToken===current.accessToken)await renew();
      else if(rotation)await rotation;
      fence(ticket);
      const next=storage.get();if(!next)throw new DemoError('UNAUTHENTICATED');
      used=next;result=await request(path,method,body,next.accessToken,signal);fence(ticket);
    }
    if(result.status===401||result.status===403){clear();}
    else if(result.status>=200&&result.status<300&&method==='GET'&&(Date.parse(used.accessExpiresAt)<=now()||Date.parse(used.refreshExpiresAt)<=now()))throw new DemoError('ACCESS_EXPIRED');
    return result;
  }
  async function checkAccount(){
    const ticket=epoch;
    try{
      const next=accountDto(responseBody(await authenticated('/v1/account','GET')));
      fence(ticket);
      if(account&&(next.accountId!==account.accountId||next.userId!==account.userId)){clear();throw new DemoError('ACCOUNT_MISMATCH');}
      account=next;emit();return next;
    }catch(error){
      if(ticket===epoch&&error instanceof DemoError&&error.code!=='OFFLINE'&&error.code!=='RATE_LIMITED'&&error.code!=='ACCESS_EXPIRED')clear();
      throw error;
    }
  }
  async function login(username:string,password:string,expectedAccountId?:string){
    clear();const ticket=epoch;
    try{
      const session=sessionDto(responseBody(await request('/v1/auth/login','POST',{username,password})),now());
      fence(ticket);storage.set(session);
      const next=await checkAccount();fence(ticket);
      if(expectedAccountId&&next.accountId!==expectedAccountId){clear();throw new DemoError('ACCOUNT_MISMATCH');}
      return next;
    }catch(error){if(ticket===epoch)clear();throw error;}
  }
  async function redeem(invite:string,username:string,password:string){
    const ticket=epoch;
    const b=responseBody(await request('/v1/auth/redeem','POST',{invite,username,password}),201);fence(ticket);
    if(!exact(b,['userId','accountId','recoveryCode'])||!uuid(b.userId)||!uuid(b.accountId)||!token(b.recoveryCode))return protocol();
    return {accountId:b.accountId,recoveryCode:b.recoveryCode};
  }
  async function logout(){
    const current=storage.get();
    clear(); // Local sign-out is immediate, regardless of remote availability.
    if(!current||Date.parse(current.accessExpiresAt)<=now())return false;
    try{const b=responseBody(await request('/v1/auth/logout','POST',undefined,current.accessToken));return exact(b,['revoked'])&&b.revoked===true;}
    catch{return false;}
  }
  const academic:FixtureClient={
    activities:(q:Query,signal?:AbortSignal)=>authenticated('/v1/activities?'+new URLSearchParams({view:q.view,limit:String(q.limit),offset:String(q.offset),...(q.revision?{revision:q.revision}:{})}).toString(),'GET',undefined,signal),
    status:(signal?:AbortSignal)=>authenticated('/v1/status','GET',undefined,signal),
  };
  async function institutions(){return institutionDto(responseBody(await authenticated('/v1/canvas/institutions','GET')));}
  async function begin(institution:Institution,launch:(url:string)=>Promise<void>){
    const ticket=epoch,approved=(await institutions()).find(i=>i.id===institution.id&&i.origin===institution.origin);
    if(!approved)return protocol();
    const b=responseBody(await authenticated('/v1/canvas/oauth/start','POST',{institutionId:approved.id}));fence(ticket);
    if(!exact(b,['authorizationUrl','expiresAt'])||!str(b.authorizationUrl)||!iso(b.expiresAt)||Date.parse(b.expiresAt)<=now())return protocol();
    const u=new URL(b.authorizationUrl),keys=[...u.searchParams.keys()];
    if(u.origin!==approved.origin||u.protocol!=='https:'||u.pathname!=='/login/oauth2/auth'||u.username||u.password||u.hash||
      keys.length!==5||new Set(keys).size!==5||!['client_id','response_type','redirect_uri','state','scope'].every(k=>u.searchParams.has(k))||
      u.searchParams.get('response_type')!=='code'||!token(u.searchParams.get('state'))||!/^\d+$/.test(u.searchParams.get('client_id')??''))return protocol();
    const callback=new URL(u.searchParams.get('redirect_uri')??'');
    // Synthetic tests use a fixed HTTPS callback; production must use same Guardian origin.
    if(callback.protocol!=='https:'||callback.username||callback.password||callback.pathname!=='/v1/canvas/oauth/callback'||callback.search||callback.hash||
      (origin.startsWith('https:')&&callback.origin!==origin))return protocol();
    fence(ticket);await launch(u.href);fence(ticket);
  }
  async function action(kind:'resume'|'cancel'|'refresh'|'disconnect'|'sync'){
    const route=kind==='resume'||kind==='cancel'?'/v1/canvas/oauth/'+kind:'/v1/canvas/'+kind;
    const b=responseBody(await authenticated(route,'POST'));
    if(kind==='sync'&&(!exact(b,['generation','syncStatus'])||!Number.isSafeInteger(b.generation)||Number(b.generation)<1||b.syncStatus!=='success'))return protocol();
    if(kind==='cancel'&&(!exact(b,['cancelled'])||b.cancelled!==true))return protocol();
    if(kind==='resume'&&(!exact(b,['connectionStatus','syncRequired'])||b.connectionStatus!=='connected'||b.syncRequired!==true))return protocol();
    if(kind==='refresh'&&(!exact(b,['connectionStatus'])||b.connectionStatus!=='connected'))return protocol();
    if(kind==='disconnect'&&(!exact(b,['connectionStatus','upstreamRevocation'])||b.connectionStatus!=='disconnected'||
      !choice(b.upstreamRevocation,['accepted','failed','uncertain','unavailable','not_attempted'])))return protocol();
    return b;
  }
  return {origin,academic,login,redeem,logout,clear,checkAccount,institutions,begin,action,renew,
    getAccount:()=>account,hasSession:()=>!!storage.get(),sessionValid:()=>{const s=storage.get();return !!s&&Date.parse(s.accessExpiresAt)>now()&&Date.parse(s.refreshExpiresAt)>now();},
    subscribe:(fn:()=>void)=>{listeners.add(fn);return ()=>{listeners.delete(fn);};}};
}
export type AuthClient=ReturnType<typeof createClient>;
export function createAuthenticatedClient(origin:string,transport:Transport,now=Date.now,storage=memorySessionStorage()){
  return createClient(httpsOrigin(origin),transport,now,storage);
}
// Only test harnesses import this factory; the application never accepts a loopback origin.
export function createLoopbackTestClient(origin:string,transport:Transport,now=Date.now,storage=memorySessionStorage()){
  if(!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin)||new URL(origin).origin!==origin)return protocol();
  return createClient(origin,transport,now,storage);
}
