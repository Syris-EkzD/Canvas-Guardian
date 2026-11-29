import React from 'react';
import {render,screen,fireEvent,act,waitFor} from '@testing-library/react-native';
import {Linking} from 'react-native';
import {router,useLocalSearchParams} from 'expo-router';
import Welcome from '../app/welcome';
import Home from '../app/(tabs)/index';
import Planner from '../app/(tabs)/planner';
import Summary from '../app/activity/[key]';
import Settings from '../app/settings';
import {RuntimeProvider} from '../src/runtime-ui';
import {createAuthenticatedClient,memorySessionStorage} from '../src/api/auth-client.ts';
import {createMobileRuntime} from '../src/api/runtime.ts';

jest.mock('expo-router',()=>({
  router:{push:jest.fn(),navigate:jest.fn(),setParams:jest.fn()},
  useLocalSearchParams:jest.fn(),
  useFocusEffect:effect=>jest.requireActual('react').useEffect(effect,[effect]),
}));
const A='00000000-0000-4000-8000-000000000011',B='00000000-0000-4000-8000-000000000012';
const guardian='https://guardian.fixture.example',canvas='https://canvas.fixture.example';
const start=Date.parse('2026-11-30T00:00:00.000Z');
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
function fixture(){
  const clock={at:start},storage=memorySessionStorage(),calls=[];
  let accountId=A,connection='unconnected',attempt='none',sync='unavailable',generation=0,empty=false,offline=false,failSync=false,loseCheck=false,gate,serial=0;
  const iso=ms=>new Date(ms).toISOString();
  const account=()=>({userId:accountId,accountId,role:'member',timezone:'Asia/Manila',lifecycleStatus:'active',storageStatus:'ready',storageHealth:'unverified',
    connectionStatus:connection,academicSyncStatus:sync,oauthAttempt:{state:attempt,expiresAt:attempt==='none'?null:iso(clock.at+600000)},bindingRevision:connection==='unconnected'?0:1,canvasOrigin:connection==='unconnected'?null:canvas});
  const token=()=>({sessionId:accountId,deviceId:accountId,accessToken:String(++serial).padStart(43,'a'),refreshToken:String(serial).padStart(43,'r'),accessExpiresAt:iso(clock.at+900000),refreshExpiresAt:iso(clock.at+86400000),refreshAbsoluteExpiresAt:iso(start+30*86400000)});
  const response=(url,body,status=200)=>({url,status,redirected:false,headers:{get:k=>k==='content-type'?'application/json':null},text:async()=>JSON.stringify(body)});
  const transport=async(url,opts)=>{
    const u=new URL(url),p=u.pathname;calls.push({path:p,method:opts.method});
    if(u.origin!==guardian||opts.redirect!=='error'||opts.credentials!=='omit')throw Error('unsafe fixture transport');
    const body=opts.body?JSON.parse(opts.body):{};
    if(p==='/v1/auth/redeem')return response(url,{userId:A,accountId:A,recoveryCode:'k'.repeat(43)},201);
    if(p==='/v1/auth/login'){
      accountId=body.username==='b'?B:A;
      if(accountId===B){connection='connected';attempt='completed';sync='success';generation=2;}
      return response(url,token());
    }
    if(p==='/v1/auth/logout')return response(url,{revoked:true});
    if(p==='/v1/auth/refresh'){const next=token();return response(url,next);}
    if(p==='/v1/account'){if(loseCheck)throw Error('lost status');return response(url,account());}
    if(p==='/v1/canvas/institutions')return response(url,{institutions:[{id:'fixture',label:'Synthetic institution',origin:canvas}]});
    if(p==='/v1/canvas/oauth/start'){
      attempt='pending';const params=new URLSearchParams({client_id:'123',response_type:'code',redirect_uri:guardian+'/v1/canvas/oauth/callback',state:'s'.repeat(43),scope:'read'});
      return response(url,{authorizationUrl:canvas+'/login/oauth2/auth?'+params.toString(),expiresAt:iso(clock.at+600000)});
    }
    if(p==='/v1/canvas/sync'){
      if(failSync){sync='failed';return response(url,{error:{code:'UPSTREAM_FAILED',message:'Synthetic failure',requestId:'fixture-error'}},502);}
      sync='success';generation++;return response(url,{generation,syncStatus:'success'});
    }
    if(p==='/v1/status'){
      if(offline)throw Error('offline fixture');
      return response(url,{accountId,timezone:'Asia/Manila',monitoring:'stopped',calendarSyncEnabled:false,scheduleConfiguredMinutes:10,runtimeHealth:'unverified'});
    }
    if(p==='/v1/activities'){
      if(offline)throw Error('offline fixture');
      const view=u.searchParams.get('view'),limit=Number(u.searchParams.get('limit')),offset=Number(u.searchParams.get('offset')),total=empty||view==='saved'?0:1;
      const items=total&&offset===0?[{key:'42:101',courseId:'42',assignmentId:'101',courseName:'Synthetic course',title:accountId===A?'Account A activity':'Account B activity',dueAt:null,canvasUrl:null,guardianStatus:'pending',submitted:false}]:[];
      const result=response(url,{accountId,view,timezone:'Asia/Manila',evaluatedAt:iso(clock.at),freshness:{source:'canvas',fetchedAt:iso(clock.at),ageSeconds:0,maxAgeSeconds:60,state:'cached'},page:{limit,offset,total,nextOffset:null,revision:String(generation%10).repeat(64)},items});
      if(gate){const g=gate;gate=undefined;g.enter.resolve();await g.leave.promise;}
      return result;
    }
    throw Error('unexpected fixture route '+p);
  };
  const client=createAuthenticatedClient(guardian,transport,()=>clock.at,storage),runtime=createMobileRuntime(client,()=>clock.at);
  return {runtime,clock,calls,storage,connect:()=>{connection='connected';attempt='completed';sync='required';},deny:()=>{attempt='denied';},
    setEmpty:()=>{empty=true;},setOffline:v=>{offline=v;},failSync:()=>{failSync=true;},loseCheck:()=>{loseCheck=true;},recoverCheck:()=>{loseCheck=false;},
    delay:()=>{gate={enter:deferred(),leave:deferred()};return gate;},count:path=>calls.filter(x=>x.path===path).length};
}
const mount=(f,Component)=>render(<RuntimeProvider runtime={f.runtime}><Component/></RuntimeProvider>);
const switchScreen=(rendered,f,Component)=>rendered.rerender(<RuntimeProvider runtime={f.runtime}><Component/></RuntimeProvider>);
const press=async name=>{await act(async()=>{fireEvent.press(screen.getByRole('button',{name}));});};
const input=(label,value)=>fireEvent.changeText(screen.getByLabelText(label),value);
async function login(username='a'){input('Username',username);input('Password','synthetic-password');await press('Sign in');}
async function connected(f,rendered){await login();f.connect();await press('Check connection status');await press('Synchronize academic data');expect(f.runtime.ready()).toBe(true);switchScreen(rendered,f,Home);await waitFor(()=>expect(screen.getAllByText('Account A activity').length).toBeGreaterThan(0));}
beforeEach(()=>{jest.clearAllMocks();useLocalSearchParams.mockReturnValue({view:'pending'});jest.spyOn(Linking,'openURL').mockResolvedValue(undefined);});
afterEach(()=>jest.restoreAllMocks());

test('R1-C: Welcome invite, recovery acknowledgment, login, OAuth denial/restart and explicit sync',async()=>{
  const f=fixture(),rendered=mount(f,Welcome);
  await press('I have an invite');input('Username','a');input('Password','synthetic-password');input('Invite code','i'.repeat(43));await press('Redeem invite');
  expect(screen.getByText('k'.repeat(43))).toBeTruthy();expect(screen.queryByRole('button',{name:'Sign in'})).toBeNull();
  await press('I saved the recovery code');expect(screen.queryByText('k'.repeat(43))).toBeNull();await login();
  expect(screen.getByText('Canvas connection: unconnected')).toBeTruthy();
  await press(/Authorize Synthetic institution/);expect(Linking.openURL).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Authorization attempt: pending')).toBeTruthy();
  f.deny();await press('Check connection status');expect(screen.getByText('Authorization attempt: denied')).toBeTruthy();
  await press(/Authorize Synthetic institution/);f.connect();await press('Check connection status');
  expect(screen.getByText(/Academic sync: required/)).toBeTruthy();expect(f.runtime.ready()).toBe(false);
  await press('Synchronize academic data');expect(f.runtime.ready()).toBe(true);expect(f.count('/v1/canvas/sync')).toBe(1);
  switchScreen(rendered,f,Home);await waitFor(()=>expect(screen.getAllByText('Account A activity').length).toBeGreaterThan(0));
  await press('Open Pending planner');expect(router.navigate).toHaveBeenCalledWith({pathname:'/planner',params:{view:'pending'}});
  switchScreen(rendered,f,Planner);await waitFor(()=>expect(screen.getByText('Account A activity')).toBeTruthy());
  await press(/Account A activity, Synthetic course/);const route=router.push.mock.calls.at(-1)[0];
  expect(route.pathname).toBe('/activity/[key]');useLocalSearchParams.mockReturnValue(route.params);
  switchScreen(rendered,f,Summary);expect(screen.getByText('Account A activity')).toBeTruthy();
  expect(screen.queryByText(/DEMO · Synthetic/)).toBeNull();expect(f.count('/v1/canvas/sync')).toBe(1);
});
test('R1-C: current empty, stale empty, offline status and failed sync are distinct',async()=>{
  const f=fixture(),rendered=mount(f,Welcome);await login();f.connect();await press('Check connection status');
  f.setEmpty();await press('Synchronize academic data');switchScreen(rendered,f,Planner);
  await waitFor(()=>expect(screen.getByText('No activities in this view.')).toBeTruthy());
  await act(async()=>{f.clock.at+=60000;f.runtime.tick();});
  expect(screen.getByText('Previous snapshot was empty.')).toBeTruthy();expect(screen.queryByText('No activities in this view.')).toBeNull();
  switchScreen(rendered,f,Settings);await waitFor(()=>expect(screen.getByText('Monitoring: stopped')).toBeTruthy());
  f.setOffline(true);await press('Read stored status');expect(screen.getByText(/Connection unavailable/)).toBeTruthy();
  f.setOffline(false);f.failSync();await press('Synchronize academic data');
  expect(f.runtime.ready()).toBe(false);expect(screen.getByText(/Academic sync: failed/)).toBeTruthy();
  switchScreen(rendered,f,Planner);expect(screen.queryByText('No activities in this view.')).toBeNull();expect(screen.getByText(/Academic data unavailable/)).toBeTruthy();
});
test('R1-C: expiry hides detail and preserves explicit session recovery; lost status stays blocked',async()=>{
  const f=fixture(),rendered=mount(f,Welcome);await connected(f,rendered);
  useLocalSearchParams.mockReturnValue({view:'pending',key:'42:101',epoch:String(f.runtime.getState().routeEpoch)});
  switchScreen(rendered,f,Summary);expect(screen.getByText('Account A activity')).toBeTruthy();
  await act(async()=>{f.clock.at+=900000;f.runtime.tick();});
  expect(screen.queryByText('Account A activity')).toBeNull();expect(f.storage.get()).toBeDefined();
  switchScreen(rendered,f,Welcome);expect(screen.getByText(/Access expired/)).toBeTruthy();
  f.loseCheck();await press('Check connection status');expect(f.runtime.ready()).toBe(false);expect(screen.getByText(/Account status unavailable/)).toBeTruthy();
  f.recoverCheck();await press('Check connection status');expect(f.runtime.ready()).toBe(true);
  switchScreen(rendered,f,Summary);expect(screen.queryByText('Account A activity')).toBeNull(); // old route epoch
  expect(f.count('/v1/auth/refresh')).toBe(1);
});
test('R1-C: settings sign-out, switch account, old detail and delayed read cannot leak or fall back',async()=>{
  const f=fixture(),rendered=mount(f,Welcome);await connected(f,rendered);
  const oldRoute={view:'pending',key:'42:101',epoch:String(f.runtime.getState().routeEpoch)};
  const gate=f.delay();useLocalSearchParams.mockReturnValue({view:'week'});
  switchScreen(rendered,f,Planner);await gate.enter.promise;
  switchScreen(rendered,f,Settings);expect(screen.queryByText(/Demo test controls/)).toBeNull();
  await press('Sign out / revoke this device');expect(f.runtime.ready()).toBe(false);
  switchScreen(rendered,f,Welcome);expect(screen.getByText(/device session revoked/)).toBeTruthy();
  await login('b');expect(f.runtime.ready()).toBe(true);
  await act(async()=>{gate.leave.resolve();});
  useLocalSearchParams.mockReturnValue(oldRoute);switchScreen(rendered,f,Summary);
  expect(screen.queryByText('Account A activity')).toBeNull();expect(screen.queryByText('Account B activity')).toBeNull();
  switchScreen(rendered,f,Home);await waitFor(()=>expect(screen.getAllByText('Account B activity').length).toBeGreaterThan(0));
  expect(screen.queryByText('Account A activity')).toBeNull();expect(screen.queryByText(/DEMO · Synthetic/)).toBeNull();
});
