import { act,cleanup,fireEvent,render,screen,waitFor,within } from "@testing-library/react";
import { afterEach,describe,expect,it } from "vitest";
import { FakeWorkspaceManagementGateway,managementDefinition,managementPreview,managementSource } from "@/test/FakeWorkspaceManagementGateway";
import { WorkspaceManagementPage } from "./WorkspaceManagementPage";
afterEach(cleanup);
function gateway() {
  const api=new FakeWorkspaceManagementGateway(); api.workspaces={workspaces:[],legacyError:null};
  api.preview={previewId:null,expiresAtUnix:null,requiresForkConfirmation:false,lookup:{status:"missing",provenance:managementDefinition.provenance}};
  api.folderPages.set(`${managementSource.repositoryId}:.:`,{repository:{id:managementSource.repositoryId,full_name:managementSource.fullName},parent:".",commit:"a".repeat(40),nodes:[{path:"docs",name:"docs"}],hasMore:false,continuation:null,truncated:false,recursiveFallback:false});
  return api;
}
async function inspect() {
  fireEvent.click(await screen.findByRole("button",{name:"저장소에서 가져오기"}));
  const dialog=await screen.findByRole("dialog");
  fireEvent.click(await within(dialog).findByRole("button",{name:managementSource.fullName}));
  return dialog;
}
describe("new workspace configuration",()=>{
  it("imports a concurrently created configuration only after explicit confirmation",async()=>{
    const api=gateway();api.saveScenario="conflict";render(<WorkspaceManagementPage gateway={api}/>);
    const dialog=await inspect();
    fireEvent.change(await within(dialog).findByRole("textbox",{name:"워크스페이스 이름"}),{target:{value:"Team"}});
    fireEvent.click(within(dialog).getByRole("button",{name:"다음"}));
    fireEvent.click(await screen.findByRole("checkbox",{name:managementSource.fullName}));fireEvent.click(screen.getByRole("button",{name:"다음"}));
    fireEvent.click(await screen.findByRole("checkbox",{name:"문서"}));await screen.findByRole("checkbox",{name:"docs"});await waitFor(()=>expect(screen.getByRole("button",{name:"다음"})).toBeEnabled());fireEvent.click(screen.getByRole("button",{name:"다음"}));
    await screen.findByRole("heading",{level:1,name:"프로젝트 보드 선택"});
    await waitFor(()=>expect(screen.getByRole("button",{name:"다음"})).toBeEnabled());fireEvent.click(screen.getByRole("button",{name:"다음"}));
    fireEvent.click(await screen.findByRole("button",{name:"연결"}));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    api.preview=structuredClone(managementPreview);
    fireEvent.click(screen.getByRole("button",{name:"기존 설정 확인"}));
    const existing=await screen.findByRole("dialog");
    expect(await within(existing).findByRole("heading",{name:managementDefinition.name})).toBeInTheDocument();
    expect(api.calls.filter(call=>call.action==="confirm")).toHaveLength(0);
    fireEvent.click(within(existing).getByRole("button",{name:"등록"}));
    expect(await screen.findByRole("heading",{level:1,name:managementDefinition.name})).toBeInTheDocument();
    expect(api.calls.filter(call=>call.action==="applyChange")).toHaveLength(1);
    expect(api.calls.filter(call=>call.action==="confirm")).toHaveLength(1);
  });
  it("cancels a late setup response without opening the wizard",async()=>{
    const api=gateway(), original=api.beginEdit.bind(api);let resolve!:()=>void;
    api.beginEdit=async target=>{await new Promise<void>(done=>{resolve=done;});return original(target);};
    render(<WorkspaceManagementPage gateway={api}/>);const dialog=await inspect();
    fireEvent.change(await within(dialog).findByRole("textbox",{name:"워크스페이스 이름"}),{target:{value:"Team"}});
    fireEvent.click(within(dialog).getByRole("button",{name:"다음"}));
    fireEvent.click(within(dialog).getByRole("button",{name:"취소"}));
    await act(async()=>resolve());
    await waitFor(()=>expect(api.calls.some(call=>call.action==="cancelEdit")).toBe(true));
    expect(screen.queryByRole("heading",{name:"저장소 선택"})).not.toBeInTheDocument();
    expect(api.calls.filter(call=>call.action==="applyChange")).toHaveLength(0);
  });
  it("creates only after selecting purposes, boards and final connection confirmation",async()=>{
    const api=gateway();render(<WorkspaceManagementPage gateway={api}/>);
    const dialog=await inspect();
    fireEvent.change(await within(dialog).findByRole("textbox",{name:"워크스페이스 이름"}),{target:{value:"Product Team"}});
    fireEvent.click(within(dialog).getByRole("button",{name:"다음"}));
    await screen.findByRole("heading",{level:1,name:"저장소 선택"});
    const repository=await screen.findByRole("checkbox",{name:managementSource.fullName});expect(repository).not.toBeChecked();
    fireEvent.click(repository);fireEvent.click(screen.getByRole("button",{name:"다음"}));
    await screen.findByRole("heading",{level:1,name:"저장소 용도"});
    const document=await screen.findByRole("checkbox",{name:"문서"});expect(document).not.toBeChecked();expect(screen.getByRole("checkbox",{name:"코드"})).not.toBeChecked();
    fireEvent.click(document);await screen.findByRole("checkbox",{name:"docs"});
    await waitFor(()=>expect(screen.getByRole("button",{name:"다음"})).toBeEnabled());
    fireEvent.click(screen.getByRole("button",{name:"다음"}));
    await screen.findByRole("heading",{level:1,name:"프로젝트 보드 선택"});
    await waitFor(()=>expect(screen.getByRole("button",{name:"다음"})).toBeEnabled());
    fireEvent.click(screen.getByRole("button",{name:"다음"}));
    await screen.findByRole("heading",{level:1,name:"확인"});
    fireEvent.click(screen.getByRole("button",{name:"이전"}));
    await screen.findByRole("heading",{level:1,name:"프로젝트 보드 선택"});
    fireEvent.click(screen.getByRole("button",{name:"이전"}));
    expect(await screen.findByRole("checkbox",{name:"문서"})).toBeChecked();
    await waitFor(()=>expect(screen.getByRole("button",{name:"다음"})).toBeEnabled());fireEvent.click(screen.getByRole("button",{name:"다음"}));
    await screen.findByRole("heading",{level:1,name:"프로젝트 보드 선택"});
    await waitFor(()=>expect(screen.getByRole("button",{name:"다음"})).toBeEnabled());fireEvent.click(screen.getByRole("button",{name:"다음"}));
    await screen.findByRole("heading",{level:1,name:"확인"});
    expect(api.calls.filter(call=>call.action==="applyChange")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button",{name:"연결"}));
    expect(await screen.findByRole("heading",{level:1,name:"Product Team"})).toBeInTheDocument();
    expect(api.calls.filter(call=>call.action==="applyChange")).toHaveLength(1);
    expect(api.calls.filter(call=>call.action==="confirm")).toHaveLength(0);
    expect(api.calls.filter(call=>call.action==="beginEdit")).toHaveLength(1);
  });
  it.each(["invalid","unavailable","empty_repository"] as const)("does not offer creation for %s",async status=>{
    const api=gateway();
    api.preview.lookup=status==="invalid"?{status,provenance:managementDefinition.provenance,diagnostics:[{path:"workspace",message:"잘못된 설정"}]}:status==="unavailable"?{status,provenance:null,error:{code:"github_permission_denied",message:"권한이 없어요.",recovery:null,details:{}}}:{status,source:managementSource};
    render(<WorkspaceManagementPage gateway={api}/>);const dialog=await inspect();
    await within(dialog).findByRole("alert");
    expect(within(dialog).queryByRole("textbox",{name:"워크스페이스 이름"})).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button",{name:"다음"})).not.toBeInTheDocument();
    expect(api.calls.filter(call=>call.action==="beginEdit")).toHaveLength(0);
  });
});
