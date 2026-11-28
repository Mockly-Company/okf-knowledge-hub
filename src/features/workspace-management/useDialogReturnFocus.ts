import {useMemo,useRef,type RefObject} from "react";
/** Controlled dialogs have no Radix trigger. Remember their actual opener. */
export function useDialogReturnFocus(fallbackId?:string,preferred?:RefObject<HTMLElement|null>){
  const opener=useRef<HTMLElement|null>(null);
  return useMemo(()=>({
    onOpenAutoFocus(){opener.current=preferred?.current??(document.activeElement instanceof HTMLElement?document.activeElement:null);},
    onCloseAutoFocus(event:Event){
      const target=opener.current?.isConnected&&opener.current!==document.body?opener.current:fallbackId?document.getElementById(fallbackId):null;
      if(!target)return;event.preventDefault();
      if(!target.matches("button,a,input,select,textarea,[tabindex]"))target.tabIndex=-1;
      target.focus({preventScroll:true});
    },
  }),[fallbackId,preferred]);
}
