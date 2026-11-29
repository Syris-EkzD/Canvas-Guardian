import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createStore} from '../src/api/store.ts';
import {createMobileRuntime} from '../src/api/runtime.ts';
import {DemoError} from '../src/api/validate.ts';
const A='00000000-0000-4000-8000-000000000011',origin='https://canvas.fixture.example';
const base=Date.parse('2026-11-30T00:00:00.000Z');
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const page=(q,age=0,total=2)=>({status:200,body:{accountId:A,view:q.view,timezone:'Asia/Manila',evaluatedAt:new Date(base).toISOString(),freshness:{source:'canvas',fetchedAt:new Date(base-age).toISOString(),ageSeconds:Math.floor(age/1000),maxAgeSeconds:60,state:'cached'},page:{limit:q.limit,offset:q.offset,total,nextOffset:q.offset+q.limit<total?q.offset+q.limit:null,revision:'a'.repeat(64)},items:Array.from({length:Math.min(q.limit,Math.max(0,total-q.offset))},(_,i)=>{const id=String(101+q.offset+i);return {key:'42:'+id,courseId:'42',assignmentId:id,courseName:'Synthetic',title:'Activity '+id,dueAt:null,canvasUrl:null,guardianStatus:'pending',submitted:false};})}});
const status=()=>({status:200,body:{accountId:A,timezone:'Asia/Manila',monitoring:'stopped',calendarSyncEnabled:false,scheduleConfiguredMinutes:10,runtimeHealth:'unverified'}});
function fixture(){
  const clock={at:base,expires:base+900000};
  let activities=async q=>page(q),statusCall=async()=>status();
  const academic={activities:(...args)=>activities(...args),status:(...args)=>statusCall(...args)};
  const policy={accountId:A,origin,now:()=>clock.at,sessionValid:()=>clock.at<clock.expires,onLock:()=>{}};
  return {clock,academic,policy,store:createStore(academic,policy),setActivity:fn=>{activities=fn;},setStatus:fn=>{statusCall=fn;}};
}
test('R1-A: delayed activity success cannot publish at access expiry even without tick',async()=>{
  const f=fixture(),gate=deferred();f.setActivity(async q=>{await gate.promise;return page(q);});
  const publications=[];f.store.subscribe(()=>{if(f.store.getState().views.pending.snapshot)publications.push('activity');});
  const pending=f.store.load('pending');f.clock.at=f.clock.expires;gate.resolve();await pending;
  assert.deepEqual(publications,[]);assert.equal(f.store.getState().views.pending.busy,false);
});
test('R1-A: initially empty in-flight status and activity are invalidated by expiry tick',async()=>{
  const f=fixture(),gate=deferred();f.setActivity(async q=>{await gate.promise;return page(q);});f.setStatus(async()=>{await gate.promise;return status();});
  const activity=f.store.load('pending'),s=f.store.loadStatus();
  f.clock.at=f.clock.expires;f.store.tick();
  const blank=f.store.getState();gate.resolve();await Promise.all([activity,s]);
  assert.equal(blank.views.pending.busy,false);assert.equal(blank.status.busy,false);
  assert.equal(f.store.getState().views.pending.snapshot,undefined);assert.equal(f.store.getState().status.data,undefined);
});
test('R1-A: transport delay consumes server freshness at exact boundary',async()=>{
  const f=fixture(),gate=deferred();f.setActivity(async q=>{await gate.promise;return page(q,59500);});
  const current=[];f.store.subscribe(()=>{const v=f.store.getState().views.pending;if(v.snapshot&&!v.stale)current.push(v.snapshot);});
  const pending=f.store.load('pending');f.clock.at+=500;gate.resolve();await pending;
  assert.equal(current.length,0);assert.equal(f.store.getState().views.pending.complete,undefined);
});
test('R1-A: continuation cannot extend expired prefix or promote partial',async()=>{
  const f=fixture();f.setActivity(async q=>page(q,59000));await f.store.load('pending',false,1);
  const gate=deferred();f.setActivity(async q=>{await gate.promise;return page(q,59000);});
  f.clock.at+=500;const pending=f.store.load('pending',true);f.clock.at+=500;gate.resolve();await pending;
  assert.equal(f.store.getState().views.pending.snapshot,undefined);assert.equal(f.store.getState().views.pending.complete,undefined);
});
test('R1-A: rollback while request is outstanding invalidates result',async()=>{
  const f=fixture(),gate=deferred();f.setActivity(async q=>{await gate.promise;return page(q);});
  const pending=f.store.load('pending');f.clock.at--;f.store.tick();f.clock.at=base;gate.resolve();await pending;
  assert.equal(f.store.getState().views.pending.snapshot,undefined);
});
function runtimeFixture(){
  const f=fixture();let account,session=false,checkError=false,syncError=false,gate=deferred(),calls=0,reads=0;
  const connected={accountId:A,userId:A,bindingRevision:1,canvasOrigin:origin,connectionStatus:'connected',academicSyncStatus:'success'};
  const listeners=new Set(),emit=()=>listeners.forEach(fn=>fn());
  const client={academic:{activities:async q=>{reads++;return page(q);},status:async()=>{reads++;return status();}},getAccount:()=>account,hasSession:()=>session,sessionValid:()=>session&&f.policy.sessionValid(),
    subscribe:fn=>{listeners.add(fn);return ()=>listeners.delete(fn);},clear:()=>{account=undefined;session=false;emit();},
    login:async()=>{account=connected;session=true;emit();return account;},institutions:async()=>[],
    checkAccount:async()=>{if(checkError)throw new DemoError('OFFLINE');account=connected;emit();return account;},
    action:async()=>{calls++;await gate.promise;if(syncError)throw new DemoError('OFFLINE');return {syncStatus:'success',generation:2};},
    logout:async()=>{client.clear();return true;}};
  const runtime=createMobileRuntime(client,()=>f.clock.at);
  return {runtime,clock:f.clock,reads:()=>reads,calls:()=>calls,release:()=>gate.resolve(),failCheck:()=>{checkError=true;},failSync:()=>{syncError=true;},recover:()=>{checkError=false;syncError=false;},client};
}
test('R1-B: pre-admission reads through old and current store are blocked, sync coalesces',async()=>{
  const f=runtimeFixture(),r=f.runtime;await r.login('a','synthetic');const old=r.getState().store;
  await old.load('pending');const prior=f.reads(),pending=r.sync(),second=r.sync();
  await old.load('week');await r.getState().store.load('today');await r.getState().store.loadStatus();
  const during=f.reads(),ready=r.ready();f.release();assert.equal(await pending,true);assert.equal(await second,true);
  assert.equal(during,prior);assert.equal(ready,false);assert.equal(f.calls(),1);
  assert.equal(old.getState().views.week.snapshot,undefined);assert.equal(r.ready(),true);
});
test('R1-B: failed account recheck cannot restore eligibility; explicit check recovers',async()=>{
  const f=runtimeFixture(),r=f.runtime;await r.login('a','synthetic');await r.getState().store.load('pending');
  f.failCheck();const sync=r.sync();f.release();assert.equal(await sync,false);
  assert.equal(r.ready(),false);assert.equal(r.getState().account,undefined);
  f.recover();assert.equal(await r.check(),true);assert.equal(r.ready(),true);
});
test('R1-B: ambiguous sync response requires explicit read-only recovery even if status says success',async()=>{
  const f=runtimeFixture(),r=f.runtime;await r.login('a','synthetic');f.failSync();
  const sync=r.sync();f.release();assert.equal(await sync,false);assert.equal(r.ready(),false);
  f.recover();assert.equal(await r.check(),true);assert.equal(r.ready(),true);assert.equal(f.calls(),1);
});

test('R1-A: status delivered at expiry without a tick is discarded',async()=>{
  const f=fixture(),gate=deferred();f.setStatus(async()=>{await gate.promise;return status();});
  const published=[];f.store.subscribe(()=>{if(f.store.getState().status.data)published.push(true);});
  const p=f.store.loadStatus();f.clock.at=f.clock.expires;gate.resolve();await p;
  assert.deepEqual(published,[]);assert.equal(f.store.getState().status.busy,false);
});
test('R1-A: complete snapshot stale and retention boundaries, no partial fallback',async()=>{
  const f=fixture();f.setActivity(async q=>page(q,59000));await f.store.load('pending');
  f.clock.at+=999;f.store.tick();assert.equal(f.store.getState().views.pending.stale,false);
  f.clock.at++;f.store.tick();assert.equal(f.store.getState().views.pending.stale,true);
  f.setActivity(async()=>{throw new DemoError('OFFLINE');});await f.store.load('pending');
  assert.equal(f.store.getState().views.pending.stale,true);
  f.clock.at=base+300000;f.store.tick();assert.equal(f.store.getState().views.pending.snapshot,undefined);
  const g=fixture();await g.store.load('pending',false,1);g.clock.at+=60000;g.store.tick();
  assert.equal(g.store.getState().views.pending.snapshot,undefined);
});
test('R1-B: busy notification cannot admit old academic reads',async()=>{
  const f=runtimeFixture(),r=f.runtime;await r.login('a','synthetic');const old=r.getState().store;
  const prior=f.reads();let attempted;
  const off=r.subscribe(()=>{if(r.getState().busy&&!attempted)attempted=old.load('week');});
  const p=r.sync();f.release();await p;await attempted;off();
  assert.equal(f.reads(),prior);
});
