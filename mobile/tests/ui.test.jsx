import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react-native';
import { router, useLocalSearchParams } from 'expo-router';
import Planner from '../app/(tabs)/planner';
import ActivitySummary from '../app/activity/[key]';
import { ActivityRow, Button, Screen, ViewContent, StatusContent } from '../src/ui';
import { demo } from '../src/api/store.ts';
import { createFixtureClient } from '../src/api/fixture-client.ts';
import { validatePage } from '../src/api/validate.ts';

jest.mock('expo-router', () => ({
  router: { push: jest.fn(), setParams: jest.fn() },
  useLocalSearchParams: jest.fn(),
  useFocusEffect: effect => jest.requireActual('react').useEffect(effect,[effect]),
}));
beforeEach(() => { demo.setScenario('normal', createFixtureClient('normal',0)); jest.clearAllMocks(); });
test('demo label and accessible selected/disabled controls', () => {
  const press=jest.fn();
  render(<Screen><Button label="Today" selected onPress={press}/><Button label="Retry" disabled onPress={press}/></Screen>);
  expect(screen.getByText(/DEMO · Synthetic/)).toBeTruthy();
  fireEvent.press(screen.getByRole('button',{name:/Today/}));
  fireEvent.press(screen.getByRole('button',{name:'Retry'}));
  expect(press).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button',{name:/Today/})).toBeSelected();
});
test('row routes with stable activity identity and no external launch', async () => {
  const q={view:'pending',limit:50,offset:0};
  const data=validatePage(await createFixtureClient('normal',0).activities(q),q);
  render(<ActivityRow activity={data.items[0]} view="pending" evaluatedAt={data.evaluatedAt}/>);
  fireEvent.press(screen.getByRole('button',{name:/Worksheet.*Overdue/i}));
  expect(router.push).toHaveBeenCalledWith({pathname:'/activity/[key]',params:{key:'42:103',view:'pending'}});
});
test('a stale empty snapshot is not presented as a new empty view', async () => {
  const q={view:'today',limit:50,offset:0};
  const data=validatePage(await createFixtureClient('empty',0).activities(q),q);
  render(<ViewContent view="today" state={{snapshot:{data,retrievedAt:Date.now()},busy:false,stale:true}}/>);
  expect(screen.getByText(/Stale — previous complete/)).toBeTruthy();
  expect(screen.getByText(/Previous snapshot was empty/)).toBeTruthy();
  expect(screen.queryByText('No activities in this view.')).toBeNull();
});
test('authorization lock hides previous status', async () => {
  await demo.loadStatus();
  demo.setScenario('forbidden',createFixtureClient('forbidden',0));await demo.loadStatus();
  render(<StatusContent/>);
  expect(screen.getByText(/Demo access denied/)).toBeTruthy();
  expect(screen.queryByText(/Monitoring: running/)).toBeNull();
});

test('MOBILE1-R1: Planner cleanup preserves the selected activity during paging', async () => {
  const fixture=createFixtureClient('paging',0);
  let release;
  demo.setScenario('paging',{...fixture,activities(query){
    if(query.offset>0)return new Promise(resolve=>{
      release=async()=>resolve(await fixture.activities(query));
    });
    return fixture.activities(query);
  }});
  await demo.load('pending');
  useLocalSearchParams.mockReturnValue({view:'pending'});
  const planner=render(<Planner/>);
  fireEvent.press(screen.getByRole('button',{name:'Load more'}));
  expect(demo.getState().views.pending.busy).toBe(true);
  fireEvent.press(screen.getByRole('button',{name:/Worksheet.*Overdue/i}));
  expect(router.push).toHaveBeenCalledWith({pathname:'/activity/[key]',params:{key:'42:103',view:'pending'}});
  // Mocked navigation: unmount executes Planner's real focus-effect cleanup.
  planner.unmount();
  useLocalSearchParams.mockReturnValue(router.push.mock.calls[0][0].params);
  render(<ActivitySummary/>);
  expect(screen.getByText('Worksheet')).toBeTruthy();
  expect(screen.queryByText(/Activity unavailable/)).toBeNull();
  expect(demo.getState().views.pending.complete).toBeUndefined();
  await act(async()=>{await release();});
  expect(screen.getByText('Worksheet')).toBeTruthy();
  expect(demo.getState().views.pending.snapshot.data.items).toHaveLength(2);
  expect(demo.getState().views.pending.complete).toBeUndefined();
});
