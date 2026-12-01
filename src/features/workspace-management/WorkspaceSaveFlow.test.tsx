import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeWorkspaceManagementGateway, managementDefinition, managementSource } from "@/test/FakeWorkspaceManagementGateway";
import { WorkspaceManagementPage } from "./WorkspaceManagementPage";
afterEach(cleanup);
function gateway() {
  const api = new FakeWorkspaceManagementGateway();
  api.folderPages.set(`${managementSource.repositoryId}:.:`,{repository:{id:managementSource.repositoryId,full_name:managementSource.fullName},parent:".",commit:"a".repeat(40),nodes:[{path:"docs",name:"docs"}],hasMore:false,continuation:null,truncated:false,recursiveFallback:false});
  return api;
}
async function review() {
  fireEvent.click(await screen.findByRole("button",{name:managementDefinition.name}));
  fireEvent.click(await screen.findByRole("button",{name:`${managementSource.fullName} 편집`}));
  let dialog = await screen.findByRole("dialog",{name:"저장소 편집"});
  await within(dialog).findByRole("checkbox",{name:"docs"});
  fireEvent.click(within(dialog).getByRole("checkbox",{name:"코드"}));
  fireEvent.click(within(dialog).getByRole("button",{name:"적용"}));
  await waitFor(()=>expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole("button",{name:"변경 저장"}));
  dialog = await screen.findByRole("dialog",{name:"변경 내용 확인"});
  return dialog;
}
describe("workspace save flow",()=>{
  it("keeps the reviewed change and sends once after an explicit, freshly prepared retry", async () => {
    const api = gateway();
    const apply = vi.spyOn(api, "applyChange").mockImplementationOnce(async (_previewId, requestId) =>
      ({ status: "retryable_not_started" as const, requestId, message: "GitHub에 연결하지 못했어요. 다시 시도해 주세요." }));
    render(<WorkspaceManagementPage gateway={api}/>);
    const dialog = await review();
    const save = within(dialog).getByRole("button", { name: "저장" });
    fireEvent.click(save);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("다시 시도해 주세요.");
    expect(within(dialog).getByRole("region", { name: "구성 내용" })).toBeVisible();
    expect(within(dialog).queryByRole("button", { name: "결과 확인" })).toBeNull();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(save).toBeEnabled();
    fireEvent.click(save);
    fireEvent.click(save);
    expect(await screen.findByText("저장했어요.")).toBeVisible();
    expect(api.calls.filter(call => call.action === "prepareChange")).toHaveLength(2);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply.mock.calls[1][0]).not.toBe(apply.mock.calls[0][0]);
    expect(apply.mock.calls[1][1]).not.toBe(apply.mock.calls[0][1]);
  });

  it.each(["baseCommit", "baseBranch", "repositoryId", "proposedDigest"] as const)(
    "does not send a retry when the reviewed %s changes",
    async changed => {
      const api = gateway();
      const prepare = api.prepareChange.bind(api);
      const prepareSpy = vi.spyOn(api, "prepareChange").mockImplementation(async (...args) => {
        const preview = await prepare(...args);
        if (prepareSpy.mock.calls.length === 1) return preview;
        if (changed === "repositoryId") return { ...preview, source: { ...preview.source, repositoryId: "R_OTHER" } };
        return { ...preview, [changed]: changed === "baseCommit" ? "b".repeat(40) : changed === "baseBranch" ? "release" : "e".repeat(64) };
      });
      const apply = vi.spyOn(api, "applyChange").mockImplementationOnce(async (_previewId, requestId) =>
        ({ status: "retryable_not_started" as const, requestId, message: "GitHub에 연결하지 못했어요. 다시 시도해 주세요." }));
      render(<WorkspaceManagementPage gateway={api}/>);
      const dialog = await review();
      const save = within(dialog).getByRole("button", { name: "저장" });
      fireEvent.click(save);
      await within(dialog).findByRole("alert");
      fireEvent.click(save);
      expect(await screen.findByRole("button", { name: "최신 내용 확인" })).toBeEnabled();
      expect(screen.queryByRole("dialog", { name: "변경 내용 확인" })).toBeNull();
      expect(apply).toHaveBeenCalledTimes(1);
    },
  );

  it("rechecks unchanged content even when preparation returns the same preview identifier", async () => {
    const api = gateway();
    const prepare = api.prepareChange.bind(api);
    const prepareSpy = vi.spyOn(api, "prepareChange");
    let reviewedId: string | undefined;
    prepareSpy.mockImplementation(async (...args) => {
      const preview = await prepare(...args);
      reviewedId ??= preview.previewId;
      return { ...preview, previewId: reviewedId };
    });
    const apply = vi.spyOn(api, "applyChange")
      .mockImplementationOnce(async (_previewId, requestId) => ({ status: "retryable_not_started", requestId, message: "다시 시도해 주세요." }))
      .mockImplementationOnce(async (_previewId, requestId) => ({ status: "saved", requestId, workspaceId: managementDefinition.id, commit: "c".repeat(40), localRegistrationPending: false, error: null }));
    render(<WorkspaceManagementPage gateway={api}/>);
    const dialog = await review();
    const save = within(dialog).getByRole("button", { name: "저장" });
    fireEvent.click(save);
    await within(dialog).findByRole("alert");
    fireEvent.click(save);
    expect(await screen.findByText("저장했어요.")).toBeVisible();
    expect(prepareSpy).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply.mock.calls[1][1]).not.toBe(apply.mock.calls[0][1]);
  });

  it.each(["denied", "failed"] as const)(
    "does not offer the same save for a %s result even when its message suggests retry",
    async status => {
      const api = gateway();
      const apply = vi.spyOn(api, "applyChange").mockImplementationOnce(async (_previewId, requestId) =>
        ({ status, requestId, message: status === "denied" ? "GitHub의 저장 권한을 확인해 주세요." : "다시 시도해 주세요." }));
      render(<WorkspaceManagementPage gateway={api}/>);
      const dialog = await review();
      fireEvent.click(within(dialog).getByRole("button", { name: "저장" }));
      await screen.findByText(status === "denied" ? "GitHub의 저장 권한을 확인해 주세요. 권한을 확인한 뒤 변경 내용을 다시 검토해 주세요." : "다시 시도해 주세요.");
      expect(screen.queryByRole("dialog", { name: "변경 내용 확인" })).toBeNull();
      expect(apply).toHaveBeenCalledTimes(1);
    },
  );
  it("compares the latest configuration and requires a new reviewed save without merging old intent",async()=>{
    const api=gateway();api.saveScenario="conflict";render(<WorkspaceManagementPage gateway={api}/>);
    let dialog=await review();fireEvent.click(within(dialog).getByRole("button",{name:"저장"}));
    await screen.findByText("다른 변경이 먼저 반영됐어요.");
    if(api.readResult.status!=="live")throw new Error("fixture");
    api.readResult.detail.workspace.provenance.commit="b".repeat(40);api.editDraftFixture.baseCommit="b".repeat(40);
    fireEvent.click(screen.getByRole("button",{name:"최신 내용 확인"}));dialog=await screen.findByRole("dialog",{name:"최신 내용 확인"});
    await waitFor(()=>expect(within(dialog).getByRole("button",{name:"최신 내용으로 편집"})).toBeEnabled());
    expect(api.calls.filter(call=>call.action==="applyChange")).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button",{name:"최신 내용으로 편집"}));
    await waitFor(()=>expect(screen.queryByRole("dialog")).not.toBeInTheDocument());expect(screen.getByText("이전 변경 내용")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button",{name:`${managementSource.fullName} 편집`}));dialog=await screen.findByRole("dialog",{name:"저장소 편집"});
    const code=within(dialog).getByRole("checkbox",{name:"코드"});expect(code).not.toBeChecked();fireEvent.click(code);await within(dialog).findByRole("checkbox",{name:"docs"});
    await waitFor(()=>expect(within(dialog).getByRole("button",{name:"적용"})).toBeEnabled());fireEvent.click(within(dialog).getByRole("button",{name:"적용"}));
    await waitFor(()=>expect(screen.queryByRole("dialog")).not.toBeInTheDocument());api.saveScenario="saved";
    fireEvent.click(screen.getByRole("button",{name:"변경 저장"}));dialog=await screen.findByRole("dialog",{name:"변경 내용 확인"});
    expect(within(dialog).getByRole("region",{name:"저장 후 연결"})).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button",{name:"저장"}));expect(await screen.findByText("저장했어요.")).toBeInTheDocument();expect(api.calls.filter(call=>call.action==="applyChange")).toHaveLength(2);
  });
  it("only saves after final confirmation and refreshes the displayed configuration",async()=>{
    const api = gateway(); render(<WorkspaceManagementPage gateway={api}/>);
    const dialog = await review();
    expect(api.calls.filter(call=>call.action==="applyChange")).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button",{name:"저장"}));
    expect(await screen.findByText("저장했어요.")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("코드",{exact:true})).toBeInTheDocument();
    expect(api.calls.filter(call=>call.action==="applyChange")).toHaveLength(1);
  });
  it("recovers an unknown result after remount without submitting again",async()=>{
    const api = gateway(); api.saveScenario="unknown";
    const first=render(<WorkspaceManagementPage gateway={api}/>);
    const dialog=await review(); fireEvent.click(within(dialog).getByRole("button",{name:"저장"}));
    expect(await within(dialog).findByText("저장 결과를 확인하지 못했어요.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button",{name:"결과 확인"})).toBeEnabled();
    expect(within(dialog).queryByRole("button",{name:"저장"})).toBeNull();
    first.unmount(); render(<WorkspaceManagementPage gateway={api}/>);
    fireEvent.click(await screen.findByRole("button",{name:"결과 확인"}));
    expect(await screen.findByText("저장했어요.")).toBeInTheDocument();
    expect(api.calls.filter(call=>call.action==="applyChange")).toHaveLength(1);
    expect(api.calls.filter(call=>call.action==="resolveChange")).toHaveLength(1);
  });
  it("keeps the draft visible after a conflict and never retries automatically",async()=>{
    const api=gateway(); api.saveScenario="conflict"; render(<WorkspaceManagementPage gateway={api}/>);
    const dialog=await review(); fireEvent.click(within(dialog).getByRole("button",{name:"저장"}));
    expect(await screen.findByText("다른 변경이 먼저 반영됐어요.")).toBeInTheDocument();
    expect(screen.getByText("코드",{exact:true})).toBeInTheDocument();
    expect(api.calls.filter(call=>call.action==="applyChange")).toHaveLength(1);
  });
});
