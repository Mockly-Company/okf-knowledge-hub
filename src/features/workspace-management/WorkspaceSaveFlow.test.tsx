import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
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
    expect(await screen.findByText("저장 결과를 확인하지 못했어요.")).toBeInTheDocument();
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
