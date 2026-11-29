import { createContext, useContext, useEffect, useMemo, useRef, type MouseEvent, type PropsWithChildren, type RefObject } from "react";
import { Link, NavLink, useBlocker, UNSAFE_DataRouterContext, useLocation, useNavigate, useResolvedPath, type LinkProps, type NavLinkProps } from "react-router-dom";
type Guard = (continueNavigation: () => void, cancelNavigation?: () => void) => void;
interface GuardContext { request(action: () => void): boolean; register(guard: Guard): () => void }
const Context = createContext<GuardContext | null>(null);
const immediate: GuardContext = { request: action => { action(); return true; }, register: () => () => {} };
export function NavigationGuardProvider({ children }: PropsWithChildren) {
  const guard = useRef<Guard | null>(null);
  const allowed=useRef(false),dataRouter=useContext(UNSAFE_DataRouterContext);
  const value = useMemo<GuardContext>(() => ({ request(action) { const proceed=()=>{allowed.current=true;queueMicrotask(()=>{allowed.current=false;});action();};if (guard.current) { guard.current(proceed); return false; } proceed(); return true; }, register(next) { guard.current = next; return () => { if (guard.current === next) guard.current = null; }; } }), []);
  return <Context.Provider value={value}>{dataRouter&&<HistoryBlocker guard={guard} allowed={allowed}/ >}{children}</Context.Provider>;
}
function HistoryBlocker({guard,allowed}:{guard:RefObject<Guard|null>;allowed:RefObject<boolean>}){
  const blocker=useBlocker(()=>{if(allowed.current){allowed.current=false;return false;}return guard.current!==null;});
  const pending=useRef<string|null>(null);
  useEffect(()=>{
    if(blocker.state!=="blocked"){pending.current=null;return;}
    if(!guard.current){blocker.reset();return;}
    if(pending.current===blocker.location.key)return;pending.current=blocker.location.key;
    guard.current(()=>blocker.proceed(),()=>blocker.reset());
  },[blocker,guard]);
  return null;
}
export function useOptionalNavigationGuard() { return useContext(Context); }
export function useNavigationGuard() { return useContext(Context) ?? immediate; }
function useGuardedClick(props: Pick<LinkProps, "to" | "relative" | "onClick" | "target" | "reloadDocument" | "download" | "replace" | "state" | "preventScrollReset">, beforeNavigate?: () => void) {
  const guard = useNavigationGuard(), navigate = useNavigate(), location = useLocation(), path = useResolvedPath(props.to, { relative: props.relative });
  return (event: MouseEvent<HTMLAnchorElement>) => {
    props.onClick?.(event);
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || (props.target && props.target !== "_self") || props.reloadDocument || props.download || (typeof props.to === "string" && /^[a-z][a-z\d+.-]*:/i.test(props.to))) return;
    event.preventDefault();
    guard.request(() => {
      beforeNavigate?.();
      const same = location.pathname === path.pathname && location.search === path.search && location.hash === path.hash;
      void navigate(path, { replace: props.replace ?? same, state: props.state, preventScrollReset: props.preventScrollReset });
    });
  };
}
export function GuardedLink({ beforeNavigate, ...props }: LinkProps & { beforeNavigate?(): void }) { return <Link {...props} onClick={useGuardedClick(props, beforeNavigate)} />; }
export function GuardedNavLink({ beforeNavigate, ...props }: NavLinkProps & { beforeNavigate?(): void }) { return <NavLink {...props} onClick={useGuardedClick(props, beforeNavigate)} />; }
