import test from 'node:test';
import assert from 'node:assert/strict';
import {createFixtureClient} from '../src/api/fixture-client.ts';
import {createStore} from '../src/api/store.ts';

// Hold exactly one continuation request; no timing race or network dependency.
function deferredPage() {
  const fixture=createFixtureClient('paging',0);
  let release;
  const client={...fixture,activities(query){
    if(query.offset>0&&!release)return new Promise(resolve=>{
      release=(response=fixture.activities(query))=>resolve(response);
    });
    return fixture.activities(query);
  }};
  return {store:createStore(client),release:(response)=>release(response)};
}

test('MOBILE1-R1: blur during Load more keeps the visible prefix and resumes paging',async()=>{
  const {store,release}=deferredPage();
  await store.load('pending',false,2);
  const prefix=store.getState().views.pending.snapshot;
  const selected=prefix.data.items[0].key;
  assert.equal(prefix.data.page.nextOffset,2);
  assert.equal(store.getState().views.pending.complete,undefined);
  const inFlight=store.load('pending',true);
  assert.equal(store.getState().views.pending.busy,true);
  store.cancel('pending');
  const canceled=store.getState().views.pending;
  assert.equal(canceled.snapshot,prefix,'Activity Summary needs the visible prefix after Planner blur');
  assert.ok(canceled.snapshot.data.items.find(a=>a.key===selected));
  assert.equal(canceled.complete,undefined);
  assert.equal(canceled.busy,false);
  assert.equal(canceled.stale,false);
  // Returning to Planner can resume before the canceled request settles.
  await store.load('pending',true);
  const resumed=store.getState().views.pending.snapshot;
  assert.equal(resumed.data.page.nextOffset,4);
  release();await inFlight;
  assert.equal(store.getState().views.pending.snapshot,resumed,'late page cannot overwrite resumed prefix');
  assert.equal(store.getState().views.pending.complete,undefined);
  await store.load('pending',true);
  const complete=store.getState().views.pending;
  assert.equal(complete.snapshot,complete.complete);
  assert.deepEqual(complete.complete.data.items.map(a=>a.assignmentId),['103','102','101','105','106','104']);
});

test('canceled partial page never becomes offline fallback on scenario change',async()=>{
  const {store,release}=deferredPage();
  await store.load('pending',false,2);
  const inFlight=store.load('pending',true);
  store.cancel('pending');
  store.setScenario('offline',createFixtureClient('offline',0));
  release();await inFlight;
  await store.load('pending');
  const state=store.getState().views.pending;
  assert.equal(state.snapshot,undefined);
  assert.equal(state.complete,undefined);
  assert.equal(state.error.code,'OFFLINE');
});

test('same-epoch account mismatch on canceled page still clears all data',async()=>{
  const {store,release}=deferredPage();
  await store.load('today');await store.loadStatus();
  await store.load('pending',false,2);
  const prefix=store.getState().views.pending.snapshot;
  const inFlight=store.load('pending',true);
  store.cancel('pending');
  release(createFixtureClient('account-mismatch',0).activities({
    view:'pending',limit:2,offset:2,revision:prefix.data.page.revision
  }));
  await inFlight;
  const state=store.getState();
  assert.equal(state.locked.code,'ACCOUNT_MISMATCH');
  for(const view of Object.values(state.views)){
    assert.equal(view.snapshot,undefined);assert.equal(view.complete,undefined);
  }
  assert.equal(state.status.data,undefined);
});

test('canceled refresh retains only the previous complete stale snapshot',async()=>{
  const fixture=createFixtureClient('normal',0);
  let release;
  let hold=false;
  const store=createStore({...fixture,activities(query){
    if(hold)return new Promise(resolve=>{release=()=>resolve(fixture.activities(query));});
    return fixture.activities(query);
  }});
  await store.load('pending');
  const complete=store.getState().views.pending.complete;
  hold=true;
  const refresh=store.load('pending');
  store.cancel('pending');
  const state=store.getState().views.pending;
  assert.equal(state.snapshot,complete);
  assert.equal(state.complete,complete);
  assert.equal(state.stale,true);
  assert.equal(state.busy,false);
  release();await refresh;
  assert.equal(store.getState().views.pending.snapshot,complete);
});
