import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FakeWorkspaceManagementGateway, managementDefinition } from "@/test/FakeWorkspaceManagementGateway";
import { useWorkspaceEditor } from "./useWorkspaceEditor";
describe("shared workspace editing controller", () => {
  it("uses a normalized acknowledgement when no newer local edit exists",async()=>{
    const gateway=new FakeWorkspaceManagementGateway();gateway.editDraftFixture.draft.repositories[0].folderRules=[{path:"./docs",action:"include"}];
    const update=gateway.updateEdit.bind(gateway);gateway.updateEdit=async(id,rev,draft)=>update(id,rev,{...draft,repositories:draft.repositories.map(row=>({...row,folderRules:row.folderRules.map(rule=>({...rule,path:rule.path.replace(/^\.\//,"")}))}))});
    const {result}=renderHook(()=>useWorkspaceEditor(gateway,"A"));await act(async()=>{await result.current.begin({mode:"existing",workspaceId:managementDefinition.id});});
    let prepared=false;await act(async()=>{prepared=await result.current.prepare();});expect(prepared).toBe(true);expect(result.current.state!.draft.repositories[0].folderRules[0].path).toBe("docs");
  });
  it("keeps a known prewrite rejection retryable without pretending the result is unknown",async()=>{
    const gateway=new FakeWorkspaceManagementGateway();gateway.applyChange=async()=>{throw{code:"local_settings_unavailable",message:"journal unavailable",details:{writeOutcome:"not_started"}};};
    const {result}=renderHook(()=>useWorkspaceEditor(gateway,"A"));await act(async()=>{await result.current.begin({mode:"existing",workspaceId:managementDefinition.id});await result.current.prepare();await result.current.save();});
    expect(result.current.saveOutcome?.status).toBe("failed");expect(result.current.locked).toBe(false);expect(result.current.state).not.toBeNull();
  });
  it("retains expired edits but never submits their old preview",async()=>{
    vi.useFakeTimers();try{
      const gateway=new FakeWorkspaceManagementGateway();const {result,unmount}=renderHook(()=>useWorkspaceEditor(gateway,"A"));
      await act(async()=>{await result.current.begin({mode:"existing",workspaceId:managementDefinition.id});});
      const id=result.current.state!.session.draftId;act(()=>result.current.dispatch({type:"setUses",draftId:id,repositoryId:"R_SOURCE",uses:["document","code"]}));
      await act(async()=>{await result.current.prepare();});act(()=>vi.advanceTimersByTime(601000));expect(result.current.expired).toBe(true);
      await act(async()=>{await result.current.save();});expect(result.current.error).toContain("만료");expect(result.current.state!.draft.repositories[0].uses).toContain("code");expect(gateway.calls.filter(call=>call.action==="applyChange")).toHaveLength(0);unmount();
    }finally{vi.useRealTimers();}
  });
  it("saves once and recovers an unknown result without sending another write", async () => {
    const gateway = new FakeWorkspaceManagementGateway(); gateway.saveScenario = "unknown";
    const { result } = renderHook(() => useWorkspaceEditor(gateway, "A"));
    await act(async () => { await result.current.begin({ mode: "existing", workspaceId: managementDefinition.id }); });
    const id = result.current.state!.session.draftId;
    act(() => result.current.dispatch({ type: "setUses", draftId: id, repositoryId: "R_SOURCE", uses: ["document", "code"] }));
    await act(async () => { await result.current.prepare(); });
    await act(async () => { await Promise.all([result.current.save(),result.current.save()]); });
    expect(result.current.saveOutcome?.status).toBe("unknown");
    expect(result.current.locked).toBe(true);
    const before = structuredClone(result.current.state!.draft);
    act(() => result.current.dispatch({ type: "setFolderRules", draftId: id, repositoryId: "R_SOURCE", rules: [] }));
    expect(result.current.state!.draft).toEqual(before);
    await act(async () => { await result.current.resolveSave(); });
    expect(result.current.saveOutcome?.status).toBe("saved");
    expect(result.current.state).toBeNull();
    expect(gateway.calls.filter(call => call.action === "applyChange")).toHaveLength(1);
    expect(gateway.calls.filter(call => call.action === "resolveChange")).toHaveLength(1);
  });
  it("never saves a preview invalidated by a local edit", async () => {
    const gateway = new FakeWorkspaceManagementGateway();
    const { result } = renderHook(() => useWorkspaceEditor(gateway,"A"));
    await act(async () => { await result.current.begin({mode:"existing",workspaceId:managementDefinition.id}); await result.current.prepare(); });
    act(() => result.current.dispatch({type:"setUses",draftId:result.current.state!.session.draftId,repositoryId:"R_SOURCE",uses:["document","code"]}));
    await act(async () => { expect(await result.current.save()).toBeNull(); });
    expect(gateway.calls.filter(call=>call.action==="applyChange")).toHaveLength(0);
  });
  it("prepares server-owned review and discards it after another local edit", async () => {
    const gateway = new FakeWorkspaceManagementGateway();
    const { result } = renderHook(() => useWorkspaceEditor(gateway, "A"));
    await act(async () => { await result.current.begin({ mode: "existing", workspaceId: managementDefinition.id }); });
    const id = result.current.state!.session.draftId;
    act(() => result.current.dispatch({ type: "setUses", draftId: id, repositoryId: "R_SOURCE", uses: ["document", "code"] }));
    await act(async () => { expect(await result.current.prepare()).toBe(true); });
    expect(result.current.preview?.draft.repositories[0].uses).toContain("code");
    expect(result.current.preview?.revision).toBe(result.current.state!.session.revision);
    act(() => result.current.dispatch({ type: "setFolderRules", draftId: id, repositoryId: "R_SOURCE", rules: [{ path: "docs/new", action: "include" }] }));
    expect(result.current.preview).toBeNull();
  });
  it("compares review content structurally and rejects a late mismatched review", async () => {
    const gateway = new FakeWorkspaceManagementGateway();
    const { result } = renderHook(() => useWorkspaceEditor(gateway, "A"));
    await act(async () => { await result.current.begin({ mode: "existing", workspaceId: managementDefinition.id }); });
    const original = gateway.prepareChange.bind(gateway);
    gateway.prepareChange = async (...args) => { const value = await original(...args); value.draft = { defaultProjectId: value.draft.defaultProjectId, projects: value.draft.projects, repositories: value.draft.repositories }; return value; };
    await act(async () => { expect(await result.current.prepare()).toBe(true); });
    gateway.prepareChange = async (...args) => ({ ...await original(...args), baseCommit: "f".repeat(40) });
    await act(async () => { expect(await result.current.prepare()).toBe(false); });
    expect(result.current.preview).toBeNull();
    expect(result.current.error).toContain("기준");
  });
  it("reuses a single draft, syncs revision, and cancels without registration changes", async () => {
    const gateway = new FakeWorkspaceManagementGateway();
    const before = structuredClone(gateway.workspaces);
    const { result } = renderHook(() => useWorkspaceEditor(gateway, "A"));
    await act(async () => { await result.current.begin({ mode: "existing", workspaceId: managementDefinition.id }); });
    const id = result.current.state!.session.draftId;
    act(() => result.current.dispatch({ type: "setFolderRules", draftId: id, repositoryId: "R_SOURCE", rules: [{ path: "docs", action: "include" }, { path: "docs/private", action: "exclude" }] }));
    await act(async () => { await result.current.begin({ mode: "existing", workspaceId: managementDefinition.id }); expect(await result.current.sync()).toBe(true); });
    expect(result.current.state!.session.draftId).toBe(id);
    expect(result.current.state!.session.revision).toBe(1);
    expect((await gateway.readEdit(id)).draft.repositories[0].folderRules).toHaveLength(2);
    await act(async () => result.current.cancel());
    expect(result.current.state).toBeNull();
    expect(gateway.workspaces).toEqual(before);
    await expect(gateway.readEdit(id)).rejects.toThrow();
  });
  it("does not replace newer local changes with a late sync response", async () => {
    const gateway = new FakeWorkspaceManagementGateway();
    const { result } = renderHook(() => useWorkspaceEditor(gateway, "A"));
    await act(async () => { await result.current.begin({ mode: "existing", workspaceId: managementDefinition.id }); });
    const id = result.current.state!.session.draftId;
    let resolve!: () => void;
    const original = gateway.updateEdit.bind(gateway);
    gateway.updateEdit = async (...args) => { await new Promise<void>(done => { resolve = done; }); return original(...args); };
    let pending!: Promise<boolean>;
    act(() => { pending = result.current.sync(); });
    act(() => result.current.dispatch({ type: "setFolderRules", draftId: id, repositoryId: "R_SOURCE", rules: [{ path: "docs/new", action: "include" }] }));
    await act(async () => { resolve(); expect(await pending).toBe(false); });
    expect(result.current.state!.draft.repositories[0].folderRules).toEqual([{ path: "docs/new", action: "include" }]);
    expect(result.current.state!.session.revision).toBe(1);
    expect(result.current.error).toBeTruthy();
  });
  it("invalidates the editor when the account scope changes", async () => {
    const gateway = new FakeWorkspaceManagementGateway();
    const { result, rerender } = renderHook(({ account }) => useWorkspaceEditor(gateway, account), { initialProps: { account: "A" } });
    await act(async () => { await result.current.begin({ mode: "existing", workspaceId: managementDefinition.id }); });
    rerender({ account: "B" });
    await waitFor(() => expect(result.current.state).toBeNull());
  });
});
