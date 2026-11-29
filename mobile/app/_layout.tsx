import { Stack } from 'expo-router';
import { DarkTheme, DefaultTheme, ThemeProvider } from 'expo-router/react-navigation';
import { StatusBar } from 'expo-status-bar';
import { AppState,useColorScheme } from 'react-native';
import {useEffect,useState} from 'react';
import {createMobileRuntime} from '../src/api/runtime.ts';
import {RuntimeProvider,useRuntime,useRuntimeState} from '../src/runtime-ui';
import { usePalette } from '../src/ui';

// Native credential transport is deliberately gated: Expo SDK 57 denies
// redirects but its Android OkHttp client can silently replay buffered POSTs.
// The authenticated runtime is injected by synthetic tests. Do not enable a
// native client until a no-replay HTTPS adapter is independently verified.
function makeRuntime(){return createMobileRuntime();}
export default function Layout(){
  const [runtime]=useState(makeRuntime);
  useEffect(()=>{const timer=setInterval(runtime.tick,1000);const sub=AppState.addEventListener('change',next=>{if(next==='active')runtime.tick();});return ()=>{clearInterval(timer);sub.remove();};},[runtime]);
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
