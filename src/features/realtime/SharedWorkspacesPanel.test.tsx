import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceConnectionProvider } from "@/features/workspace-connection/WorkspaceConnectionProvider";
import { FakeRealtimeHubGateway } from "@/test/FakeRealtimeHubGateway";
import { FakeWorkspaceConnectionGateway } from "@/test/FakeWorkspaceConnectionGateway";
import { TestQueryProvider } from "@/test/queryTestUtils";
import { RealtimeHubProvider } from "./RealtimeHubProvider";
import { SharedWorkspacesPanel } from "./SharedWorkspacesPanel";

afterEach(cleanup);

describe("SharedWorkspacesPanel", () => {
  it("lists unregistered team workspaces and triggers import with base repository source", async () => {
    const user = userEvent.setup();
    const realtimeGateway = FakeRealtimeHubGateway.connected();
    realtimeGateway.sharedWorkspaces = [
      {
        workspaceId: "ws-already",
        installationId: 1001,
        baseRepositoryId: "repo-1",
        baseRepositoryFullName: "Mockly-Company/already",
        name: "이미 등록된 워크스페이스",
        docsRepositoryFullName: "Mockly-Company/already",
        projectTitle: null,
        updatedByLogin: "alice",
        updatedAt: "2026-11-30T10:00:00Z",
      },
      {
        workspaceId: "ws-shared",
        installationId: 1001,
        baseRepositoryId: "repo-2",
        baseRepositoryFullName: "Mockly-Company/shared-docs",
        name: "팀 공유 워크스페이스",
        docsRepositoryFullName: "Mockly-Company/shared-docs",
        projectTitle: "공유 보드",
        updatedByLogin: "donggeun",
        updatedAt: "2026-11-30T11:00:00Z",
      },
    ];
    const onImport = vi.fn();

    render(
      <TestQueryProvider>
        <WorkspaceConnectionProvider
          gateway={FakeWorkspaceConnectionGateway.connected()}
        >
          <RealtimeHubProvider gateway={realtimeGateway}>
            <SharedWorkspacesPanel
              registeredWorkspaceIds={new Set(["ws-already"])}
              onImport={onImport}
            />
          </RealtimeHubProvider>
        </WorkspaceConnectionProvider>
      </TestQueryProvider>,
    );

    expect(await screen.findByText("팀 공유 워크스페이스")).toBeVisible();
    expect(screen.queryByText("이미 등록된 워크스페이스")).toBeNull();

    await user.click(screen.getByRole("button", { name: "가져오기" }));
    await waitFor(() =>
      expect(onImport).toHaveBeenCalledWith({
        repositoryId: "repo-2",
        fullName: "Mockly-Company/shared-docs",
      }),
    );
  });
});
