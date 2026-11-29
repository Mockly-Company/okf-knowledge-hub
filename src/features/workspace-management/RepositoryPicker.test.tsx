import { useMemo, useReducer } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RepositoryPicker } from "./RepositoryPicker";
import { createEditState, workspaceEditReducer, type WorkspaceEditSession } from "./workspace-edit";
import type { RepositoryPage } from "./model";

const repository = (index: number) => ({ id: `R${index}`, owner: "team", name: `repo-${index}`, fullName: `team/repo-${index}`, defaultBranch: "main", isEmpty: false });
afterEach(cleanup);
const session: WorkspaceEditSession = { draftId: "D1", workspaceId: "W1", workspaceName: "Team", mode: "new", source: { repositoryId: "SOURCE", fullName: "team/source" }, baseCommit: "a".repeat(40), baseConfigFingerprint: null, expiresAtUnix: 9999999999, revision: 0, initialDraft: { repositories: [], projects: [], defaultProjectId: null }, draft: { repositories: [], projects: [], defaultProjectId: null } };
function Harness({ list, authority = "A", initial = session }: { list(cursor?: string): Promise<RepositoryPage>; authority?: string; initial?: WorkspaceEditSession }) {
  const [state, dispatch] = useReducer(workspaceEditReducer, initial, value => createEditState(value, authority));
  const gateway = useMemo(() => ({ listRepositories: list }), [list]);
  return <><RepositoryPicker state={state} authorityKey={authority} gateway={gateway} dispatch={dispatch} onNext={() => dispatch({ type: "navigate", draftId: state.session.draftId, step: "purposes" })} /><output aria-label="draft">{JSON.stringify(state.draft)}</output><output aria-label="step">{state.step}</output></>;
}
describe("RepositoryPicker", () => {
  it.each([0, 5, 12])("renders %i accessible repositories without purpose inference", async count => {
    const list = async () => ({ items: Array.from({ length: count }, (_, i) => repository(i)), nextCursor: null });
    render(<Harness list={list} />);
    await waitFor(() => expect(screen.queryByText("불러오는 중…")).not.toBeInTheDocument());
    if (count === 0) expect(screen.getByText("선택할 저장소가 없어요.")).toBeInTheDocument();
    else {
      expect(screen.getAllByRole("checkbox")).toHaveLength(count + 1);
      fireEvent.click(screen.getByRole("checkbox", { name: "team/repo-0" }));
      expect(JSON.parse(screen.getByLabelText("draft").textContent!).repositories[0].uses).toEqual([]);
      expect(screen.getByRole("button", { name: "다음" })).toBeEnabled();
    }
  });
  it("repository_paging_preserves_selection and search only selects matching results", async () => {
    let finish!: (page: RepositoryPage) => void;
    const list = (cursor?: string) => cursor ? new Promise<RepositoryPage>(resolve => { finish = resolve; }) : Promise.resolve({ items: [repository(1)], nextCursor: "page2" });
    render(<Harness list={list} />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "team/repo-1" }));
    await act(async () => finish({ items: [repository(2), repository(3)], nextCursor: null }));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "repo-2" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "검색 결과 전체 선택" }));
    const selected = JSON.parse(screen.getByLabelText("draft").textContent!).repositories;
    expect(selected.map((r: { repository: { id: string } }) => r.repository.id)).toEqual(["R1", "R2"]);
    fireEvent.click(screen.getByRole("button", { name: "다음" }));
    expect(screen.getByLabelText("step")).toHaveTextContent("purposes");
  });
  it("late_catalog_response_is_ignored after account scope changes", async () => {
    let old!: (page: RepositoryPage) => void;
    const oldList = () => new Promise<RepositoryPage>(resolve => { old = resolve; });
    const view = render(<Harness list={oldList} />);
    view.rerender(<Harness list={async () => ({ items: [repository(2)], nextCursor: null })} authority="B" />);
    expect(await screen.findByRole("checkbox", { name: "team/repo-2" })).toBeInTheDocument();
    await act(async () => old({ items: [repository(1)], nextCursor: null }));
    expect(screen.queryByRole("checkbox", { name: "team/repo-1" })).not.toBeInTheDocument();
  });
  it("catalog_failure_is_not_empty and keeps partial results for retry", async () => {
    const list = async (cursor?: string): Promise<RepositoryPage> => {
      if (cursor) throw new Error("권한을 확인해 주세요.");
      return { items: [repository(1)], nextCursor: "page2" };
    };
    render(<Harness list={list} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("권한을 확인해 주세요.");
    expect(screen.getByRole("checkbox", { name: "team/repo-1" })).toBeInTheDocument();
    expect(screen.queryByText("선택할 저장소가 없어요.")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "다음" })).toBeDisabled();
  });
  it("repeated cursors are incomplete and never enable next", async () => {
    render(<Harness list={async () => ({ items: [repository(1)], nextCursor: "same" })} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("끝까지");
    expect(screen.getByRole("button", { name: "다음" })).toBeDisabled();
  });
  it("keeps an inaccessible existing selection visible instead of silently removing it", async () => {
    const initial = structuredClone(session);
    initial.draft.repositories = [{ repository: { id: "OLD", full_name: "team/old" }, uses: ["code"], folderRules: [], codeEntries: [], documentExtra: {} }];
    initial.initialDraft = structuredClone(initial.draft);
    render(<Harness initial={initial} list={async () => ({ items: [], nextCursor: null })} />);
    expect(await screen.findByText("조회할 수 없음")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "team/old" })).toBeChecked();
    expect(screen.getByRole("button", { name: "다음" })).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "team/old" }));
    expect(JSON.parse(screen.getByLabelText("draft").textContent!).repositories).toEqual([]);
  });
  it("retains selection across retry and does not leak a late page after unmount", async () => {
    let attempts = 0;
    const list = async (): Promise<RepositoryPage> => {
      attempts++;
      if (attempts === 1) throw new Error("일시적인 조회 실패");
      return { items: [repository(1)], nextCursor: null };
    };
    const view = render(<Harness list={list} />);
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "다시 시도" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "team/repo-1" }));
    expect(screen.getByRole("checkbox", { name: "team/repo-1" })).toBeChecked();
    view.unmount();
  });
  it("keeps a long full name accessible and removes only the visible selected search results", async () => {
    const long = { ...repository(1), fullName: `team/${"long-name-".repeat(20)}` };
    render(<Harness list={async () => ({ items: [long, repository(2)], nextCursor: null })} />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "검색 결과 전체 선택" }));
    expect(screen.getByTitle(long.fullName)).toHaveTextContent(long.fullName);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "repo-2" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "검색 결과 전체 선택" }));
    expect(JSON.parse(screen.getByLabelText("draft").textContent!).repositories.map((r: { repository: { id: string } }) => r.repository.id)).toEqual(["R1"]);
  });
});
