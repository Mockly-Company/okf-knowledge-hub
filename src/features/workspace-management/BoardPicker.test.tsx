import { useReducer } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BoardPicker } from "./BoardPicker";
import { createEditState, workspaceEditReducer, type WorkspaceEditSession } from "./workspace-edit";
import type { ProjectCandidate, ProjectCandidatePage, ProjectCandidateRequest } from "./model";
afterEach(cleanup);
const candidate = (i: number): ProjectCandidate => ({ id: `P${i}`, owner: i === 1 ? "other-team" : "team", number: 3, title: `Board ${i}`, scope: "organization" });
const session: WorkspaceEditSession = { draftId: "D1", workspaceId: "W1", workspaceName: "Team", mode: "new", source: { repositoryId: "R1", fullName: "team/docs" }, baseCommit: "a".repeat(40), baseConfigFingerprint: null, expiresAtUnix: 9999999999, revision: 0, initialDraft: { repositories: [], projects: [], defaultProjectId: null }, draft: { repositories: [], projects: [], defaultProjectId: null } };
type Api = { listProjectCandidates(id: string, continuation?: string): Promise<ProjectCandidatePage>; resolveProjectCandidate(id: string, request: ProjectCandidateRequest): Promise<ProjectCandidate> };
function api(count = 5): Api { return { listProjectCandidates: async () => ({ items: Array.from({ length: count }, (_, i) => candidate(i)), hasMore: false, continuation: null, truncated: false }), resolveProjectCandidate: async (_id, request) => request.kind === "reference" ? candidate(99) : candidate(Number(request.project.id.slice(1))) }; }
function Harness({ gateway = api() }: { gateway?: Api }) {
  const [state, dispatch] = useReducer(workspaceEditReducer, session, value => createEditState(value, "A"));
  return <><BoardPicker gateway={gateway} state={state} authorityKey="A" dispatch={dispatch} onBack={() => {}} onNext={() => dispatch({ type: "navigate", draftId: "D1", step: "review" })} /><output aria-label="draft">{JSON.stringify(state.draft)}</output><output aria-label="step">{state.step}</output></>;
}
describe("BoardPicker", () => {
  it.each([0, 5, 12])("uses the same selectable row list for %i boards", async count => {
    render(<Harness gateway={api(count)} />);
    await waitFor(() => expect(screen.queryByText("불러오는 중…")).not.toBeInTheDocument());
    if (count === 0) expect(screen.getByText("선택할 보드가 없어요.")).toBeInTheDocument();
    else expect(screen.getAllByRole("checkbox")).toHaveLength(count + 1);
  });
  it("board_filter_preserves_selected_items and default_board_is_explicit_and_unique", async () => {
    render(<Harness gateway={api()} />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Board 0 · team #3" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Board 1 · other-team #3" }));
    expect(JSON.parse(screen.getByLabelText("draft").textContent!).defaultProjectId).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Board 0 기본으로 설정" }));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Board 1" } });
    fireEvent.click(screen.getByRole("button", { name: "Board 1 기본으로 설정" }));
    expect(JSON.parse(screen.getByLabelText("draft").textContent!).defaultProjectId).toBe("P1");
    fireEvent.click(screen.getByRole("checkbox", { name: "Board 1 · other-team #3" }));
    const draft = JSON.parse(screen.getByLabelText("draft").textContent!);
    expect(draft.defaultProjectId).toBeNull(); expect(draft.projects.map((p: { id: string }) => p.id)).toEqual(["P0"]);
    fireEvent.click(screen.getByRole("button", { name: "다음" }));
    await waitFor(() => expect(screen.getByLabelText("step")).toHaveTextContent("review"));
  });
  it("makes truncation visible and resolves an unlisted board by GitHub URL", async () => {
    const gateway = api(); gateway.listProjectCandidates = async () => ({ items: [], hasMore: false, continuation: null, truncated: true });
    render(<Harness gateway={gateway} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("일부");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "https://github.com/orgs/team/projects/99" } });
    fireEvent.click(screen.getByRole("button", { name: "주소로 추가" }));
    expect(await screen.findByRole("checkbox", { name: "Board 99 · team #3" })).toBeChecked();
  });
  it("does not proceed when re-verification returns a different board ID", async () => {
    const gateway = api(); gateway.resolveProjectCandidate = async () => candidate(99);
    render(<Harness gateway={gateway} />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Board 0 · team #3" }));
    fireEvent.click(screen.getByRole("button", { name: "다음" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("변경");
    expect(screen.getByLabelText("step")).toHaveTextContent("repositories");
  });
  it("keeps a permission failure distinct from an empty catalog", async () => {
    const gateway = api(); gateway.listProjectCandidates = async () => { throw new Error("보드 조회 권한이 없어요."); };
    render(<Harness gateway={gateway} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("권한");
    expect(screen.queryByText("선택할 보드가 없어요.")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "다음" })).toBeDisabled();
  });
});
