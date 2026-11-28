import { describe, expect, it } from "vitest";
import { FakeWorkspaceManagementGateway, managementDefinition } from "./FakeWorkspaceManagementGateway";

describe("workspace edit fake contract", () => {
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
