import { useReducer } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RepositoryPurposePanel } from "./RepositoryPurposePanel";
import { createEditState, workspaceEditReducer, type WorkspaceEditSession } from "./workspace-edit";
import type { FolderPage, FolderRequest } from "./model";
afterEach(cleanup);
const session: WorkspaceEditSession = { draftId: "D1", workspaceId: "W1", workspaceName: "Team", mode: "new", source: { repositoryId: "R1", fullName: "team/docs" }, baseCommit: "a".repeat(40), baseConfigFingerprint: null, expiresAtUnix: 9999999999, revision: 0, initialDraft: { repositories: [], projects: [], defaultProjectId: null }, draft: { repositories: [{ repository: { id: "R1", full_name: "team/docs" }, uses: [], folderRules: [{ path: ".", action: "include" }], codeEntries: [], documentExtra: {} }, { repository: { id: "R2", full_name: "team/api" }, uses: ["code"], folderRules: [{ path: ".", action: "include" }], codeEntries: [], documentExtra: {} }], projects: [], defaultProjectId: null } };
const gateway = { listFolders: async (_id: string, request: FolderRequest): Promise<FolderPage> => ({ repository: { id: request.repositoryId, full_name: "team/docs" }, commit: "a".repeat(40), parent: request.parent, nodes: request.parent === "." ? [{ path: "docs", name: "docs" }] : [], hasMore: false, continuation: null, truncated: false, recursiveFallback: false }) };
function Harness() {
  const [state, dispatch] = useReducer(workspaceEditReducer, session, value => createEditState(value, "A"));
  return <><RepositoryPurposePanel gateway={gateway} state={state} authorityKey="A" dispatch={dispatch} onBack={() => {}} onNext={() => dispatch({ type: "navigate", draftId: "D1", step: "boards" })} /><output aria-label="draft">{JSON.stringify(state.draft)}</output><output aria-label="step">{state.step}</output></>;
}
describe("RepositoryPurposePanel", () => {
  it("purpose_is_explicit and repo navigation preserves dual use and folder exclusions", async () => {
    render(<Harness />);
    expect(screen.getByRole("checkbox", { name: "문서" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "코드" })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "다음" })).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "문서" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "코드" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "docs" }));
    fireEvent.click(screen.getByRole("button", { name: "team/api" }));
    expect(screen.getByRole("checkbox", { name: "코드" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "team/docs" }));
    expect(screen.getByRole("checkbox", { name: "문서" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "코드" })).toBeChecked();
    expect(await screen.findByRole("checkbox", { name: "docs" })).not.toBeChecked();
    expect(JSON.parse(screen.getByLabelText("draft").textContent!).repositories[0].folderRules).toEqual([{ path: ".", action: "include" }, { path: "docs", action: "exclude" }]);
  });
  it("blocks next without a document scope and uses next for the board step", async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("checkbox", { name: "문서" }));
    await screen.findByRole("checkbox", { name: "docs" });
    fireEvent.click(screen.getByRole("checkbox", { name: "전체" }));
    expect(screen.getByRole("button", { name: "다음" })).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "전체" }));
    fireEvent.click(screen.getByRole("button", { name: "다음" }));
    expect(screen.getByLabelText("step")).toHaveTextContent("boards");
  });
});
