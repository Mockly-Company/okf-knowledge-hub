import { MemoryRouter, Route, Routes } from "react-router-dom";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActiveProjectProvider } from "@/features/active-project/ActiveProjectProvider";
import * as imageCompression from "@/features/realtime/imageCompression";
import { RealtimeHubProvider } from "@/features/realtime/RealtimeHubProvider";
import { WorkspaceConnectionProvider } from "@/features/workspace-connection/WorkspaceConnectionProvider";
import { FakeDocsRepositoryGateway } from "@/test/FakeDocsRepositoryGateway";
import { FakeProjectBoardGateway } from "@/test/FakeProjectBoardGateway";
import { FakeRealtimeHubGateway } from "@/test/FakeRealtimeHubGateway";
import { FakeWorkspaceConnectionGateway } from "@/test/FakeWorkspaceConnectionGateway";
import { TestQueryProvider } from "@/test/queryTestUtils";
import { ChatPage } from "./ChatPage";
import { StandaloneChatWindowPage } from "./StandaloneChatWindowPage";

afterEach(cleanup);

describe("ChatPage", () => {
  it("guides users to external settings when Cloudflare hub is unconfigured", async () => {
    const realtimeGateway = new FakeRealtimeHubGateway();
    render(
      <TestQueryProvider>
        <MemoryRouter>
          <WorkspaceConnectionProvider
            gateway={FakeWorkspaceConnectionGateway.connected()}
          >
            <RealtimeHubProvider gateway={realtimeGateway}>
              <ChatPage />
            </RealtimeHubProvider>
          </WorkspaceConnectionProvider>
        </MemoryRouter>
      </TestQueryProvider>,
    );

    expect(
      await screen.findByText("Cloudflare 실시간 허브 연결이 필요합니다"),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "외부 연결 설정" }),
    ).toHaveAttribute("href", "/settings?category=external");
  });

  it("loads workspace chat history, marks latest read, and sends messages", async () => {
    const user = userEvent.setup();
    const docsGateway = new FakeDocsRepositoryGateway();
    docsGateway.workspaces = [
      {
        id: "ws-alpha",
        title: "Alpha Workspace",
        project: null,
        docsRepository: {
          repositoryId: "repo-1",
          fullName: "Mockly-Company/alpha-docs",
        },
      },
    ];
    docsGateway.activeWorkspaceId = "ws-alpha";

    const realtimeGateway = FakeRealtimeHubGateway.connected();
    realtimeGateway.chatByWorkspace.set("ws-alpha", [
      {
        id: "m-1",
        workspaceId: "ws-alpha",
        installationId: 1001,
        authorId: 99,
        authorLogin: "donggeun",
        authorAvatarUrl: "",
        body: "PR 리뷰 준비됐습니다",
        createdAt: "2026-11-30T12:00:00Z",
      },
    ]);

    render(
      <TestQueryProvider>
        <MemoryRouter>
          <WorkspaceConnectionProvider
            gateway={FakeWorkspaceConnectionGateway.connected()}
          >
            <ActiveProjectProvider
              projectGateway={FakeProjectBoardGateway.empty()}
              docsRepositoryGateway={docsGateway}
            >
              <RealtimeHubProvider gateway={realtimeGateway}>
                <ChatPage />
              </RealtimeHubProvider>
            </ActiveProjectProvider>
          </WorkspaceConnectionProvider>
        </MemoryRouter>
      </TestQueryProvider>,
    );

    expect(await screen.findByText("PR 리뷰 준비됐습니다")).toBeVisible();
    await waitFor(() =>
      expect(
        realtimeGateway.calls.some(
          (call) => call.method === "markChatRead",
        ),
      ).toBe(true),
    );

    const textarea = screen.getByLabelText("팀 채팅 메시지 입력");
    await user.type(textarea, "바로 확인해볼게요!{Enter}");

    expect(await screen.findByText("바로 확인해볼게요!")).toBeVisible();
    expect(
      realtimeGateway.calls.some(
        (call) => call.method === "sendChatMessage",
      ),
    ).toBe(true);
  });

  it("displays the matching shared workspace alias in the chat page title", async () => {
    const docsGateway = new FakeDocsRepositoryGateway();
    docsGateway.workspaces = [
      {
        id: "PVT_101",
        title: "OkHub Board",
        project: {
          id: "PVT_101",
          owner: "Mockly-Company",
          number: 5,
          title: "OkHub Board",
          scope: "organization",
        },
        docsRepository: {
          repositoryId: "R_hub",
          fullName: "Mockly-Company/hub-knowledge",
        },
      },
    ];
    docsGateway.activeWorkspaceId = "PVT_101";

    const realtimeGateway = FakeRealtimeHubGateway.connected();
    realtimeGateway.sharedWorkspaces = [
      {
        workspaceId: "preset-shared-1",
        installationId: 1001,
        baseRepositoryId: "R_hub",
        baseRepositoryFullName: "Mockly-Company/hub-knowledge",
        name: "OkHub 정식",
        docsRepositoryId: "R_hub",
        docsRepositoryFullName: "Mockly-Company/hub-knowledge",
        projectId: "PVT_101",
        projectOwner: "Mockly-Company",
        projectNumber: 5,
        projectTitle: "OkHub Board",
        projectScope: "organization",
        updatedByLogin: "alice",
        updatedAt: "2026-11-30T11:00:00Z",
      },
    ];

    render(
      <TestQueryProvider>
        <MemoryRouter>
          <WorkspaceConnectionProvider
            gateway={FakeWorkspaceConnectionGateway.connected()}
          >
            <ActiveProjectProvider
              projectGateway={FakeProjectBoardGateway.empty()}
              docsRepositoryGateway={docsGateway}
            >
              <RealtimeHubProvider gateway={realtimeGateway}>
                <ChatPage />
              </RealtimeHubProvider>
            </ActiveProjectProvider>
          </WorkspaceConnectionProvider>
        </MemoryRouter>
      </TestQueryProvider>,
    );

    expect(
      await screen.findByRole("heading", { name: "팀 채팅" }),
    ).toBeVisible();
  });

  it("supports member presence, @mention autocomplete, typing indicator, edit/delete, and pop-out window", async () => {
    const user = userEvent.setup();
    const docsGateway = new FakeDocsRepositoryGateway();
    docsGateway.workspaces = [
      {
        id: "ws-alpha",
        title: "Alpha Workspace",
        project: null,
        docsRepository: {
          repositoryId: "repo-1",
          fullName: "Mockly-Company/alpha-docs",
        },
      },
    ];
    docsGateway.activeWorkspaceId = "ws-alpha";

    const projectGateway = FakeProjectBoardGateway.empty();
    projectGateway.getWorkspaceTeamAssignees = async () => ({
      viewerLogin: "hyeeun",
      docsRepositoryFullName: "Mockly-Company/alpha-docs",
      canWriteDocsRepository: true,
      members: [
        { login: "hyeeun", name: "Hyeeun", avatarUrl: "" },
        { login: "donggeun", name: "Donggeun", avatarUrl: "" },
        { login: "alice", name: "Alice", avatarUrl: "" },
      ],
      assignees: {
        planning: ["alice"],
        design: [],
        frontend: ["donggeun"],
        backend: ["hyeeun"],
      },
      staleLogins: [],
      memberFetchFailed: false,
      fetchedAt: null,
    });

    const realtimeGateway = FakeRealtimeHubGateway.connected();
    realtimeGateway.onlineUsers = [
      { userId: 99, login: "donggeun", avatarUrl: "" },
    ];
    realtimeGateway.cachedChatByWorkspace.set("ws-alpha", [
      {
        id: "m-local-1",
        workspaceId: "ws-alpha",
        installationId: 1001,
        authorId: 99,
        authorLogin: "donggeun",
        authorAvatarUrl: "",
        body: "로컬 캐시 메시지",
        createdAt: "2026-12-01T09:00:00Z",
      },
    ]);

    render(
      <TestQueryProvider>
        <MemoryRouter>
          <WorkspaceConnectionProvider
            gateway={FakeWorkspaceConnectionGateway.connected()}
          >
            <ActiveProjectProvider
              projectGateway={projectGateway}
              docsRepositoryGateway={docsGateway}
            >
              <RealtimeHubProvider gateway={realtimeGateway}>
                <ChatPage projectBoardGateway={projectGateway} />
              </RealtimeHubProvider>
            </ActiveProjectProvider>
          </WorkspaceConnectionProvider>
        </MemoryRouter>
      </TestQueryProvider>,
    );

    expect(await screen.findByText("로컬 캐시 메시지")).toBeVisible();
    const roster = screen.getByRole("complementary", { name: "팀원 목록" });
    expect(within(roster).getByRole("group", { name: "온라인" })).toBeVisible();
    expect(within(roster).getByRole("group", { name: "오프라인" })).toBeVisible();

    act(() => {
      realtimeGateway.emitTyping({
        workspaceId: "ws-alpha",
        userId: 99,
        login: "donggeun",
        isTyping: true,
      });
    });
    expect(await screen.findByText("donggeun님이 입력 중...")).toBeVisible();

    const textarea = screen.getByLabelText("팀 채팅 메시지 입력");
    await user.type(textarea, "확인 부탁 @do");
    expect(
      await screen.findByRole("listbox", { name: "멘션 자동완성" }),
    ).toBeVisible();
    await user.keyboard("{Enter}");
    expect(textarea).toHaveValue("확인 부탁 @donggeun ");

    await user.type(textarea, "해요{Enter}");
    const messageLog = screen.getByRole("log", { name: "팀 채팅 메시지 목록" });
    expect(
      await within(messageLog).findByText("@donggeun", { selector: "span" }),
    ).toBeVisible();

    // 자신의 메시지 수정
    await user.click(screen.getByRole("button", { name: "메시지 수정" }));
    const editInput = screen.getByLabelText("메시지 수정 입력");
    await user.clear(editInput);
    await user.type(editInput, "수정된 메시지입니다");
    await user.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByText("수정된 메시지입니다")).toBeVisible();
    expect(screen.getByText(/\(수정됨\)/)).toBeVisible();

    // 자신의 메시지 삭제
    await user.click(screen.getByRole("button", { name: "메시지 삭제" }));
    expect(await screen.findByText("삭제된 메시지입니다.")).toBeVisible();

    // 새 창 열기 호출
    await user.click(screen.getByRole("button", { name: "새 창으로 열기" }));
    expect(
      realtimeGateway.calls.some((c) => c.method === "openChatWindow"),
    ).toBe(true);
  });

  it("renders standalone chat window with always-on-top toggle", async () => {
    const user = userEvent.setup();
    const realtimeGateway = FakeRealtimeHubGateway.connected();
    realtimeGateway.chatByWorkspace.set("ws-alpha", [
      {
        id: "m-stand-1",
        workspaceId: "ws-alpha",
        installationId: 1001,
        authorId: 99,
        authorLogin: "donggeun",
        authorAvatarUrl: "",
        body: "팝아웃 창 확인",
        createdAt: "2026-12-01T10:00:00Z",
      },
    ]);

    render(
      <TestQueryProvider>
        <MemoryRouter
          initialEntries={["/chat-window?workspaceId=ws-alpha&title=OkHub"]}
        >
          <WorkspaceConnectionProvider
            gateway={FakeWorkspaceConnectionGateway.connected()}
          >
            <RealtimeHubProvider gateway={realtimeGateway}>
              <Routes>
                <Route
                  path="/chat-window"
                  element={<StandaloneChatWindowPage />}
                />
              </Routes>
            </RealtimeHubProvider>
          </WorkspaceConnectionProvider>
        </MemoryRouter>
      </TestQueryProvider>,
    );

    expect(
      await screen.findByRole("heading", { name: "팀 채팅" }),
    ).toBeVisible();
    expect(await screen.findByText("팝아웃 창 확인")).toBeVisible();
    expect(screen.queryByRole("button", { name: "새 창으로 열기" })).toBeNull();

    const pinButton = screen.getByRole("button", { name: "항상 위 고정" });
    await user.click(pinButton);
    expect(realtimeGateway.alwaysOnTop).toBe(true);
    expect(pinButton).toHaveAttribute("aria-pressed", "true");
  });

  it("compresses attached images to WebP, sends image-only messages, and previews lightbox", async () => {
    const user = userEvent.setup();
    const compressSpy = vi
      .spyOn(imageCompression, "compressImageToWebp")
      .mockResolvedValueOnce({
        bytesBase64: "UklGRhIAAABXRUJQVlA4TAYAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
        mimeType: "image/webp",
        width: 640,
        height: 480,
        sizeBytes: 2048,
        previewUrl:
          "data:image/webp;base64,UklGRhIAAABXRUJQVlA4TAYAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
      });

    const docsGateway = new FakeDocsRepositoryGateway();
    docsGateway.workspaces = [
      {
        id: "ws-alpha",
        title: "Alpha Workspace",
        project: null,
        docsRepository: {
          repositoryId: "repo-1",
          fullName: "Mockly-Company/alpha-docs",
        },
      },
    ];
    docsGateway.activeWorkspaceId = "ws-alpha";

    const realtimeGateway = FakeRealtimeHubGateway.connected();
    render(
      <TestQueryProvider>
        <MemoryRouter>
          <WorkspaceConnectionProvider
            gateway={FakeWorkspaceConnectionGateway.connected()}
          >
            <ActiveProjectProvider
              projectGateway={FakeProjectBoardGateway.empty()}
              docsRepositoryGateway={docsGateway}
            >
              <RealtimeHubProvider gateway={realtimeGateway}>
                <ChatPage />
              </RealtimeHubProvider>
            </ActiveProjectProvider>
          </WorkspaceConnectionProvider>
        </MemoryRouter>
      </TestQueryProvider>,
    );

    const fileInput = await screen.findByLabelText("이미지 파일 선택");
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
      type: "image/png",
    });
    await user.upload(fileInput, pngFile);

    expect(compressSpy).toHaveBeenCalledWith(pngFile, 0.9);
    expect(await screen.findByText("2KB · WebP")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "전송" }));

    await waitFor(() =>
      expect(
        realtimeGateway.calls.some((call) => call.method === "uploadChatImage"),
      ).toBe(true),
    );
    const renderedImg = await screen.findByAltText("채팅 첨부 이미지");
    expect(renderedImg).toBeVisible();

    await user.click(renderedImg);
    expect(
      await screen.findByRole("dialog", { name: "이미지 확대 보기" }),
    ).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "이미지 확대 보기" })).toBeNull(),
    );

    compressSpy.mockRestore();
  });

  it("lazy-loads image attachments only when entering the viewport", async () => {
    const originalObserver = globalThis.IntersectionObserver;
    let observerCallback:
      | ((entries: Array<{ isIntersecting: boolean }>) => void)
      | null = null;

    class MockIntersectionObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        observerCallback = cb;
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }

    globalThis.IntersectionObserver =
      MockIntersectionObserver as unknown as typeof IntersectionObserver;

    try {
      const docsGateway = new FakeDocsRepositoryGateway();
      docsGateway.workspaces = [
        {
          id: "ws-alpha",
          title: "Alpha Workspace",
          project: null,
          docsRepository: {
            repositoryId: "repo-1",
            fullName: "Mockly-Company/alpha-docs",
          },
        },
      ];
      docsGateway.activeWorkspaceId = "ws-alpha";

      const realtimeGateway = FakeRealtimeHubGateway.connected();
      realtimeGateway.chatByWorkspace.set("ws-alpha", [
        {
          id: "m-lazy-1",
          workspaceId: "ws-alpha",
          installationId: 1001,
          authorId: 99,
          authorLogin: "donggeun",
          authorAvatarUrl: "",
          body: "스크린샷 첨부",
          createdAt: "2026-12-01T11:00:00Z",
          attachments: [
            {
              id: "att-lazy-1",
              mimeType: "image/webp",
              width: 800,
              height: 600,
              sizeBytes: 1234,
            },
          ],
        },
      ]);

      render(
        <TestQueryProvider>
          <MemoryRouter>
            <WorkspaceConnectionProvider
              gateway={FakeWorkspaceConnectionGateway.connected()}
            >
              <ActiveProjectProvider
                projectGateway={FakeProjectBoardGateway.empty()}
                docsRepositoryGateway={docsGateway}
              >
                <RealtimeHubProvider gateway={realtimeGateway}>
                  <ChatPage />
                </RealtimeHubProvider>
              </ActiveProjectProvider>
            </WorkspaceConnectionProvider>
          </MemoryRouter>
        </TestQueryProvider>,
      );

      expect(await screen.findByText("스크린샷 첨부")).toBeVisible();
      expect(
        realtimeGateway.calls.some(
          (call) => call.method === "getChatImageDataUrl",
        ),
      ).toBe(false);

      act(() => {
        observerCallback?.([{ isIntersecting: true }]);
      });

      await waitFor(() =>
        expect(
          realtimeGateway.calls.some(
            (call) => call.method === "getChatImageDataUrl",
          ),
        ).toBe(true),
      );
      expect(await screen.findByAltText("채팅 첨부 이미지")).toBeVisible();
    } finally {
      globalThis.IntersectionObserver = originalObserver;
    }
  });
});
