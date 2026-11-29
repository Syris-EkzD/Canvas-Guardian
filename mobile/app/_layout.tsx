import { Stack } from 'expo-router';
import { DarkTheme, DefaultTheme, ThemeProvider } from 'expo-router/react-navigation';
import { StatusBar } from 'expo-status-bar';
import { useColorScheme } from 'react-native';
import {useEffect,useState} from 'react';
import {fetch as expoFetch} from 'expo/fetch';
import {createAuthenticatedClient} from '../src/api/auth-client.ts';
import {createMobileRuntime} from '../src/api/runtime.ts';
import {RuntimeProvider,useRuntime,useRuntimeState} from '../src/runtime-ui';
import { usePalette } from '../src/ui';

function makeRuntime(){
  const origin=process.env.EXPO_PUBLIC_GUARDIAN_ORIGIN;
  if(origin){try{return createMobileRuntime(createAuthenticatedClient(origin,(url,options)=>expoFetch(url,options)));}catch{/* fail closed; no fallback to live host */}}
  return createMobileRuntime();
}
export default function Layout(){
  const [runtime]=useState(makeRuntime);
  useEffect(()=>{const timer=setInterval(runtime.tick,1000);return ()=>clearInterval(timer);},[runtime]);
  return <RuntimeProvider runtime={runtime}><RootStack/></RuntimeProvider>;
}
function RootStack() {
  const runtime=useRuntime(),state=useRuntimeState(),ready=runtime.ready();
  const dark=useColorScheme()==='dark', p=usePalette();
  const theme=dark?DarkTheme:DefaultTheme;
  return <ThemeProvider value={{...theme,colors:{...theme.colors,background:p.bg,card:p.surface,text:p.text,primary:p.accent,border:p.line}}}>
    <StatusBar style={dark?'light':'dark'}/>
    <Stack screenOptions={{headerTintColor:p.accent,headerStyle:{backgroundColor:p.surface},contentStyle:{backgroundColor:p.bg}}}>
      <Stack.Protected guard={!ready}><Stack.Screen name="welcome" options={{headerShown:false}}/></Stack.Protected>
      <Stack.Protected guard={ready}>
        <Stack.Screen name="(tabs)" options={{headerShown:false}}/>
        <Stack.Screen name="activity/[key]" options={{title:'Activity summary'}}/>
        <Stack.Screen name="settings" options={{title:state.mode==='demo'?'Settings · Demo':'Account and settings'}}/>
      </Stack.Protected>
    </Stack>
  </ThemeProvider>;
}
