import { useLocalSearchParams } from 'expo-router';
import {useRuntime,useRuntimeState} from '../../src/runtime-ui';
import { views } from '../../src/api/types.ts';
import { Copy, Fresh, Notice, Screen, date, localStatus, useDemo } from '../../src/ui';

export default function ActivitySummary() {
  const params=useLocalSearchParams<{key:string;view:string;epoch?:string}>();
  const s=useDemo(), runtime=useRuntimeState(), view=views.find(v=>v===params.view);
  const controller=useRuntime();
  const validRoute=runtime.mode==='demo'||runtime.mode==='authenticated'&&controller.ready()&&params.epoch===String(runtime.routeEpoch);
  const source=view?s.views[view]:undefined;
  const snap=source?.snapshot;
  const item=validRoute?snap?.data.items.find(a=>a.key===params.key):undefined;
  return <Screen>{s.locked?<Notice error={s.locked}/>:item&&snap?<>
    <Copy kind="small" tone="muted">{item.courseName}</Copy><Copy kind="heading">{item.title}</Copy>
    <Copy>Due: {item.dueAt?date(item.dueAt)+' PHT':'None'}</Copy>
    {item.dueAt&&Date.parse(item.dueAt)<Date.parse(snap.data.evaluatedAt)&&item.guardianStatus==='pending'&&<Copy tone="danger">{runtime.mode==='demo'?'Overdue at fixture evaluation time':'Overdue at server evaluation time'}</Copy>}
    <Copy>{localStatus(item)}</Copy><Copy>Canvas submission: not reported as submitted in this view.</Copy>
    <Copy kind="small" tone="muted">{runtime.mode==='demo'?'Synthetic destination (not a link)':'Canvas destination (read-only text)'}</Copy><Copy>{item.canvasUrl??'No Canvas URL'}</Copy>
    <Fresh snapshot={snap} stale={source?.stale}/>
  </>:<Copy>{runtime.mode==='demo'?'Activity unavailable in the current authorized demo snapshot. Return to Planner and refresh.':'Activity unavailable in the current authorized snapshot. Return to Planner and synchronize.'}</Copy>}</Screen>;
}
