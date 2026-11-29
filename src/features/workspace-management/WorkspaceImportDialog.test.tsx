import { useState } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeWorkspaceManagementGateway, managementPreview, managementSource } from "@/test/FakeWorkspaceManagementGateway";
import type { RegistrationPreview } from "./model";
import { WorkspaceImportDialog } from "./WorkspaceImportDialog";

afterEach(cleanup);
function setup(gateway = new FakeWorkspaceManagementGateway()) {
  const registered = vi.fn();
  function Harness() {
    const [open, setOpen] = useState(true);
    return <WorkspaceImportDialog open={open} onOpenChange={setOpen} gateway={gateway} onRegistered={registered} />;
  }
  render(<Harness />);
  return { gateway, registered, user: userEvent.setup() };
}

describe("WorkspaceImportDialog", () => {
  it("allows the new source after a target change and discards the previous pending lookup", async () => {
    const gateway = new FakeWorkspaceManagementGateway();
    let finishOld!: (preview: RegistrationPreview) => void;
    gateway.previewImplementation = () => new Promise(done => { finishOld = done; });
    const props = {open: true, onOpenChange: vi.fn(), gateway, onRegistered: vi.fn()};
    const view = render(<WorkspaceImportDialog {...props} initialSource={managementSource} />);
    await waitFor(() => expect(gateway.calls.filter(call => call.action === "preview")).toHaveLength(1));
    gateway.previewImplementation = async () => ({...managementPreview, previewId: "new-target"});
    view.rerender(<WorkspaceImportDialog {...props} initialSource={{repositoryId: "R_OTHER", fullName: "example-team/other"}} />);
    expect(await screen.findByRole("button", {name: "등록"})).toBeEnabled();
    await act(async () => finishOld({...managementPreview, previewId: "old-target"}));
    expect(screen.getByRole("button", {name: "등록"})).toBeEnabled();
    expect(gateway.calls).toContainEqual({action: "cancel", input: "old-target"});
    await userEvent.click(screen.getByRole("button", {name: "등록"}));
    expect(gateway.calls.find(call => call.action === "confirm")?.input).toMatchObject({previewId: "new-target"});
  });
  it("can inspect again after closing during a pending lookup and ignores the old result", async () => {
    const gateway = new FakeWorkspaceManagementGateway();
    let finishOld!: (preview: RegistrationPreview) => void;
    gateway.previewImplementation = () => new Promise(done => { finishOld = done; });
    function Harness() {
      const [open, setOpen] = useState(true);
      return <><button onClick={() => setOpen(true)}>다시 열기</button><WorkspaceImportDialog open={open} onOpenChange={setOpen} gateway={gateway} onRegistered={() => {}} /></>;
    }
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByRole("button", {name: managementSource.fullName}));
    await user.click(screen.getByRole("button", {name: "취소"}));
    gateway.previewImplementation = async () => ({...managementPreview, previewId: "new-preview"});
    await user.click(screen.getByRole("button", {name: "다시 열기"}));
    await user.click(await screen.findByRole("button", {name: managementSource.fullName}));
    expect(await screen.findByRole("button", {name: "등록"})).toBeEnabled();
    await act(async () => finishOld({...managementPreview, previewId: "old-preview"}));
    expect(screen.getByRole("button", {name: "등록"})).toBeEnabled();
    expect(gateway.calls).toContainEqual({action: "cancel", input: "old-preview"});
    await user.click(screen.getByRole("button", {name: "등록"}));
    expect(gateway.calls.find(call => call.action === "confirm")?.input).toMatchObject({previewId: "new-preview"});
  });
  it("describes its purpose to assistive technology without adding visible instructions", async () => {
    setup();
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAccessibleDescription("저장소의 워크스페이스 연결 정보를 확인하고 등록합니다.");
    expect(document.getElementById(dialog.getAttribute("aria-describedby")!)).toHaveClass("sr-only");
  });
  it("returns keyboard focus to the opener after cancelling", async () => {
    const gateway = new FakeWorkspaceManagementGateway();
    function Harness() {
      const [open, setOpen] = useState(false);
      return <><button onClick={() => setOpen(true)}>가져오기 열기</button><WorkspaceImportDialog open={open} onOpenChange={setOpen} gateway={gateway} onRegistered={() => {}} /></>;
    }
    const user = userEvent.setup();
    render(<Harness />);
    const opener = screen.getByRole("button", { name: "가져오기 열기" });
    await user.click(opener);
    await screen.findByRole("dialog");
    await user.click(screen.getByRole("button", { name: "취소" }));
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("registers only after showing the verified workspace and explicit confirmation", async () => {
    const { gateway, registered, user } = setup();
    await user.click(await screen.findByRole("button", { name: managementSource.fullName }));
    expect(await screen.findByText("Example workspace")).toBeVisible();
    expect(screen.getByText("문서")).toBeVisible();
    expect(gateway.calls.some(call => call.action === "confirm")).toBe(false);
    await user.click(screen.getByRole("button", { name: "등록" }));
    await waitFor(() => expect(registered).toHaveBeenCalledOnce());
    expect(gateway.calls.find(call => call.action === "confirm")?.input).toEqual({ previewId: "preview-example", confirmation: { accept: true, acknowledgeFork: false } });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("resolves pasted addresses and preserves input when lookup fails", async () => {
    const gateway = new FakeWorkspaceManagementGateway();
    gateway.previewFailure = { message: "저장소에 접근할 수 없어요." };
    const { user } = setup(gateway);
    const input = screen.getByRole("textbox", { name: "저장소 검색 또는 주소" });
    await user.type(input, "https://github.com/example-team/knowledge");
    await user.click(screen.getByRole("button", { name: "확인" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("저장소에 접근할 수 없어요.");
    expect(input).toHaveValue("https://github.com/example-team/knowledge");
    expect(gateway.calls.some(call => call.action === "confirm")).toBe(false);
  });

  it("cancels a preview without registering", async () => {
    const { gateway, registered, user } = setup();
    await user.click(await screen.findByRole("button", { name: managementSource.fullName }));
    await screen.findByText("Example workspace");
    await user.click(screen.getByRole("button", { name: "취소" }));
    await waitFor(() => expect(gateway.calls).toContainEqual({ action: "cancel", input: "preview-example" }));
    expect(registered).not.toHaveBeenCalled();
    expect(gateway.calls.some(call => call.action === "confirm")).toBe(false);
  });

  it("discards and cancels a late preview after the dialog closes", async () => {
    const gateway = new FakeWorkspaceManagementGateway();
    let resolve!: (preview: RegistrationPreview) => void;
    gateway.previewImplementation = () => new Promise(done => { resolve = done; });
    const { registered, user } = setup(gateway);
    await user.click(await screen.findByRole("button", { name: managementSource.fullName }));
    await waitFor(() => expect(gateway.calls.some(call => call.action === "preview")).toBe(true));
    await user.click(screen.getByRole("button", { name: "취소" }));
    await act(async () => resolve(managementPreview));
    await waitFor(() => expect(gateway.calls).toContainEqual({ action: "cancel", input: "preview-example" }));
    expect(registered).not.toHaveBeenCalled();
    expect(screen.queryByText("Example workspace")).not.toBeInTheDocument();
  });

  it("keeps the reviewed information on confirmation failure and requires a new lookup after a conflict", async () => {
    const gateway = new FakeWorkspaceManagementGateway();
    gateway.confirmationFailure = { code: "workspace_changed_since_preview", message: "연결 정보를 다시 확인해 주세요." };
    const { user, registered } = setup(gateway);
    await user.click(await screen.findByRole("button", { name: managementSource.fullName }));
    await user.click(await screen.findByRole("button", { name: "등록" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("연결 정보를 다시 확인해 주세요.");
    expect(screen.getByText("Example workspace")).toBeVisible();
    expect(registered).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "등록" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "다시 확인" }));
    await waitFor(() => expect(gateway.calls.filter(call => call.action === "preview")).toHaveLength(2));
    expect(gateway.calls.filter(call => call.action === "confirm")).toHaveLength(1);
  });

  it("shows fork-specific confirmation only for a fork", async () => {
    const gateway = new FakeWorkspaceManagementGateway();
    gateway.preview = { ...managementPreview, requiresForkConfirmation: true };
    const { user } = setup(gateway);
    await user.click(await screen.findByRole("button", { name: managementSource.fullName }));
    expect(await screen.findByText(/fork된 저장소/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "대상을 확인하고 등록" }));
    await waitFor(() => expect(gateway.calls.find(call => call.action === "confirm")?.input).toEqual({ previewId: "preview-example", confirmation: { accept: true, acknowledgeFork: true } }));
  });
});
