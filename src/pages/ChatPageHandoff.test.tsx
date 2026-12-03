import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ActiveProjectProvider } from "@/features/active-project/ActiveProjectProvider";
import type { ChatDraftScope, DraftOperation } from "@/features/realtime/chatWindowDraft";
import { RealtimeHubProvider } from "@/features/realtime/RealtimeHubProvider";
import { WorkspaceConnectionProvider } from "@/features/workspace-connection/WorkspaceConnectionProvider";
import { FakeDocsRepositoryGateway } from "@/test/FakeDocsRepositoryGateway";
import { FakeProjectBoardGateway } from "@/test/FakeProjectBoardGateway";
import { FakeRealtimeHubGateway } from "@/test/FakeRealtimeHubGateway";
import { FakeWorkspaceConnectionGateway } from "@/test/FakeWorkspaceConnectionGateway";
import { TestQueryProvider } from "@/test/queryTestUtils";
import { ChatPage } from "./ChatPage";

afterEach(() => { cleanup(); vi.useRealTimers(); });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function setup(withAttachment = false) {
  const docs = new FakeDocsRepositoryGateway();
  docs.workspaces = [{ id: "ws-alpha", title: "Alpha", project: null, docsRepository: null }];
  docs.activeWorkspaceId = "ws-alpha";
  const accepted = vi.fn<() => boolean | Promise<boolean>>(() => false);
  const cancel = vi.fn<() => boolean | Promise<boolean>>(() => false);
  const abort = vi.fn(async () => undefined);
  const gateway = Object.assign(FakeRealtimeHubGateway.connected(), {
    async chatWindowDraft<T>(_scope: ChatDraftScope, operation: DraftOperation): Promise<T> {
      return (operation.kind === "accepted" ? await accepted() : operation.kind === "cancel" ? await cancel() : null) as T;
    },
    abortChatWindow: abort,
  });
  render(<TestQueryProvider><MemoryRouter initialEntries={["/chat"]}>
    <WorkspaceConnectionProvider gateway={FakeWorkspaceConnectionGateway.connected()}>
      <ActiveProjectProvider projectGateway={FakeProjectBoardGateway.empty()} docsRepositoryGateway={docs}>
        <RealtimeHubProvider gateway={gateway}>
          <Routes>
            <Route path="/chat" element={<ChatPage />} />
            <Route path="/home" element={<p>Dashboard destination</p>} />
          </Routes>
        </RealtimeHubProvider>
      </ActiveProjectProvider>
    </WorkspaceConnectionProvider>
  </MemoryRouter></TestQueryProvider>);
  const input = await screen.findByRole("textbox", { name: "팀 채팅 메시지 입력" });
  await waitFor(() => expect(input).toBeEnabled());
  fireEvent.change(input, { target: { value: "보관할 초안" } });
  if (withAttachment) {
    await userEvent.setup().upload(screen.getByLabelText("첨부할 파일 선택"), new File(["test"], "draft.txt"));
    expect(await screen.findByText("draft.txt")).toBeVisible();
  }
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  return { input, accepted, cancel, abort, gateway, start: () => fireEvent.click(screen.getByRole("button", { name: "새 창으로 열기" })) };
}

const movingText = "초안을 옮기는 중…";
const neverAnswer = () => new Promise<boolean>(() => {});

it("opens a fast handoff without a progress message or cancellation control", async () => {
  const h = await setup();
  h.accepted.mockReturnValue(true);
  h.start();
  await advance(0);
  expect(screen.getByText("Dashboard destination")).toBeVisible();
  expect(screen.queryByText(movingText)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "취소" })).not.toBeInTheDocument();
  expect(h.cancel).not.toHaveBeenCalled();
});

it("shows a cancellation control only after a delay and restores the original input once cancellation wins", async () => {
  const h = await setup(true);
  h.accepted.mockImplementation(neverAnswer);
  h.start();
  await advance(250);
  expect(screen.queryByText(movingText)).not.toBeInTheDocument();
  await advance(350);
  expect(screen.getByText(movingText)).toBeVisible();
  expect(h.input).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "취소" }));
  await advance(0);
  expect(h.cancel).toHaveBeenCalledTimes(1);
  expect(h.abort).toHaveBeenCalledTimes(1);
  expect(h.input).toBeEnabled();
  expect(h.input).toHaveValue("보관할 초안");
  expect(screen.getByText("draft.txt")).toBeVisible();
});

it("closes a matching window that finishes opening only after cancellation", async () => {
  const h = await setup();
  let finishOpening!: () => void;
  const open = vi.spyOn(h.gateway, "openChatWindow").mockImplementation(
    () => new Promise<void>(resolve => { finishOpening = resolve; }),
  );
  h.start();
  await advance(600);
  const transferId = open.mock.calls[0]?.[2];
  fireEvent.click(screen.getByRole("button", { name: "취소" }));
  await advance(0);
  expect(h.abort).toHaveBeenCalledWith("ws-alpha", transferId);
  expect(h.input).toBeEnabled();
  finishOpening();
  await advance(0);
  expect(h.abort).toHaveBeenCalledTimes(2);
  expect(h.abort).toHaveBeenLastCalledWith("ws-alpha", transferId);
  expect(h.input).toHaveValue("보관할 초안");
});

it("does not reopen or close the draft in the original window if the receiver won the race", async () => {
  const h = await setup();
  h.accepted.mockImplementation(neverAnswer);
  h.cancel.mockReturnValue(true);
  h.start();
  await advance(600);
  fireEvent.click(screen.getByRole("button", { name: "취소" }));
  await advance(0);
  expect(screen.getByText("Dashboard destination")).toBeVisible();
  expect(h.input).not.toBeInTheDocument();
  expect(h.abort).not.toHaveBeenCalled();
});

it("times out a stalled confirmation, keeps a single editor while the outcome is unknown, then retries safely", async () => {
  const h = await setup();
  h.accepted.mockImplementation(neverAnswer);
  h.cancel.mockImplementationOnce(neverAnswer).mockReturnValue(false);
  h.start();
  await advance(10_000);
  expect(h.cancel).toHaveBeenCalledTimes(1);
  expect(screen.getByText("초안 이동 상태를 확인하지 못했어요.")).toBeVisible();
  expect(h.input).toBeDisabled();
  expect(h.abort).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "다시 확인" }));
  await advance(0);
  expect(h.cancel).toHaveBeenCalledTimes(2);
  expect(h.abort).toHaveBeenCalledTimes(1);
  expect(h.input).toBeEnabled();
  expect(h.input).toHaveValue("보관할 초안");
});
