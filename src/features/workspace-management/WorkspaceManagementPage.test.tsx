import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeWorkspaceManagementGateway, managementDefinition, managementSource } from "@/test/FakeWorkspaceManagementGateway";
import type { ManagedWorkspaceRead } from "./model";
import { WorkspaceManagementPage } from "./WorkspaceManagementPage";

afterEach(cleanup);
describe("WorkspaceManagementPage", () => {
  it("confirms a source replacement and disconnects locally without saving GitHub data",async()=>{
    const api=new FakeWorkspaceManagementGateway(),user=userEvent.setup();render(<WorkspaceManagementPage gateway={api}/>);
    await user.click(await screen.findByRole("button",{name:managementDefinition.name}));
    await user.click(await screen.findByRole("button",{name:"워크스페이스 메뉴"}));await user.click(screen.getByRole("menuitem",{name:"설정 저장소 변경"}));
    await user.click(await screen.findByRole("button",{name:managementSource.fullName}));
    expect(api.calls.filter(call=>call.action==="previewReplacement")).toHaveLength(1);
    expect(api.calls.filter(call=>call.action==="confirm")).toHaveLength(0);
    await user.click(await screen.findByRole("button",{name:"변경"}));
    await waitFor(()=>expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await user.click(screen.getByRole("button",{name:"워크스페이스 메뉴"}));await user.click(screen.getByRole("menuitem",{name:"연결 해제"}));
    expect(api.calls.filter(call=>call.action==="disconnect")).toHaveLength(0);
    const confirmation=await screen.findByRole("dialog");await user.click(within(confirmation).getByRole("button",{name:"연결 해제"}));
    expect(await screen.findByText("등록된 워크스페이스가 없어요.")).toBeInTheDocument();
    expect(api.calls.filter(call=>call.action==="disconnect")).toHaveLength(1);expect(api.calls.filter(call=>call.action==="applyChange")).toHaveLength(0);
  });
  it("shows the real list and reads a selected workspace without repeated render requests", async () => {
    const gateway = new FakeWorkspaceManagementGateway();
    const user = userEvent.setup();
    const ui = render(<WorkspaceManagementPage gateway={gateway} />);
    await user.click(await screen.findByRole("button", { name: "Example workspace" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Example workspace" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "연결된 저장소" })).toBeVisible();
    expect(screen.getByText("문서")).toBeVisible();
    expect(screen.queryByRole("button", { name: "저장소에서 가져오기" })).not.toBeInTheDocument();
    ui.rerender(<WorkspaceManagementPage gateway={gateway} />);
    expect(gateway.calls.filter(call => call.action === "read")).toHaveLength(1);
    expect(gateway.calls.filter(call => call.action === "workspaces")).toHaveLength(1);
  });

  it("refreshes only the selected workspace and distinguishes stale information", async () => {
    const gateway = new FakeWorkspaceManagementGateway();
    const user = userEvent.setup();
    render(<WorkspaceManagementPage gateway={gateway} />);
    await user.click(await screen.findByRole("button", { name: "Example workspace" }));
    await screen.findByRole("heading", { level: 1, name: "Example workspace" });
    if (gateway.readResult.status !== "live") throw new Error("fixture must be live");
    gateway.readResult = { status: "stale", detail: gateway.readResult.detail, error: { code: "github_network_error", message: "네트워크를 확인해 주세요.", recovery: "retry", details: {} } };
    await user.click(screen.getByRole("button", { name: "새로고침" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("네트워크를 확인해 주세요.");
    expect(screen.getByText("마지막 확인한 정보예요.")).toBeVisible();
    expect(screen.getByRole("heading", { level: 1, name: "Example workspace" })).toBeVisible();
    expect(gateway.calls.filter(call => call.action === "read")).toHaveLength(2);
    expect(gateway.calls.filter(call => call.action === "workspaces")).toHaveLength(1);
  });

  it("does not turn a list failure into an empty workspace list", async () => {
    const gateway = new FakeWorkspaceManagementGateway();
    gateway.listWorkspaces = async () => { throw { message: "워크스페이스를 읽지 못했어요." }; };
    render(<WorkspaceManagementPage gateway={gateway} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("워크스페이스를 읽지 못했어요.");
    expect(screen.queryByText("등록된 워크스페이스가 없어요.")).not.toBeInTheDocument();
  });

  it("ignores a late detail response after returning to the list", async () => {
    const gateway = new FakeWorkspaceManagementGateway();
    let resolve!: (result: ManagedWorkspaceRead) => void;
    gateway.readImplementation = () => new Promise(done => { resolve = done; });
    const user = userEvent.setup();
    render(<WorkspaceManagementPage gateway={gateway} />);
    await user.click(await screen.findByRole("button", { name: "Example workspace" }));
    await user.click(screen.getByRole("button", { name: "Workspaces" }));
    await act(async () => resolve({ status: "unavailable", source: managementSource, error: { code: "github_permission_denied", message: "이전 요청의 오류", recovery: null, details: {} } }));
    expect(screen.getByRole("heading", { level: 1, name: "Workspaces" })).toBeVisible();
    expect(screen.queryByText("이전 요청의 오류")).not.toBeInTheDocument();
  });

  it("registers from the list then reloads it without changing the active work context", async () => {
    const gateway = new FakeWorkspaceManagementGateway();
    gateway.workspaces = { workspaces: [], legacyError: null };
    const user = userEvent.setup();
    const onRegistrationChange = vi.fn();
    render(<WorkspaceManagementPage gateway={gateway} onRegistrationChange={onRegistrationChange} />);
    await screen.findByText("등록된 워크스페이스가 없어요.");
    await user.click(screen.getByRole("button", { name: "저장소에서 가져오기" }));
    await user.click(await screen.findByRole("button", { name: managementSource.fullName }));
    await user.click(await screen.findByRole("button", { name: "등록" }));
    expect(await screen.findByRole("button", { name: managementDefinition.name })).toBeVisible();
    await waitFor(() => expect(gateway.calls.filter(call => call.action === "workspaces")).toHaveLength(2));
    expect(onRegistrationChange).toHaveBeenCalledTimes(1);
  });
  it("retries document preparation without registering or saving again",async()=>{
    const gateway=new FakeWorkspaceManagementGateway();let fail=true,attempts=0;
    gateway.prepareDocuments=async()=>{attempts++;if(fail)throw new Error("네트워크 오류");};
    const ready=vi.fn(),user=userEvent.setup();render(<WorkspaceManagementPage gateway={gateway} onRegistrationChange={ready}/>);
    await user.click(await screen.findByRole("button",{name:"저장소에서 가져오기"}));
    await user.click(await screen.findByRole("button",{name:managementSource.fullName}));
    await user.click(await screen.findByRole("button",{name:"등록"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("등록은 완료됐지만");expect(ready).not.toHaveBeenCalled();
    fail=false;await user.click(screen.getByRole("button",{name:"다시 시도"}));
    expect(await screen.findByText("연결했어요.")).toBeInTheDocument();expect(attempts).toBe(2);
    expect(gateway.calls.filter(call=>call.action==="confirm")).toHaveLength(1);
    expect(gateway.calls.filter(call=>call.action==="applyChange")).toHaveLength(0);
  });
});
