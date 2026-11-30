import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActiveProjectProvider } from "@/features/active-project/ActiveProjectProvider";
import { DocumentsProvider } from "@/features/documents/DocumentsProvider";
import { WorkspaceConnectionProvider } from "@/features/workspace-connection/WorkspaceConnectionProvider";
import { FakeDocsRepositoryGateway } from "@/test/FakeDocsRepositoryGateway";
import { FakeDocumentsGateway } from "@/test/FakeDocumentsGateway";
import { FakeProjectBoardGateway } from "@/test/FakeProjectBoardGateway";
import { FakeRealtimeHubGateway } from "@/test/FakeRealtimeHubGateway";
import { FakeWorkspaceConnectionGateway } from "@/test/FakeWorkspaceConnectionGateway";
import { TestQueryProvider } from "@/test/queryTestUtils";
import { RealtimeHubProvider } from "./RealtimeHubProvider";
import { SharedWorkspacesPanel } from "./SharedWorkspacesPanel";

beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe("SharedWorkspacesPanel", () => {
  it("lists team workspace combinations with connected badge and falls back to onImport for base-repo presets", async () => {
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
    expect(screen.getByText("이미 등록된 워크스페이스")).toBeVisible();
    expect(screen.getByText("현재 연결됨")).toBeVisible();

    const importButtons = screen.getAllByRole("button", { name: "가져오기" });
    await user.click(importButtons[0]!);
    await waitFor(() =>
      expect(onImport).toHaveBeenCalledWith({
        repositoryId: "repo-2",
        fullName: "Mockly-Company/shared-docs",
      }),
    );
  });

  it("allows publishing a custom-aliased Project + Repo combo, importing it in one click, and deleting it", async () => {
    const user = userEvent.setup();
    const realtimeGateway = FakeRealtimeHubGateway.connected();
    const projectGateway = FakeProjectBoardGateway.empty();
    projectGateway.projectList = [
      {
        id: "PVT_101",
        owner: "Mockly-Company",
        number: 5,
        title: "OkHub Board",
        scope: "organization",
      },
    ];
    const docsGateway = new FakeDocsRepositoryGateway();
    const documentsGateway = new FakeDocumentsGateway();
    const onComboApplied = vi.fn();
    const listRepositories = vi.fn().mockResolvedValue({
      items: [
        {
          id: "R_hub",
          owner: "Mockly-Company",
          name: "hub-knowledge",
          fullName: "Mockly-Company/hub-knowledge",
          defaultBranch: "main",
          isEmpty: false,
        },
        {
          id: "R_test",
          owner: "Mockly-Company",
          name: "okhub-existing-test",
          fullName: "Mockly-Company/okhub-existing-test",
          defaultBranch: "main",
          isEmpty: false,
        },
      ],
      nextCursor: null,
    });

    render(
      <TestQueryProvider>
        <WorkspaceConnectionProvider
          gateway={FakeWorkspaceConnectionGateway.connected()}
        >
          <ActiveProjectProvider
            projectGateway={projectGateway}
            docsRepositoryGateway={docsGateway}
          >
            <DocumentsProvider gateway={documentsGateway}>
              <RealtimeHubProvider gateway={realtimeGateway}>
                <SharedWorkspacesPanel
                  listRepositories={listRepositories}
                  onComboApplied={onComboApplied}
                />
              </RealtimeHubProvider>
            </DocumentsProvider>
          </ActiveProjectProvider>
        </WorkspaceConnectionProvider>
      </TestQueryProvider>,
    );

    await user.click(await screen.findByRole("button", { name: "조합 추가" }));

    await user.type(
      screen.getByLabelText("별칭 / 제목"),
      "OkHub 정식 (hub-knowledge)",
    );
    await waitFor(() =>
      expect(
        screen.getByRole("option", { name: "OkHub Board (Mockly-Company #5)" }),
      ).toBeInTheDocument(),
    );
    await user.selectOptions(screen.getByLabelText("GitHub Project"), "PVT_101");
    await user.selectOptions(screen.getByLabelText("문서 저장소 (Repo)"), "R_hub");
    await user.click(screen.getByRole("button", { name: "조합 등록" }));

    await waitFor(() =>
      expect(
        screen.getByText("OkHub 정식 (hub-knowledge)"),
      ).toBeInTheDocument(),
    );
    const publishCall = realtimeGateway.calls.find(
      (call) => call.method === "publishSharedWorkspace",
    );
    expect(publishCall?.args).toMatchObject({
      name: "OkHub 정식 (hub-knowledge)",
      docsRepositoryId: "R_hub",
      docsRepositoryFullName: "Mockly-Company/hub-knowledge",
      projectId: "PVT_101",
      projectOwner: "Mockly-Company",
      projectNumber: 5,
      projectTitle: "OkHub Board",
      projectScope: "organization",
    });

    await user.click(screen.getByRole("button", { name: "가져오기" }));
    await waitFor(() => expect(onComboApplied).toHaveBeenCalledTimes(1));
    expect(docsGateway.workspaces).toHaveLength(1);
    expect(docsGateway.workspaces[0]).toMatchObject({
      id: "PVT_101",
      docsRepository: {
        repositoryId: "R_hub",
        fullName: "Mockly-Company/hub-knowledge",
      },
    });

    await user.click(screen.getByRole("button", { name: "공유 조합 삭제" }));
    await waitFor(() =>
      expect(
        screen.queryByText("OkHub 정식 (hub-knowledge)"),
      ).not.toBeInTheDocument(),
    );
  });
});
