import { views, type ActivityPage, type FixtureClient, type Status, type View } from './types.ts';
import { createFixtureClient, type Scenario } from './fixture-client.ts';
import { DemoError, validatePage, validateStatus } from './validate.ts';

export type Snapshot = { data: ActivityPage; retrievedAt: number };
export type ViewState = { snapshot?: Snapshot; complete?: Snapshot; busy: boolean; stale: boolean; error?: DemoError };
type StatusState = { data?: Status; busy: boolean; error?: DemoError; stale: boolean };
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
  let epoch = 0, statusRequest = 0;
  const inFlight:Partial<Record<View,AbortController>>={};
  const abortAll=()=>{for(const v of views){inFlight[v]?.abort();delete inFlight[v];}};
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
  function lock(error: DemoError) {
    epoch++;abortAll();
    clearTimeout(retryTimer);
    set({...state,views:initialViews(),status:{busy:false,stale:false},locked:error,retryUntil:0});
    policy?.onLock(error);
  }
  function throttle(error: DemoError) {
    if (!error.retryAfter) return;
    const retryUntil = Math.max(state.retryUntil,Date.now()+error.retryAfter*1000);
    clearTimeout(retryTimer);
    set({...state,retryUntil});
    retryTimer = setTimeout(() => set({...state,retryUntil:0}),Math.max(0,retryUntil-Date.now()));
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
    if (state.locked || state.retryUntil > Date.now() || old.busy) return;
    const previous = more ? old.snapshot : undefined;
    if (more && (!previous || previous.data.page.nextOffset === null || old.stale || old.error)) return;
    const limit = limitOverride ?? (more ? previous!.data.page.limit : ['paging','conflict','conflict-twice','duplicate'].includes(state.scenario)?2:50);
    const ticket = ++requests[view], generation = epoch;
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
        // Discard partial prefix, restart once at zero; a second failure is surfaced.
        prefix = undefined; offset = 0; revision = undefined;
        put(view,{snapshot:old.complete,complete:old.complete,busy:true,stale:!!old.complete});
        page = parsePage(await client.activities({view,limit,offset},controller?.signal),{view,limit,offset});
      }
      if (!valid()) return;
      if (prefix) {
        const p = prefix.data;
        if (p.accountId !== page.accountId || p.view !== page.view || p.page.revision !== page.page.revision ||
          p.page.total !== page.page.total || p.items.length !== offset ||
          day(p.evaluatedAt) !== day(page.evaluatedAt) ||
          page.items.some(a => p.items.some(b => b.key === a.key))) throw new DemoError('PROTOCOL');
        page = {...page,items:[...p.items,...page.items],freshness:Date.parse(p.freshness.fetchedAt)<=Date.parse(page.freshness.fetchedAt)?p.freshness:page.freshness};
      }
      if (page.page.nextOffset === null && page.items.length !== page.page.total) throw new DemoError('PROTOCOL');
      const snapshot = {data:page,retrievedAt:now()};
      put(view,{snapshot,complete:page.page.nextOffset===null?snapshot:old.complete,busy:false,stale:false});
    } catch (error) {
      const e = asError(error);
      if (generation === epoch && lockedCodes.includes(e.code)) { lock(e); return; }
      if (!valid()) return;
      if(policy&&e.code!=='OFFLINE'){
        if(['SNAPSHOT_UNAVAILABLE','ACCOUNT_UNVERIFIED','UPSTREAM_FAILED','UPSTREAM_INVALID','UPSTREAM_TIMEOUT','SERVICE_UNAVAILABLE','PROTOCOL'].includes(e.code)){
          clear();put(view,{busy:false,stale:false,error:e});return;
        }
        throttle(e);put(view,{busy:false,stale:false,error:e});return;
      }
      throttle(e);
      const complete=policy&&(!policy.sessionValid()||!old.complete||now()-old.complete.retrievedAt>=RETENTION)?undefined:old.complete;
      put(view,{snapshot:complete,complete,busy:false,stale:!!complete,error:e});
    }finally{if(controller&&inFlight[view]===controller)delete inFlight[view];}
  }
  async function loadStatus() {
    if (state.locked || state.retryUntil > Date.now() || state.status.busy) return;
    const old = state.status, ticket = ++statusRequest, generation = epoch;
    const valid = () => generation === epoch && ticket === statusRequest;
    set({...state,status:{...old,busy:true,stale:!!old.data,error:undefined}});
    try {
      const data = parseStatus(await client.status());
      if (valid()) set({...state,status:{data,busy:false,stale:false}});
    } catch (error) {
      if (!valid()) return;
      const e = asError(error);
      if (lockedCodes.includes(e.code)) { lock(e); return; }
      if(policy&&e.code!=='OFFLINE'){
        if(['SNAPSHOT_UNAVAILABLE','UPSTREAM_FAILED','UPSTREAM_INVALID','SERVICE_UNAVAILABLE','PROTOCOL'].includes(e.code))clear();
        throttle(e);set({...state,status:{busy:false,stale:false,error:e}});return;
      }
      throttle(e);
      const data=policy&&!policy.sessionValid()?undefined:old.data;
      set({...state,status:{data,busy:false,stale:!!data,error:e}});
    }
  }
  function tick(){
    if(!policy)return;
    if(!policy.sessionValid()){
      if(views.some(v=>state.views[v].snapshot||state.views[v].complete)||state.status.data)clear();
      return;
    }
    let changed=false;const next={...state.views};
    for(const view of views){const old=next[view],snap=old.snapshot,complete=old.complete;
      const elapsed=(s:Snapshot)=>now()-s.retrievedAt;
      const expired=(s:Snapshot)=>elapsed(s)>=RETENTION||elapsed(s)<0;
      if((snap&&expired(snap))||(complete&&expired(complete))){next[view]={...old,snapshot:snap&&!expired(snap)?snap:undefined,complete:complete&&!expired(complete)?complete:undefined,stale:!!snap&&!expired(snap)};changed=true;}
      else if(snap&&!old.stale&&Date.parse(snap.data.evaluatedAt)-Date.parse(snap.data.freshness.fetchedAt)+elapsed(snap)>=60000){next[view]={...old,snapshot:complete,stale:!!complete};changed=true;}
    }
    if(changed)set({...state,views:next});
  }
  return {clear,tick,getState:()=>state,subscribe:(fn:()=>void)=>{listeners.add(fn);return ()=>{listeners.delete(fn);};},load,loadStatus,cancel,setScenario};
}
export const demo = createStore();
