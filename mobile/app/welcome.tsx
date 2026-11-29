import {useState} from 'react';
import {TextInput,Text} from 'react-native';
import {useRuntime,useRuntimeState} from '../src/runtime-ui';
import {AccountPanel} from '../src/account-panel';
import {Button,Card,Copy,Notice,Screen,usePalette} from '../src/ui';

export default function Welcome(){
  const runtime=useRuntime(),s=useRuntimeState(),p=usePalette();
  const [username,setUsername]=useState(''),[password,setPassword]=useState(''),[invite,setInvite]=useState(''),[redeem,setRedeem]=useState(false);
  const inputStyle={color:p.text,borderColor:p.line,borderWidth:1,padding:12,minHeight:48,borderRadius:8};
  return <Screen><Copy kind="heading">Welcome to Canvas Guardian</Copy>
    <Card><Copy kind="title">Before you connect</Copy>
      <Copy>This is an invite-only, owner-operated server. The operator or someone with root access can access hosted academic data and runtime secrets.</Copy>
      <Copy>Monitoring is not enabled without consent. This initial version keeps sessions and academic data in memory only: restarting the app requires sign-in.</Copy>
    </Card>
    {s.mode==='authenticated'&&s.hasSession?<AccountPanel/>:s.recoveryCode?
      <Card><Copy kind="title">One-time recovery code</Copy><Copy>Save this securely off-device. It will not be displayed again after you continue.</Copy>
        <Text selectable style={{color:p.text,fontSize:18}}>{s.recoveryCode}</Text>
        <Button label="I saved the recovery code" onPress={()=>{runtime.acknowledgeRecovery();setRedeem(false);}}/>
      </Card>:<>
      {s.configured?<Card><Copy kind="title">{redeem?'Redeem an invitation':'Sign in'}</Copy>
        <TextInput accessibilityLabel="Username" placeholder="Username" placeholderTextColor={p.muted} value={username} onChangeText={setUsername} autoCapitalize="none" autoCorrect={false} style={inputStyle}/>
        <TextInput accessibilityLabel="Password" placeholder="Password" placeholderTextColor={p.muted} value={password} onChangeText={setPassword} secureTextEntry autoCapitalize="none" autoCorrect={false} style={inputStyle}/>
        {redeem&&<TextInput accessibilityLabel="Invite code" placeholder="Invite code" placeholderTextColor={p.muted} value={invite} onChangeText={setInvite} secureTextEntry autoCapitalize="none" autoCorrect={false} style={inputStyle}/>}
        <Button label={redeem?'Redeem invite':'Sign in'} disabled={s.busy||!username||!password||(redeem&&!invite)} onPress={()=>{
          const task=redeem?runtime.redeem(invite,username,password):runtime.login(username,password);
          setPassword('');setInvite('');void task;
        }}/>
        <Button label={redeem?'Use existing account':'I have an invite'} disabled={s.busy} onPress={()=>{setRedeem(!redeem);setPassword('');setInvite('');}}/>
      </Card>:<Copy>Native authenticated access is disabled in this synthetic build pending verified HTTPS and non-replaying transport. Use the isolated demo.</Copy>}
      <Button label="Open isolated synthetic demo" disabled={s.busy} onPress={()=>runtime.demoMode()}/>
      {s.error&&<Notice error={s.error}/>}
      {s.notice&&<Copy>{s.notice}</Copy>}
    </>}
  </Screen>;
}
