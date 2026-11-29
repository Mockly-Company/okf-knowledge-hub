import { describe, expect, it } from "vitest";
import { createEditState, workspaceEditReducer, summarizeEdit, canReviewEdit, type WorkspaceEditSession } from "./workspace-edit";

const repo = { id: "R_DOCS", full_name: "team/docs", custom: { keep: true } };
const initialDraft = {
  repositories: [{ repository: repo, uses: ["document", "code"] as Array<"document" | "code">, folderRules: [{ path: "docs", action: "include" as const }], codeEntries: [{ key: "original-key", label: "App", github: repo, roles: ["frontend", "backend"] as Array<"frontend" | "backend">, custom: "keep" }], documentExtra: { custom: "keep" } }],
  projects: [{ id: "P1", owner: "team", number: 3 }], defaultProjectId: "P1",
};
function state() {
  const session: WorkspaceEditSession = { draftId: "D1", workspaceId: "W1", workspaceName: "Team", mode: "existing", source: { repositoryId: "R_SOURCE", fullName: "team/source" }, baseCommit: "a".repeat(40), baseConfigFingerprint: "hash", expiresAtUnix: 1600, revision: 0, initialDraft, draft: initialDraft };
  return createEditState(session, "account-1:generation-7");
}
describe("common workspace edit draft", () => {
  it.each([" ", "docs\0/private", "C:/private", "../private", "/private"])("blocks invalid folder path %j before review", path => {
    const s = workspaceEditReducer(state(), { type: "setFolderRules", draftId: "D1", repositoryId: "R_DOCS", rules: [{ path, action: "include" }] });
    expect(canReviewEdit(s, 1000)).toBe(false);
  });
  it("blocks equivalent duplicate paths and missing repository or board identifiers", () => {
    let s = workspaceEditReducer(state(), { type: "setFolderRules", draftId: "D1", repositoryId: "R_DOCS", rules: [{ path: "docs/public", action: "include" }, { path: "docs//public", action: "exclude" }] });
    expect(canReviewEdit(s, 1000)).toBe(false);
    s = workspaceEditReducer(state(), { type: "addProject", draftId: "D1", project: { id: "", owner: "team", number: 3 } });
    expect(canReviewEdit(s, 1000)).toBe(false);
    s = workspaceEditReducer(state(), { type: "addRepository", draftId: "D1", repository: { id: "", full_name: "team/new" } });
    s = workspaceEditReducer(s, { type: "setUses", draftId: "D1", repositoryId: "", uses: ["code"] });
    expect(canReviewEdit(s, 1000)).toBe(false);
  });
  it("reselecting a removed board preserves extension metadata", () => {
    const original = state();
    original.session.initialDraft.projects[0].custom = ["first", "second"];
    original.draft.projects[0].custom = ["first", "second"];
    let s = workspaceEditReducer(original, { type: "removeProject", draftId: "D1", projectId: "P1" });
    s = workspaceEditReducer(s, { type: "addProject", draftId: "D1", project: { id: "P1", owner: "team", number: 3 } });
    expect(s.draft.projects[0].custom).toEqual(["first", "second"]);
  });
  it("reselecting a removed repository restores its existing configuration", () => {
    let s = state();
    s = workspaceEditReducer(s, { type: "removeRepository", draftId: "D1", repositoryId: "R_DOCS" });
    s = workspaceEditReducer(s, { type: "addRepository", draftId: "D1", repository: { id: "R_DOCS", full_name: "team/docs" } });
    expect(s.draft.repositories[0]).toEqual(initialDraft.repositories[0]);
    expect(canReviewEdit(s, 1000)).toBe(false);
  });
  it("reselecting an existing repository preserves its original position", () => {
    let s = workspaceEditReducer(state(), { type: "addRepository", draftId: "D1", repository: { id: "R_NEW", full_name: "team/another" } });
    s = workspaceEditReducer(s, { type: "removeRepository", draftId: "D1", repositoryId: "R_DOCS" });
    s = workspaceEditReducer(s, { type: "addRepository", draftId: "D1", repository: repo });
    expect(s.draft.repositories.map(r => r.repository.id)).toEqual(["R_DOCS", "R_NEW"]);
  });
  it("navigation_keeps_draft and gathers repository, folder and board changes", () => {
    let s = state();
    s = workspaceEditReducer(s, { type: "addRepository", draftId: "D1", repository: { id: "R_NEW", full_name: "team/api" } });
    s = workspaceEditReducer(s, { type: "setUses", draftId: "D1", repositoryId: "R_NEW", uses: ["document"] });
    s = workspaceEditReducer(s, { type: "setFolderRules", draftId: "D1", repositoryId: "R_DOCS", rules: [{ path: "docs", action: "include" }, { path: "docs/private", action: "exclude" }, { path: "docs/private/public", action: "include" }] });
    s = workspaceEditReducer(s, { type: "addProject", draftId: "D1", project: { id: "P2", owner: "team", number: 8 } });
    s = workspaceEditReducer(s, { type: "setDefaultProject", draftId: "D1", projectId: "P2" });
    s = workspaceEditReducer(s, { type: "navigate", draftId: "D1", step: "review" });
    expect(s.step).toBe("review");
    expect(s.draft.repositories).toHaveLength(2);
    expect(summarizeEdit(s).repositories.map(c => [c.id, c.kind])).toEqual([["R_DOCS", "modified"], ["R_NEW", "added"]]);
    expect(summarizeEdit(s).projects[0]).toMatchObject({ id: "P2", kind: "added", before: null });
    expect(summarizeEdit(s).defaultProject).toEqual({ before: "P1", after: "P2" });
    expect(canReviewEdit(s, 1000)).toBe(true);
    expect(canReviewEdit(s, 1600)).toBe(false);
  });
  it("adding_document_repo_keeps_existing and deduplicates by ID without losing code roles", () => {
    let s = state();
    s = workspaceEditReducer(s, { type: "addRepository", draftId: "D1", repository: { id: "R_DOCS", full_name: "team/renamed" } });
    expect(s.draft).toEqual(initialDraft);
    expect(s.draft.repositories[0].codeEntries[0].roles).toEqual(["frontend", "backend"]);
    expect(canReviewEdit(s, 1000)).toBe(false);
  });
  it("undo_restores_all_fields and cancel cannot revive a draft", () => {
    let s = state();
    s = workspaceEditReducer(s, { type: "removeRepository", draftId: "D1", repositoryId: "R_DOCS" });
    s = workspaceEditReducer(s, { type: "undoRepository", draftId: "D1", repositoryId: "R_DOCS" });
    expect(s.draft).toEqual(initialDraft);
    s = workspaceEditReducer(s, { type: "removeProject", draftId: "D1", projectId: "P1" });
    expect(s.draft.defaultProjectId).toBeNull();
    s = workspaceEditReducer(s, { type: "cancel", draftId: "D1" });
    expect(s.draft).toEqual(initialDraft);
    expect(s.status).toBe("cancelled");
    expect(canReviewEdit(s, 1000)).toBe(false);
    expect(workspaceEditReducer(s, { type: "addProject", draftId: "D1", project: { id: "P2", owner: "team", number: 8 } })).toEqual(s);
  });
  it("account_change_invalidates_session and late actions for another draft are ignored", () => {
    const s = state();
    expect(workspaceEditReducer(s, { type: "removeRepository", draftId: "other", repositoryId: "R_DOCS" })).toEqual(s);
    const invalid = workspaceEditReducer(s, { type: "authorityChanged", authorityKey: "account-2" });
    expect(invalid.status).toBe("invalidated");
    expect(canReviewEdit(invalid, 1000)).toBe(false);
    expect(workspaceEditReducer(s, { type: "authorityChanged", authorityKey: s.authorityKey })).toEqual(s);
  });
  it("new selection has no inferred purpose and no valid review until explicitly configured", () => {
    let s = state();
    s = workspaceEditReducer(s, { type: "addRepository", draftId: "D1", repository: { id: "R_NEW", full_name: "team/api" } });
    expect(s.draft.repositories[1].uses).toEqual([]);
    expect(canReviewEdit(s, 1000)).toBe(false);
    expect(initialDraft.repositories).toHaveLength(1);
    expect(s.session.initialDraft).toEqual(initialDraft);
  });
});
