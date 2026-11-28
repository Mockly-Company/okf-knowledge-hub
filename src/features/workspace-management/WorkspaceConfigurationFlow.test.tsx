import { useEffect } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { FakeWorkspaceManagementGateway, managementDefinition, managementSource } from "@/test/FakeWorkspaceManagementGateway";
import { WorkspaceConfigurationFlow } from "./WorkspaceConfigurationFlow";
import { useWorkspaceEditor } from "./useWorkspaceEditor";
afterEach(cleanup);
function Harness({ gateway }: { gateway: FakeWorkspaceManagementGateway }) {
  const editor = useWorkspaceEditor(gateway, "A");
  useEffect(() => { void editor.begin({ mode: "existing", workspaceId: managementDefinition.id }); }, [editor.begin]);
  return editor.state ? <WorkspaceConfigurationFlow editor={editor} gateway={gateway} authorityKey="A" onCancel={() => void editor.cancel()} onReview={() => {}} /> : null;
}
function setup() {
  const gateway = new FakeWorkspaceManagementGateway();
  gateway.folderPages.set(`${managementSource.repositoryId}:.:`, { repository: { id: managementSource.repositoryId, full_name: managementSource.fullName }, parent: ".", commit: "a".repeat(40), nodes: [{ path: "docs", name: "docs" }], hasMore: false, continuation: null, truncated: false, recursiveFallback: false });
  gateway.projectPage = { items: [{ id: "P1", owner: "example-team", number: 3, title: "제품 보드", scope: "organization" }], hasMore: false, continuation: null, truncated: false };
  return gateway;
}
describe("WorkspaceConfigurationFlow", () => {
  it("all_intermediate_actions_are_next and back_preserves_every_selection", async () => {
    render(<Harness gateway={setup()} />);
    await screen.findByRole("checkbox", { name: managementSource.fullName });
    fireEvent.click(screen.getByRole("button", { name: "다음" }));
    await screen.findByRole("heading", { level: 1, name: "저장소 용도" });
    await screen.findByRole("checkbox", { name: "docs" });
    await waitFor(() => expect(screen.getByRole("button", { name: "다음" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "다음" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "제품 보드 · example-team #3" }));
    fireEvent.click(screen.getByRole("button", { name: "제품 보드 기본으로 설정" }));
    fireEvent.click(screen.getByRole("button", { name: "다음" }));
    await screen.findByRole("heading", { level: 1, name: "확인" });
    expect(screen.getByRole("button", { name: "저장" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "다음" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "이전" }));
    expect(await screen.findByRole("checkbox", { name: "제품 보드 · example-team #3" })).toBeChecked();
    expect(screen.getByText("기본", { exact: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "이전" }));
    expect(await screen.findByRole("checkbox", { name: "문서" })).toBeChecked();
  });
  it("keeps the current selection when server synchronization fails", async () => {
    const gateway = setup();
    gateway.updateEdit = async () => { throw new Error("편집 세션을 확인하지 못했어요."); };
    render(<Harness gateway={gateway} />);
    await screen.findByRole("checkbox", { name: managementSource.fullName });
    fireEvent.click(screen.getByRole("button", { name: "다음" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("세션");
    expect(screen.getByRole("checkbox", { name: managementSource.fullName })).toBeChecked();
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("저장소 선택"));
  });
});
