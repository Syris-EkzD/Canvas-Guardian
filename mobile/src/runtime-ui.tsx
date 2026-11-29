import {createContext,useContext,useSyncExternalStore,type ReactNode} from 'react';
import {createMobileRuntime,type MobileRuntime} from './api/runtime.ts';

const defaultDemo=createMobileRuntime(undefined,Date.now,'demo');
const Context=createContext<MobileRuntime>(defaultDemo);
export function RuntimeProvider({runtime,children}:{runtime:MobileRuntime;children:ReactNode}){
  return <Context.Provider value={runtime}>{children}</Context.Provider>;
}
export const useRuntime=()=>useContext(Context);
export function useRuntimeState(){
  const runtime=useRuntime();
  return useSyncExternalStore(runtime.subscribe,runtime.getState,runtime.getState);
}
export const useAcademicStore=()=>useRuntimeState().store;
