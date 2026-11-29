import {act,renderHook,waitFor} from "@testing-library/react";
import {describe,it,expect,vi} from "vitest";
import {FakeWorkspaceManagementGateway} from "@/test/FakeWorkspaceManagementGateway";
import {useWorkspacePreparation} from "./useWorkspacePreparation";
describe("workspace document preparation",()=>{
  it("aborts a pending activation guard and ignores its late approval",async()=>{
    const api=new FakeWorkspaceManagementGateway();let release!:()=>void;let signal:AbortSignal|undefined;const activate=vi.fn();
    const {result}=renderHook(()=>useWorkspacePreparation(api,"A",async(_id,options)=>{signal=options.signal;await new Promise<void>(resolve=>{release=resolve;});if(options.signal.aborted)return false;activate();return true;}));
    let pending!:Promise<void>;act(()=>{pending=result.current.prepare("W1");});await waitFor(()=>expect(release).toBeTypeOf("function"));
    await act(async()=>{expect(await result.current.cancel()).toBe(true);});expect(signal?.aborted).toBe(true);
    await act(async()=>{release();await pending;});expect(activate).not.toHaveBeenCalled();expect(result.current.state).toBeNull();
  });
  it("does not pretend cancellation succeeded once activation has started",async()=>{
    const api=new FakeWorkspaceManagementGateway();let release!:()=>void;
    const {result}=renderHook(()=>useWorkspacePreparation(api,"A",async(_id,options)=>{options.onActivationStart();await new Promise<void>(resolve=>{release=resolve;});return true;}));
    let pending!:Promise<void>;act(()=>{pending=result.current.prepare("W1");});await waitFor(()=>expect(result.current.state?.status).toBe("activating"));
    await act(async()=>{expect(await result.current.cancel()).toBe(false);});expect(result.current.state?.status).toBe("activating");
    await act(async()=>{release();await pending;});expect(result.current.state?.status).toBe("ready");
  });
  it("does not report a refused activation as a successful connection",async()=>{
    const api=new FakeWorkspaceManagementGateway();const {result}=renderHook(()=>useWorkspacePreparation(api,"A",async()=>false));
    await act(async()=>{await result.current.prepare("W1");});expect(result.current.state?.status).toBe("failed");
  });
  it("activates only after all documents are prepared and retries without saving again",async()=>{
    const api=new FakeWorkspaceManagementGateway(),ready=vi.fn();let fail=true;
    api.prepareDocuments=async()=>{if(fail)throw new Error("문서를 받지 못했어요.");};
    const {result}=renderHook(()=>useWorkspacePreparation(api,"A",ready));
    await act(async()=>{await result.current.prepare("W1");});
    expect(result.current.state?.status).toBe("failed");expect(ready).not.toHaveBeenCalled();
    fail=false;await act(async()=>{await result.current.prepare("W1");});
    expect(ready).toHaveBeenCalledExactlyOnceWith("W1",expect.objectContaining({signal:expect.any(AbortSignal),onActivationStart:expect.any(Function)}));expect(result.current.state?.status).toBe("ready");
    expect(api.calls.filter(call=>call.action==="applyChange")).toHaveLength(0);
  });
  it("cancels late responses and account changes without activating the target",async()=>{
    const api=new FakeWorkspaceManagementGateway(),ready=vi.fn();let finish!:()=>void;
    api.prepareDocuments=async()=>new Promise<void>(resolve=>{finish=resolve;});
    const {result,rerender}=renderHook(({account})=>useWorkspacePreparation(api,account,ready),{initialProps:{account:"A"}});
    let pending!:Promise<void>;act(()=>{pending=result.current.prepare("W1");});
    rerender({account:"B"});await waitFor(()=>expect(api.calls.some(call=>call.action==="cancelPreparation")).toBe(true));
    await act(async()=>{finish();await pending;});expect(ready).not.toHaveBeenCalled();expect(result.current.state).toBeNull();
  });
});
