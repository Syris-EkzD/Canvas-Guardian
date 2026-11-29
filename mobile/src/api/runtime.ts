import {createStore,demo} from './store.ts';
import {DemoError} from './validate.ts';
import type {AuthClient,Account,Institution} from './auth-client.ts';
import type {View} from './types.ts';

type Store=ReturnType<typeof createStore>;
type RuntimeState={mode:'welcome'|'demo'|'authenticated';store:Store;account?:Account;hasSession:boolean;busy:boolean;error?:DemoError;notice?:string;institutions:Institution[];recoveryCode?:string;routeEpoch:number;configured:boolean};
const unavailable=()=>Promise.reject(new DemoError('UNAUTHENTICATED'));
const makeBlank=()=>createStore({activities:unavailable,status:unavailable});
const eligible=(a:Account|undefined)=>a?.connectionStatus==='connected'&&a.academicSyncStatus==='success';
const safe=(e:unknown)=>e instanceof DemoError?e:new DemoError('PROTOCOL');

export function createMobileRuntime(client?:AuthClient,now=Date.now,initialMode:RuntimeState['mode']='welcome'){
  let state:RuntimeState={mode:initialMode,store:initialMode==='demo'?demo:makeBlank(),hasSession:false,busy:false,institutions:[],routeEpoch:0,configured:!!client};
  let flow=0,refresh:Promise<boolean>|undefined,expectedAccount:string|undefined;
  const listeners=new Set<()=>void>();
  const set=(patch:Partial<RuntimeState>)=>{state={...state,...patch};listeners.forEach(fn=>fn());};
  const resetStore=()=>{state.store.clear();set({store:makeBlank(),routeEpoch:state.routeEpoch+1});};
  function reconcile(){
    if(state.mode!=='authenticated'||!client)return;
    const a=client.getAccount(),old=state.account,session=client.hasSession();
    if(!a||!eligible(a)||!old||!eligible(old)||old.accountId!==a.accountId||old.bindingRevision!==a.bindingRevision){
      resetStore();
      if(a&&eligible(a)&&a.canvasOrigin)set({store:createStore(client.academic,{accountId:a.accountId,origin:a.canvasOrigin,now,
        sessionValid:client.sessionValid,onLock(error){
          if(['UNAUTHENTICATED','FORBIDDEN','ACCOUNT_MISMATCH'].includes(error.code))client.clear();
          else {resetStore();set({account:undefined,error});}
        }})});
    }
    set({account:a,hasSession:session});
  }
  client?.subscribe(reconcile);
  function welcome(){
    flow++;expectedAccount=undefined;refresh=undefined;resetStore();
    set({mode:'welcome',account:undefined,hasSession:false,busy:false,error:undefined,notice:undefined,institutions:[],recoveryCode:undefined});
    client?.clear();
  }
  function demoMode(){
    welcome();demo.setScenario('normal');
    set({mode:'demo',store:demo});
  }
  async function run(work:()=>Promise<void>){
    if(state.busy)return false;
    const ticket=flow;set({busy:true,error:undefined,notice:undefined});
    try{await work();return ticket===flow;}
    catch(e){if(ticket===flow)set({error:safe(e)});return false;}
    finally{if(ticket===flow)set({busy:false});}
  }
  function requireClient(){if(!client)throw new DemoError('SERVICE_UNAVAILABLE');return client;}
  async function redeem(invite:string,username:string,password:string){
    return run(async()=>{
      const ticket=flow,r=await requireClient().redeem(invite,username,password);
      if(ticket!==flow)return;
      expectedAccount=r.accountId;set({recoveryCode:r.recoveryCode,notice:'Save this recovery code off-device before continuing.'});
    });
  }
  function acknowledgeRecovery(){set({recoveryCode:undefined,notice:'Recovery code cleared from this screen. Sign in to continue.'});}
  async function login(username:string,password:string){
    if(state.recoveryCode)return false;
    return run(async()=>{
      const c=requireClient(),ticket=flow;
      set({mode:'authenticated'});await c.login(username,password,expectedAccount);
      if(ticket!==flow)return;expectedAccount=undefined;
      reconcile();const institutions=await c.institutions();if(ticket===flow)set({institutions});
    });
  }
  async function check(){
    return run(async()=>{
      const ticket=flow,c=requireClient();await c.checkAccount();
      if(ticket!==flow)return;reconcile();const institutions=await c.institutions();if(ticket===flow)set({institutions});
    });
  }
  async function begin(i:Institution,launch:(url:string)=>Promise<void>){
    return run(async()=>{
      const c=requireClient(),ticket=flow;await c.begin(i,launch);
      if(ticket!==flow)return;
      set({notice:'Authorization started. Return to Guardian and check connection status.'});
      // Pending status is explicit even if the user has not finished browser consent.
      await c.checkAccount();
    });
  }
  async function action(kind:'resume'|'cancel'|'refresh'|'disconnect'){
    return run(async()=>{
      const c=requireClient(),ticket=flow;
      if(kind!=='cancel'){resetStore();set({account:undefined});}
      try{const b=await c.action(kind);if(ticket!==flow)return;
        if(kind==='disconnect')set({notice:'Disconnected locally. Provider revocation: '+String(b.upstreamRevocation)});
      }finally{if(ticket===flow&&c.hasSession())await c.checkAccount();}
    });
  }
  async function sync(view?:View|View[]){
    if(!refresh){
      const ticket=flow;
      const promise=run(async()=>{
        const c=requireClient();state.store.clear();set({routeEpoch:state.routeEpoch+1});
        try{await c.action('sync');}finally{if(ticket===flow&&c.hasSession())await c.checkAccount();}
        if(ticket!==flow)return;
        if(!eligible(state.account))throw new DemoError('SNAPSHOT_UNAVAILABLE');
        set({notice:'Academic synchronization completed.'});
      });
      refresh=promise;
      void promise.finally(()=>{if(refresh===promise)refresh=undefined;});
    }
    const ticket=flow,ok=await refresh;
    if(ok&&ticket===flow&&eligible(state.account)&&view){
      const store=state.store;
      await Promise.all((Array.isArray(view)?view:[view]).map(v=>store.load(v)));
      if(Array.isArray(view)&&ticket===flow)await store.loadStatus();
    }
    return ok;
  }
  async function signOut(){
    const c=client;const task=c?.logout();
    flow++;expectedAccount=undefined;refresh=undefined;resetStore();
    set({mode:'welcome',account:undefined,hasSession:false,busy:false,error:undefined,notice:undefined,institutions:[],recoveryCode:undefined});
    const ticket=flow;
    const confirmed=await task??false;
    if(ticket===flow)set({notice:confirmed?'Signed out; device session revoked.':'Signed out locally; remote revocation not confirmed.'});
    return confirmed;
  }
  return {getState:()=>state,subscribe:(fn:()=>void)=>{listeners.add(fn);return ()=>{listeners.delete(fn);};},welcome,demoMode,redeem,acknowledgeRecovery,login,check,begin,action,sync,signOut,
    tick:()=>state.store.tick(),ready:()=>state.mode==='demo'||state.mode==='authenticated'&&eligible(state.account)&&state.hasSession};
}
export type MobileRuntime=ReturnType<typeof createMobileRuntime>;
