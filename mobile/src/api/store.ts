import { views, type ActivityPage, type FixtureClient, type Status, type View } from './types.ts';
import { createFixtureClient, type Scenario } from './fixture-client.ts';
import { DemoError, validatePage, validateStatus } from './validate.ts';

export type Snapshot = { data: ActivityPage; retrievedAt: number; freshUntil?:number; retainUntil?:number };
export type ViewState = { snapshot?: Snapshot; complete?: Snapshot; busy: boolean; stale: boolean; error?: DemoError };
type StatusState = { data?: Status; retainUntil?:number; busy: boolean; error?: DemoError; stale: boolean };
type State = { scenario: Scenario; views: Record<View,ViewState>; status: StatusState; locked?: DemoError; retryUntil: number };
const blank = (): ViewState => ({busy:false,stale:false});
const initialViews = () => Object.fromEntries(views.map(v => [v,blank()])) as Record<View,ViewState>;
const lockedCodes = ['UNAUTHENTICATED','FORBIDDEN','ACCOUNT_UNVERIFIED','ACCOUNT_MISMATCH'];
const asError = (error: unknown) => error instanceof DemoError ? error : new DemoError('PROTOCOL');
const day = (iso: string) => new Date(Date.parse(iso) + 8*3600000).toISOString().slice(0,10);

export type AuthStorePolicy={accountId:string;origin:string;now:()=>number;sessionValid:()=>boolean;onLock:(error:DemoError)=>void};
const RETENTION=5*60_000;
export function createStore(initialClient?: FixtureClient, policy?:AuthStorePolicy) {
  const now=policy?.now??Date.now;
  const parsePage=(result:Awaited<ReturnType<FixtureClient['activities']>>,query:Parameters<FixtureClient['activities']>[0])=>
    validatePage(result,query,policy?.accountId,policy?[policy.origin]:undefined);
  const parseStatus=(result:Awaited<ReturnType<FixtureClient['status']>>)=>validateStatus(result,policy?.accountId);
  let state: State = {scenario:'normal',views:initialViews(),status:{busy:false,stale:false},retryUntil:0};
  let client = initialClient ?? createFixtureClient();
  let epoch = 0, statusRequest = 0, retired=false, lastClock=now();
  let statusController:AbortController|undefined;
  const inFlight:Partial<Record<View,AbortController>>={};
  const abortAll=()=>{for(const v of views){inFlight[v]?.abort();delete inFlight[v];}statusController?.abort();statusController=undefined;};
  const requests: Record<View,number> = {today:0,week:0,pending:0,saved:0};
  const listeners = new Set<() => void>();
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const set = (next: State) => { state = next; listeners.forEach(fn => fn()); };
  const put = (view: View, value: ViewState) => set({...state,views:{...state.views,[view]:value}});
  function cancel(view: View) {
    requests[view]++;
    inFlight[view]?.abort();delete inFlight[view];
    const old = state.views[view];
    // Cancel publication, not validated visible data. Only successful full loads update complete.
    if (old.busy) put(view,{...old,busy:false});
  }
  function clear() {
    epoch++;abortAll();clearTimeout(retryTimer);
    set({...state,views:initialViews(),status:{busy:false,stale:false},locked:undefined,retryUntil:0});
  }
  function retire(){retired=true;clear();}
  function observeClock(){
    const at=now();
    if(policy&&(!Number.isFinite(at)||at<lastClock)){lastClock=at;clear();return false;}
    lastClock=at;return true;
  }
  function canPublish(){
    if(retired||!observeClock())return false;
    if(policy&&!policy.sessionValid()){clear();return false;}
    return true;
  }
  const retained=(snap:Snapshot|undefined,at:number)=>snap&&(!policy||(at>=snap.retrievedAt&&at<(snap.retainUntil??snap.retrievedAt+RETENTION)))?snap:undefined;
  function lock(error: DemoError) {
    epoch++;abortAll();
    clearTimeout(retryTimer);
    set({...state,views:initialViews(),status:{busy:false,stale:false},locked:error,retryUntil:0});
    policy?.onLock(error);
  }
  function throttle(error: DemoError) {
    if (!error.retryAfter) return;
    const retryUntil = Math.max(state.retryUntil,now()+error.retryAfter*1000);
    clearTimeout(retryTimer);
    set({...state,retryUntil});
    retryTimer = setTimeout(() => set({...state,retryUntil:0}),Math.max(0,retryUntil-now()));
  }
  function setScenario(scenario: Scenario, replacement?: FixtureClient) {
    if(policy)throw new DemoError('FORBIDDEN');
    epoch++; clearTimeout(retryTimer);
    client = replacement ?? createFixtureClient(scenario);
    // Explicit demo reset is the only way out of a simulated authorization lock.
    const reset = scenario === 'normal';
    const nextViews = reset || state.locked ? initialViews() : Object.fromEntries(views.map(v => {
      const complete = state.views[v].complete;
      return [v,{snapshot:complete,complete,busy:false,stale:!!complete}];
    })) as Record<View,ViewState>;
    set({scenario,views:nextViews,status:{data:reset||state.locked?undefined:state.status.data,busy:false,stale:!reset&&!state.locked&&!!state.status.data},
      locked:reset?undefined:state.locked,retryUntil:0});
  }
  async function load(view: View, more = false, limitOverride?: number) {
    tick();
    const old = state.views[view];
    if (retired || state.locked || state.retryUntil > now() || old.busy || policy&&!policy.sessionValid()) return;
    const previous = more ? old.snapshot : undefined;
    if (more && (!previous || previous.data.page.nextOffset === null || old.stale || old.error)) return;
    const limit = limitOverride ?? (more ? previous!.data.page.limit : ['paging','conflict','conflict-twice','duplicate'].includes(state.scenario)?2:50);
    const ticket = ++requests[view], generation = epoch;
    let started=now();
    const controller=policy?new AbortController():undefined;
    if(controller)inFlight[view]=controller;
    const valid = () => generation === epoch && requests[view] === ticket;
    put(view,{...old,snapshot:previous ?? old.complete,busy:true,stale:!more&&!!old.complete,error:undefined});
    try {
      let offset = previous?.data.page.nextOffset ?? 0;
      let revision = previous?.data.page.revision;
      let prefix = previous;
      let page: ActivityPage;
      try {
        page = parsePage(await client.activities({view,limit,offset,revision},controller?.signal),{view,limit,offset,revision});
      } catch (error) {
        if (!valid()) {
          const e = asError(error);
          if (generation === epoch && lockedCodes.includes(e.code)) lock(e);
          return;
        }
        if (asError(error).code !== 'VIEW_CHANGED') throw error;
        if(!canPublish()||!valid())return;
        // Discard partial prefix, restart once at zero; a second failure is surfaced.
        prefix = undefined; offset = 0; revision = undefined;
        put(view,{snapshot:old.complete,complete:old.complete,busy:true,stale:!!old.complete});
        started=now();
        page = parsePage(await client.activities({view,limit,offset},controller?.signal),{view,limit,offset});
      }
      if (!valid()||!canPublish()||!valid()) return;
      const at=now();
      const serverAge=Date.parse(page.evaluatedAt)-Date.parse(page.freshness.fetchedAt);
      // Charge full request duration against server age, and never extend a prefix.
      const freshUntil=Math.min(started+60000-serverAge,prefix?.freshUntil??Infinity);
      const retainUntil=Math.min(started+RETENTION,prefix?.retainUntil??Infinity);
      if(policy&&(at<started||at>=freshUntil||at>=retainUntil)){
        put(view,{busy:false,stale:false,error:new DemoError('SNAPSHOT_UNAVAILABLE')});return;
      }
      if (prefix) {
        const p = prefix.data;
        if (p.accountId !== page.accountId || p.view !== page.view || p.page.revision !== page.page.revision ||
          p.page.total !== page.page.total || p.items.length !== offset ||
          day(p.evaluatedAt) !== day(page.evaluatedAt) ||
          page.items.some(a => p.items.some(b => b.key === a.key))) throw new DemoError('PROTOCOL');
        page = {...page,items:[...p.items,...page.items],freshness:Date.parse(p.freshness.fetchedAt)<=Date.parse(page.freshness.fetchedAt)?p.freshness:page.freshness};
      }
      if (page.page.nextOffset === null && page.items.length !== page.page.total) throw new DemoError('PROTOCOL');
      const snapshot:Snapshot = {data:page,retrievedAt:at,...(policy?{freshUntil,retainUntil}:{})};
      put(view,{snapshot,complete:page.page.nextOffset===null?snapshot:old.complete,busy:false,stale:false});
    } catch (error) {
      const e = asError(error);
      if (generation === epoch && lockedCodes.includes(e.code)) { lock(e); return; }
      if (!valid()||!canPublish()||!valid()) return;
      if(policy&&e.code!=='OFFLINE'){
        if(['SNAPSHOT_UNAVAILABLE','ACCOUNT_UNVERIFIED','UPSTREAM_FAILED','UPSTREAM_INVALID','UPSTREAM_TIMEOUT','SERVICE_UNAVAILABLE','PROTOCOL'].includes(e.code)){
          clear();put(view,{busy:false,stale:false,error:e});return;
        }
        throttle(e);put(view,{busy:false,stale:false,error:e});return;
      }
      throttle(e);
      const complete=retained(old.complete,now());
      put(view,{snapshot:complete,complete,busy:false,stale:!!complete,error:e});
    }finally{if(controller&&inFlight[view]===controller)delete inFlight[view];}
  }
  async function loadStatus() {
    tick();
    if (retired || state.locked || state.retryUntil > now() || state.status.busy || policy&&!policy.sessionValid()) return;
    const old = state.status, ticket = ++statusRequest, generation = epoch, started=now();
    const controller=policy?new AbortController():undefined;statusController=controller;
    const valid = () => generation === epoch && ticket === statusRequest;
    set({...state,status:{...old,busy:true,stale:!!old.data,error:undefined}});
    try {
      const data = parseStatus(await client.status(controller?.signal));
      if(valid()&&canPublish()&&valid()){
        if(policy&&(now()<started||now()>=started+RETENTION)){set({...state,status:{busy:false,stale:false,error:new DemoError('SNAPSHOT_UNAVAILABLE')}});return;}
        set({...state,status:{data,busy:false,stale:false,...(policy?{retainUntil:started+RETENTION}:{})}});
      }
    } catch (error) {
      if (!valid()) return;
      const e = asError(error);
      if (lockedCodes.includes(e.code)) { lock(e); return; }
      if(!canPublish()||!valid())return;
      if(policy&&e.code!=='OFFLINE'){
        if(['SNAPSHOT_UNAVAILABLE','UPSTREAM_FAILED','UPSTREAM_INVALID','SERVICE_UNAVAILABLE','PROTOCOL'].includes(e.code))clear();
        throttle(e);set({...state,status:{busy:false,stale:false,error:e}});return;
      }
      throttle(e);
      const data=policy&&now()>=(old.retainUntil??0)?undefined:old.data;
      set({...state,status:{data,busy:false,stale:!!data,error:e,retainUntil:data?old.retainUntil:undefined}});
    }finally{if(statusController===controller)statusController=undefined;}
  }
  function tick(){
    if(!policy||retired||!observeClock())return;
    if(!policy.sessionValid()){
      if(views.some(v=>state.views[v].snapshot||state.views[v].complete||state.views[v].busy)||state.status.data||state.status.busy)clear();
      return;
    }
    const at=now();let changed=false;const next={...state.views};
    for(const view of views){
      const old=next[view],snap=old.snapshot,complete=retained(old.complete,at);
      let visible=retained(snap,at),stale=old.stale;
      if(visible&&at>=(visible.freshUntil??0)){visible=complete;stale=!!visible;}
      if(!visible)stale=false;
      if(visible!==snap||complete!==old.complete||stale!==old.stale){
        next[view]={...old,snapshot:visible,complete,stale};changed=true;
      }
    }
    const statusExpired=!!state.status.data&&at>=(state.status.retainUntil??0);
    if(changed||statusExpired)set({...state,views:next,status:statusExpired?{busy:state.status.busy,stale:false}:state.status});
  }
  return {clear,retire,tick,getState:()=>state,subscribe:(fn:()=>void)=>{listeners.add(fn);return ()=>{listeners.delete(fn);};},load,loadStatus,cancel,setScenario};
}
export const demo = createStore();
