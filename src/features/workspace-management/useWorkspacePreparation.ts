import {useCallback,useEffect,useRef,useState} from "react";
import type {WorkspaceManagementGateway} from "./WorkspaceManagementGateway";
type Preparation={workspaceId:string;status:"preparing"|"activating"|"ready"|"failed";message?:string};
type ActivationOptions={signal:AbortSignal;onActivationStart():void};
export function useWorkspacePreparation(gateway:WorkspaceManagementGateway,authorityKey:string,onReady:(id:string,options:ActivationOptions)=>boolean|void|Promise<boolean|void>){
  const [state,setState]=useState<Preparation|null>(null);
  const generation=useRef(0),request=useRef<string|null>(null),ready=useRef(onReady);ready.current=onReady;
  const abort=useRef<AbortController|null>(null),activating=useRef(false);
  const authority=useRef(authorityKey);authority.current=authorityKey;
  const cancel=useCallback(async()=>{if(activating.current)return false;abort.current?.abort();generation.current++;const id=request.current;request.current=null;setState(null);if(id)await gateway.cancelDocumentPreparation(id).catch(()=>false);return true;},[gateway]);
  useEffect(()=>{setState(null);return()=>{abort.current?.abort();generation.current++;const id=request.current;request.current=null;activating.current=false;if(id)void gateway.cancelDocumentPreparation(id).catch(()=>false);};},[gateway,authorityKey]);
  const prepare=useCallback(async(workspaceId:string)=>{
    if(request.current)return;
    const current=++generation.current,id=crypto.randomUUID(),controller=new AbortController();abort.current=controller;request.current=id;setState({workspaceId,status:"preparing"});
    try{
      await gateway.prepareDocuments(workspaceId,id);
      if(current!==generation.current||authority.current!==authorityKey)return;
      const activated=await ready.current(workspaceId,{signal:controller.signal,onActivationStart(){if(current===generation.current&&!controller.signal.aborted){activating.current=true;setState({workspaceId,status:"activating"});}}});
      if(activated===false)throw new Error("워크스페이스 전환을 취소했어요.");
      if(current===generation.current)setState({workspaceId,status:"ready"});
    }catch(error){if(current===generation.current)setState({workspaceId,status:"failed",message:error instanceof Error?error.message:typeof error==="object"&&error!==null&&"message"in error&&typeof error.message==="string"?error.message:"문서를 준비하지 못했어요."});}
    finally{if(current===generation.current){request.current=null;activating.current=false;abort.current=null;}}
  },[gateway,authorityKey]);
  return {state,prepare,cancel};
}
