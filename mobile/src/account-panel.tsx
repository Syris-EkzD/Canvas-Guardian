import {Linking} from 'react-native';
import {useRuntime,useRuntimeState} from './runtime-ui';
import {Button,Card,Copy,Notice} from './ui';

export function AccountPanel(){
  const runtime=useRuntime(),s=useRuntimeState(),a=s.account;
  return <>
    <Card><Copy kind="title">Guardian account</Copy>
      {a?<><Copy>Account: {a.accountId}</Copy><Copy>Role: {a.role} · {a.timezone}</Copy>
        <Copy>Canvas connection: {a.connectionStatus}</Copy><Copy>Authorization attempt: {a.oauthAttempt.state}</Copy>
        {a.oauthAttempt.expiresAt&&<Copy kind="small">Attempt expiry: {a.oauthAttempt.expiresAt}</Copy>}
        <Copy>Academic sync: {a.academicSyncStatus} (not a freshness guarantee)</Copy></>:<Copy>Account status unavailable. Check status to recover.</Copy>}
      <Button label="Check connection status" disabled={s.busy} onPress={()=>{void runtime.check();}}/>
      <Button label="Sign out / revoke this device" onPress={()=>{void runtime.signOut();}}/>
    </Card>
    {a&&<Card><Copy kind="title">Canvas connection</Copy>
      <Copy kind="small">Only approved institutions. Guardian never accepts a personal Canvas access token. Return here after browser authorization and check status.</Copy>
      {s.institutions.map(i=><Button key={i.id} label={'Authorize '+i.label+' · '+i.origin} disabled={s.busy||a.oauthAttempt.state==='staged'}
        onPress={()=>{void runtime.begin(i,async url=>{await Linking.openURL(url);});}}/>)}
      {a.oauthAttempt.state==='staged'&&<Button label="Resume staged authorization" disabled={s.busy} onPress={()=>{void runtime.action('resume');}}/>}
      {['pending','exchanging','staged','expired','failed','denied'].includes(a.oauthAttempt.state)&&<Button label="Cancel authorization attempt" disabled={s.busy} onPress={()=>{void runtime.action('cancel');}}/>}
      {a.connectionStatus==='auth_expired'&&<Button label="Refresh Canvas authorization" disabled={s.busy} onPress={()=>{void runtime.action('refresh');}}/>}
      {a.connectionStatus==='connected'&&<Button label="Synchronize academic data" disabled={s.busy} onPress={()=>{void runtime.sync();}}/>}
      {a.connectionStatus!=='unconnected'&&a.connectionStatus!=='disconnected'&&<Button label="Disconnect Canvas" disabled={s.busy} onPress={()=>{void runtime.action('disconnect');}}/>}
      <Copy kind="small">Denied, expired, uncertain or failed authorization: check status and explicitly restart, resume or cancel. No automatic reconnect.</Copy>
    </Card>}
    {s.busy&&<Copy>Working…</Copy>}
    {s.error&&<Notice error={s.error}/>}
    {s.notice&&<Copy>{s.notice}</Copy>}
  </>;
}
