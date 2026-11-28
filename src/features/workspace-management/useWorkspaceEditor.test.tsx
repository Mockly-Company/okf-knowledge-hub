import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { FakeWorkspaceManagementGateway, managementDefinition } from "@/test/FakeWorkspaceManagementGateway";
import { useWorkspaceEditor } from "./useWorkspaceEditor";
describe("shared workspace editing controller", () => {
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
