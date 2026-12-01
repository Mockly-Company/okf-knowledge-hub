import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { personalDashboardKeys } from "@/features/dashboard/queryKeys";
import { projectBoardKeys } from "@/features/project-board/queryKeys";
import { WorkspaceConnectionProvider } from "@/features/workspace-connection/WorkspaceConnectionProvider";
import { FakeRealtimeHubGateway } from "@/test/FakeRealtimeHubGateway";
import { FakeWorkspaceConnectionGateway } from "@/test/FakeWorkspaceConnectionGateway";
import {
  createTestQueryClient,
  TestQueryProvider,
} from "@/test/queryTestUtils";
import { RealtimeHubProvider, useOptionalRealtimeHub } from "./RealtimeHubProvider";
import { realtimeKeys } from "./queryKeys";

afterEach(cleanup);

function Probe() {
  const realtime = useOptionalRealtimeHub();
  if (!realtime) return null;
  return (
    <div>
      <output aria-label="rt-state">{realtime.status.state}</output>
      <output aria-label="rt-unread">
        {String(realtime.unreadCounts["ws-alpha"] ?? 0)}
      </output>
      <output aria-label="rt-online">
        {realtime.onlineUsers.map((u) => u.login).join(",")}
      </output>
      <output aria-label="rt-typing">
        {(realtime.typingUsersByWorkspace["ws-alpha"] ?? []).join(",")}
      </output>
    </div>
  );
}

describe("RealtimeHubProvider", () => {
  it("invalidates dashboard/board caches and shows toast on incoming PR notification", async () => {
    const user = userEvent.setup();
    const queryClient = createTestQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const realtimeGateway = FakeRealtimeHubGateway.connected();

    render(
      <TestQueryProvider client={queryClient}>
        <WorkspaceConnectionProvider
          gateway={FakeWorkspaceConnectionGateway.connected()}
        >
          <RealtimeHubProvider gateway={realtimeGateway}>
            <Probe />
          </RealtimeHubProvider>
        </WorkspaceConnectionProvider>
      </TestQueryProvider>,
    );

    await waitFor(() =>
      expect(screen.getByLabelText("rt-state")).toHaveTextContent("connected"),
    );

    act(() => {
      realtimeGateway.emitPrNotification({
        id: "notif-1",
        deliveryId: "deliv-1",
        installationId: 1001,
        repositoryId: "repo-1",
        repositoryFullName: "Mockly-Company/alpha-docs",
        prNumber: 42,
        action: "opened",
        title: "docs: 실시간 알림 연동",
        url: "https://github.com/Mockly-Company/alpha-docs/pull/42",
        authorLogin: "donggeun",
        authorAvatarUrl: "",
        isDraft: false,
        createdAt: "2026-11-30T12:00:00Z",
      });
    });

    expect(
      await screen.findByText("[Mockly-Company/alpha-docs] #42 새 PR"),
    ).toBeVisible();
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: personalDashboardKeys.all }),
    );
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: projectBoardKeys.boards }),
    );

    await user.click(screen.getByRole("button", { name: "닫기" }));
    expect(
      screen.queryByText("[Mockly-Company/alpha-docs] #42 새 PR"),
    ).toBeNull();
  });

  it("increments unread count and appends chat cache when another user sends a message", async () => {
    const queryClient = createTestQueryClient();
    const realtimeGateway = FakeRealtimeHubGateway.connected();

    render(
      <TestQueryProvider client={queryClient}>
        <WorkspaceConnectionProvider
          gateway={FakeWorkspaceConnectionGateway.connected()}
        >
          <RealtimeHubProvider gateway={realtimeGateway}>
            <Probe />
          </RealtimeHubProvider>
        </WorkspaceConnectionProvider>
      </TestQueryProvider>,
    );

    await waitFor(() =>
      expect(screen.getByLabelText("rt-state")).toHaveTextContent("connected"),
    );

    act(() => {
      realtimeGateway.emitChatMessage({
        id: "m-1",
        workspaceId: "ws-alpha",
        installationId: 1001,
        authorId: 99,
        authorLogin: "donggeun",
        authorAvatarUrl: "",
        body: "리뷰 부탁드립니다",
        createdAt: "2026-11-30T12:01:00Z",
      });
    });

    await waitFor(() =>
      expect(screen.getByLabelText("rt-unread")).toHaveTextContent("1"),
    );
    expect(
      queryClient.getQueryData<{ messages: Array<{ id: string }> }>(
        realtimeKeys.chat("ws-alpha"),
      )?.messages,
    ).toHaveLength(1);
  });

  it("tracks presence, typing indicator, and live chat update/delete events", async () => {
    const queryClient = createTestQueryClient();
    const realtimeGateway = FakeRealtimeHubGateway.connected();
    const msg = {
      id: "m-edit-1",
      workspaceId: "ws-alpha",
      installationId: 1001,
      authorId: 99,
      authorLogin: "donggeun",
      authorAvatarUrl: "",
      body: "초안 확인 중",
      createdAt: "2026-12-01T10:00:00Z",
    };
    queryClient.setQueryData(realtimeKeys.chat("ws-alpha"), {
      messages: [msg],
      nextBefore: null,
    });

    render(
      <TestQueryProvider client={queryClient}>
        <WorkspaceConnectionProvider
          gateway={FakeWorkspaceConnectionGateway.connected()}
        >
          <RealtimeHubProvider gateway={realtimeGateway}>
            <Probe />
          </RealtimeHubProvider>
        </WorkspaceConnectionProvider>
      </TestQueryProvider>,
    );

    await waitFor(() =>
      expect(screen.getByLabelText("rt-state")).toHaveTextContent("connected"),
    );

    act(() => {
      realtimeGateway.emitPresence([
        { userId: 99, login: "donggeun", avatarUrl: "" },
      ]);
      realtimeGateway.emitTyping({
        workspaceId: "ws-alpha",
        userId: 99,
        login: "donggeun",
        isTyping: true,
      });
    });

    await waitFor(() => {
      expect(screen.getByLabelText("rt-online")).toHaveTextContent("donggeun");
      expect(screen.getByLabelText("rt-typing")).toHaveTextContent("donggeun");
    });

    act(() => {
      realtimeGateway.emitChatUpdated({
        ...msg,
        body: "수정된 초안",
        editedAt: "2026-12-01T10:01:00Z",
      });
    });

    await waitFor(() => {
      const updated = queryClient.getQueryData<{
        messages: Array<{ id: string; body: string; editedAt?: string | null }>;
      }>(realtimeKeys.chat("ws-alpha"))?.messages[0];
      expect(updated?.body).toBe("수정된 초안");
      expect(updated?.editedAt).toBe("2026-12-01T10:01:00Z");
    });

    act(() => {
      realtimeGateway.emitChatDeleted({
        id: "m-edit-1",
        workspaceId: "ws-alpha",
        deletedAt: "2026-12-01T10:02:00Z",
      });
    });

    await waitFor(() => {
      const deleted = queryClient.getQueryData<{
        messages: Array<{ id: string; body: string; deletedAt?: string | null }>;
      }>(realtimeKeys.chat("ws-alpha"))?.messages[0];
      expect(deleted?.body).toBe("삭제된 메시지입니다.");
      expect(deleted?.deletedAt).toBe("2026-12-01T10:02:00Z");
    });
  });
});
