import { describe, expect, it } from "vitest";
import { FakeWorkspaceManagementGateway, managementDefinition } from "./FakeWorkspaceManagementGateway";

describe("workspace edit fake contract", () => {
  it("requires an active selected repository and the same folder commit", async () => {
    const gateway = new FakeWorkspaceManagementGateway(() => 1000);
    const session = await gateway.beginEdit({ mode: "existing", workspaceId: managementDefinition.id });
    const row = session.draft.repositories[0].repository;
    gateway.folderPages.set(`${row.id}:.:`, { repository: row, parent: ".", commit: "a".repeat(40), nodes: [{ path: "docs", name: "docs" }], hasMore: false, continuation: null, truncated: false, recursiveFallback: false });
    expect((await gateway.listFolders(session.draftId, { repositoryId: row.id, parent: "." })).nodes).toEqual([{ path: "docs", name: "docs" }]);
    await expect(gateway.listFolders(session.draftId, { repositoryId: row.id, parent: ".", commit: "b".repeat(40) })).rejects.toThrow("stale");
    await expect(gateway.listFolders(session.draftId, { repositoryId: "OTHER", parent: "." })).rejects.toThrow("not selected");
    await gateway.cancelEdit(session.draftId);
    await expect(gateway.listFolders(session.draftId, { repositoryId: row.id, parent: "." })).rejects.toThrow("unavailable");
  });
  it("uses explicit drafts, preserves code entries, checks revision/TTL, and cancels without registration", async () => {
    let now = 1000;
    const gateway = new FakeWorkspaceManagementGateway(() => now);
    gateway.editDraftFixture.draft.repositories[0].codeEntries = [{ key: "app", label: "App", github: { id: "R_SOURCE", full_name: "example-team/knowledge" }, roles: ["frontend"] }];
    gateway.editDraftFixture.draft.repositories[0].uses.push("code");
    const before = structuredClone(gateway.workspaces);
    const session = await gateway.beginEdit({ mode: "existing", workspaceId: managementDefinition.id });
    expect(session.expiresAtUnix).toBe(1600);
    expect(session.draft.repositories[0].codeEntries[0].key).toBe("app");
    await gateway.updateEdit(session.draftId, 0, session.draft);
    await expect(gateway.updateEdit(session.draftId, 0, session.draft)).rejects.toThrow("conflict");
    now = 1600;
    await expect(gateway.readEdit(session.draftId)).rejects.toThrow("unavailable");
    const next = await gateway.beginEdit({ mode: "new", source: session.source, name: "New" });
    expect(next.draft.repositories).toEqual([]);
    expect(await gateway.cancelEdit(next.draftId)).toBe(true);
    await expect(gateway.readEdit(next.draftId)).rejects.toThrow("unavailable");
    expect(gateway.workspaces).toEqual(before);
  });
});
