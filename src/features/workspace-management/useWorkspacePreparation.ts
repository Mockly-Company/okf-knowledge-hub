import {useCallback,useEffect,useRef,useState} from "react";
import type {WorkspaceManagementGateway} from "./WorkspaceManagementGateway";
type Preparation={workspaceId:string;status:"preparing"|"ready"|"failed";message?:string};
export function useWorkspacePreparation(gateway:WorkspaceManagementGateway,authorityKey:string,onReady:(id:string)=>void|Promise<void>){
  const [state,setState]=useState<Preparation|null>(null);
  const generation=useRef(0),request=useRef<string|null>(null),ready=useRef(onReady);ready.current=onReady;
  const authority=useRef(authorityKey);authority.current=authorityKey;
  const cancel=useCallback(async()=>{generation.current++;const id=request.current;request.current=null;setState(null);if(id)await gateway.cancelDocumentPreparation(id).catch(()=>false);},[gateway]);
  useEffect(()=>{setState(null);return()=>{generation.current++;const id=request.current;request.current=null;if(id)void gateway.cancelDocumentPreparation(id).catch(()=>false);};},[gateway,authorityKey]);
  const prepare=useCallback(async(workspaceId:string)=>{
    if(request.current)return;
    const current=++generation.current,id=crypto.randomUUID();request.current=id;setState({workspaceId,status:"preparing"});
    try{
      await gateway.prepareDocuments(workspaceId,id);
      if(current!==generation.current||authority.current!==authorityKey)return;
      await ready.current(workspaceId);
      if(current===generation.current)setState({workspaceId,status:"ready"});
    }catch(error){if(current===generation.current)setState({workspaceId,status:"failed",message:error instanceof Error?error.message:typeof error==="object"&&error!==null&&"message"in error&&typeof error.message==="string"?error.message:"문서를 준비하지 못했어요."});}
    finally{if(current===generation.current)request.current=null;}
  },[gateway,authorityKey]);
  return {state,prepare,cancel};
}
