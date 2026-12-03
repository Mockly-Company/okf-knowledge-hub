import { MemoryRouter, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ActiveProjectProvider } from "@/features/active-project/ActiveProjectProvider";
import { ChatEmojiPicker } from "@/features/realtime/ChatEmoji";
import { decodeChatWindowDraft, encodeChatWindowDraft, type ChatDraftScope, type DraftOperation } from "@/features/realtime/chatWindowDraft";
import * as imageCompression from "@/features/realtime/imageCompression";
import * as imageClipboard from "@/infrastructure/realtime/copyChatImage";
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
  it("does not allow entering text in a detached window whose draft receipt failed", async () => {
    const gateway = Object.assign(FakeRealtimeHubGateway.connected(), {
      chatWindowDraft: async <T,>(): Promise<T> => null as T,
    });
    render(<TestQueryProvider><MemoryRouter>
      <WorkspaceConnectionProvider gateway={FakeWorkspaceConnectionGateway.connected()}>
        <RealtimeHubProvider gateway={gateway}>
          <ChatPage standalone workspaceIdOverride="ws-alpha" draftTransferId="missing-transfer" />
        </RealtimeHubProvider>
      </WorkspaceConnectionProvider>
    </MemoryRouter></TestQueryProvider>);
    expect(await screen.findByText(/초안을 가져오지 못했어요/)).toBeVisible();
    expect(screen.getByRole("textbox", { name: "팀 채팅 메시지 입력" })).toBeDisabled();
  });

  it("restores a detached draft, then returns the edited draft when the window closes", async () => {
    const user = userEvent.setup();
    const docs = new FakeDocsRepositoryGateway();
    docs.workspaces = [{ id: "ws-alpha", title: "Alpha", project: null, docsRepository: null }];
    docs.activeWorkspaceId = "ws-alpha";
    const original = await encodeChatWindowDraft({
      body: "draft", mentions: [], uploaded: [],
      attachments: [{ kind: "file", localId: "1", file: new File(["notes"], "notes.txt") }],
    });
    let saved: { id: string; chunks: string[] } | null = { id: "old-transfer", chunks: [original] };
    let staging: { id: string; chunks: string[] } | null = null;
    let beforeClose: (() => Promise<boolean>) | undefined;
    const relay = async <T,>(_scope: ChatDraftScope, op: DraftOperation): Promise<T> => {
      let result: unknown = null;
      if (op.kind === "info" && saved && (!op.id || op.id === saved.id)) result = { id: saved.id, count: saved.chunks.length };
      if (op.kind === "chunk") result = saved?.chunks[op.index];
      if (op.kind === "accept") result = saved?.id === op.id;
      if (op.kind === "start") staging = { id: op.id, chunks: [] };
      if (op.kind === "append" && staging?.id === op.id) staging.chunks.push(op.chunk);
      if (op.kind === "seal") { saved = staging; staging = null; }
      if (op.kind === "clear" && saved?.id === op.id) saved = null;
      return result as T;
    };
    const gateway = Object.assign(FakeRealtimeHubGateway.connected(), {
      chatWindowDraft: relay,
      async onChatWindowClose(save: () => Promise<boolean>) {
        beforeClose = save;
        return () => { beforeClose = undefined; };
      },
    });
    function renderWindow(standalone: boolean) {
      return render(<TestQueryProvider><MemoryRouter>
        <WorkspaceConnectionProvider gateway={FakeWorkspaceConnectionGateway.connected()}>
          <ActiveProjectProvider projectGateway={FakeProjectBoardGateway.empty()} docsRepositoryGateway={docs}>
            <RealtimeHubProvider gateway={gateway}>
              <ChatPage standalone={standalone} draftTransferId={standalone ? "old-transfer" : undefined} />
            </RealtimeHubProvider>
          </ActiveProjectProvider>
        </WorkspaceConnectionProvider>
      </MemoryRouter></TestQueryProvider>);
    }
    const detached = renderWindow(true);
    const input = await screen.findByRole("textbox", { name: "팀 채팅 메시지 입력" });
    await waitFor(() => expect(input).toHaveValue("draft"));
    expect(screen.getByText("notes.txt")).toBeVisible();
    await user.type(input, " continued");
    expect(beforeClose).toBeDefined();
    await act(async () => { expect(await beforeClose?.()).toBe(true); });
    detached.unmount();

    renderWindow(false);
    const restored = await screen.findByRole("textbox", { name: "팀 채팅 메시지 입력" });
    await waitFor(() => expect(restored).toHaveValue("draft continued"));
    expect(screen.getByText("notes.txt")).toBeVisible();
    expect(gateway.calls.map(call => call.method)).not.toContain("sendChatMessage");
  });

  it("keeps a failed pop-out draft and moves it without sending only after receipt", async () => {
    const user = userEvent.setup();
    const docs = new FakeDocsRepositoryGateway();
    docs.workspaces = [{ id: "ws-alpha", title: "Alpha", project: null, docsRepository: null }];
    docs.activeWorkspaceId = "ws-alpha";
    const chunks: string[] = [];
    let receipt = false;
    const gateway = Object.assign(FakeRealtimeHubGateway.connected(), {
      chatWindowDraft: async <T,>(scope: ChatDraftScope, op: DraftOperation): Promise<T> => {
        expect(scope.workspaceId).toBe("ws-alpha");
        if (op.kind === "start") chunks.length = 0;
        if (op.kind === "append") chunks.push(op.chunk);
        return (op.kind === "accepted" || op.kind === "cancel" ? receipt : null) as T;
      },
    });
    const open = vi.spyOn(gateway, "openChatWindow")
      .mockRejectedValueOnce(new Error("Window unavailable"))
      .mockResolvedValueOnce(undefined);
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
    await user.type(input, "draft before moving");
    await user.upload(screen.getByLabelText("첨부할 파일 선택"), new File(["test"], "draft.txt"));
    expect(await screen.findByText("draft.txt")).toBeVisible();
    const detach = screen.getByRole("button", { name: "새 창으로 열기" });
    await user.click(detach);
    expect(await screen.findByText("새 채팅 창을 열지 못했어요.")).toBeVisible();
    expect(input).toHaveValue("draft before moving");
    expect(screen.getByText("draft.txt")).toBeVisible();
    await user.click(detach);
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
    expect(decodeChatWindowDraft(chunks.join(""))).toMatchObject({
      body: "draft before moving", attachments: [{ kind: "file", file: { name: "draft.txt" } }],
    });
    expect(screen.queryByText("Dashboard destination")).not.toBeInTheDocument();
    receipt = true;
    expect(await screen.findByText("Dashboard destination")).toBeVisible();
    expect(gateway.calls.map(call => call.method)).not.toContain("sendChatMessage");
    expect(gateway.calls.map(call => call.method)).not.toContain("uploadChatFile");
  });

  it("returns to the exact previous app route only after the separate chat has received even an empty draft", async () => {
    const user = userEvent.setup();
    const docs = new FakeDocsRepositoryGateway();
    docs.workspaces = [{ id: "ws-alpha", title: "Alpha", project: null, docsRepository: null }];
    docs.activeWorkspaceId = "ws-alpha";
    let accepted = false;
    const gateway = Object.assign(FakeRealtimeHubGateway.connected(), {
      chatWindowDraft: async <T,>(_scope: ChatDraftScope, op: DraftOperation): Promise<T> =>
        (op.kind === "accepted" ? accepted : null) as T,
    });
    let confirmOpen!: () => void;
    const open = vi.spyOn(gateway, "openChatWindow").mockImplementation(() => new Promise(resolve => { confirmOpen = resolve; }));
    function PreviousPage() {
      const location = useLocation();
      return <p>{location.pathname}{location.search}{location.hash}</p>;
    }
    render(<TestQueryProvider><MemoryRouter initialEntries={["/chat"]}>
      <WorkspaceConnectionProvider gateway={FakeWorkspaceConnectionGateway.connected()}>
        <ActiveProjectProvider projectGateway={FakeProjectBoardGateway.empty()} docsRepositoryGateway={docs}>
          <RealtimeHubProvider gateway={gateway}>
            <Routes>
              <Route element={<Outlet context={{ chatReturnTo: "/project?view=mine#items" }} />}>
                <Route path="/chat" element={<ChatPage />} />
                <Route path="/project" element={<PreviousPage />} />
              </Route>
            </Routes>
          </RealtimeHubProvider>
        </ActiveProjectProvider>
      </WorkspaceConnectionProvider>
    </MemoryRouter></TestQueryProvider>);
    await user.click(await screen.findByRole("button", { name: "새 창으로 열기" }));
    await waitFor(() => expect(open).toHaveBeenCalledWith("ws-alpha", "Alpha", expect.any(String)));
    expect(screen.getByRole("heading", { name: "팀 채팅" })).toBeVisible();
    await act(async () => confirmOpen());
    expect(screen.getByRole("heading", { name: "팀 채팅" })).toBeVisible();
    accepted = true;
    expect(await screen.findByText("/project?view=mine#items")).toBeVisible();
  });

  it("shows the next emoji batch when the results scroll near the bottom", async () => {
    render(<ChatEmojiPicker placement="composer" label="이모지 넣기" trigger={{ current: null }}
      onClose={() => {}} onChoose={() => {}} />);
    const picker = screen.getByRole("group", { name: "이모지 넣기" });
    expect(within(picker).queryByText("이모지 넣기")).not.toBeInTheDocument();
    expect(within(picker).getByRole("searchbox", { name: "이모지 검색" })).toHaveFocus();
    const results = (await within(picker).findByRole("button", { name: "활짝 웃는 얼굴" }))
      .closest<HTMLElement>(".chat-full-emoji__results")!;
    const count = () => within(results).getAllByRole("button", { name: /./ })
      .filter(button => button.hasAttribute("title")).length;
    const initial = count();
    Object.defineProperties(results, {
      clientHeight: { value: 250 },
      scrollHeight: { value: 450 },
    });
    fireEvent.scroll(results, { target: { scrollTop: 4 } });
    expect(count()).toBe(initial);
    fireEvent.scroll(results, { target: { scrollTop: 195 } });
    expect(count()).toBeGreaterThan(initial);
    expect(within(picker).queryByRole("button", { name: "더 보기" })).not.toBeInTheDocument();
  });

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
    expect(screen.getByText("2026년 11월 30일")).toBeVisible();
    await waitFor(() =>
      expect(
        realtimeGateway.calls.some(
          (call) => call.method === "markChatRead",
        ),
      ).toBe(true),
    );

    const textarea = screen.getByLabelText("팀 채팅 메시지 입력");
    expect(textarea).toHaveAttribute("placeholder", "메시지 쓰기");
    await user.type(textarea, "바로 확인해볼게요!{Enter}");

    expect(await screen.findByText("바로 확인해볼게요!")).toBeVisible();
    expect(
      realtimeGateway.calls.some(
        (call) => call.method === "sendChatMessage",
      ),
    ).toBe(true);
  });

  it("shows the shared workspace alias separately from the chat title", async () => {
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
      await screen.findByRole("heading", { name: "팀 채팅", level: 1 }),
    ).toBeVisible();
    expect(await screen.findByText("OkHub 정식 워크스페이스")).toBeVisible();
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
        { login: "alice", name: "Alice", avatarUrl: "https://example.test/alice.png" },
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
    const roster = await screen.findByRole("complementary", { name: "팀원 목록" });
    expect(screen.queryByRole("button", { name: /팀 멤버|팀원 목록 닫기/ })).not.toBeInTheDocument();
    const online = within(roster).getByRole("group", { name: "온라인" });
    const offline = within(roster).getByRole("group", { name: "오프라인" });
    expect(within(online).getByRole("button", { name: "@donggeun" })).toBeVisible();
    const alice = within(offline).getByRole("button", { name: "@alice" });
    expect(alice.querySelector("img")).toHaveAttribute("src", "https://example.test/alice.png");
    expect(within(offline).getByRole("button", { name: "@hyeeun" })).toBeVisible();
    expect(within(roster).queryByText("기획")).not.toBeInTheDocument();
    await user.click(alice);
    const textarea = screen.getByLabelText("팀 채팅 메시지 입력");
    expect(textarea).toHaveValue("@alice ");
    expect(roster).toBeVisible();
    await user.clear(textarea);

    act(() => {
      realtimeGateway.emitTyping({
        workspaceId: "ws-alpha",
        userId: 99,
        login: "donggeun",
        isTyping: true,
      });
    });
    expect(await screen.findByText("donggeun님이 입력 중...")).toBeVisible();

    await user.type(textarea, "확인 부탁 @do");
    expect(
      await screen.findByRole("listbox", { name: "멘션 자동완성" }),
    ).toBeVisible();
    await user.keyboard("{Enter}");
    expect(textarea).toHaveValue("확인 부탁 @donggeun ");
    expect(document.querySelector(".chat-composer__mention")).toHaveTextContent("@donggeun");
    await user.click(screen.getByRole("button", { name: "이모지 넣기" }));
    const composerPicker = screen.getByRole("group", { name: "이모지 넣기" });
    const emojiSearch = within(composerPicker).getByRole("searchbox", { name: "이모지 검색" });
    await user.type(emojiSearch, "빨간색 하트");
    const redHeart = await within(composerPicker).findByRole("button", { name: "빨간색 하트" });
    await user.keyboard("{ArrowDown}");
    expect(redHeart).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(textarea).toHaveValue("확인 부탁 @donggeun ❤️");

    await user.type(textarea, "해요{Enter}");
    const messageLog = screen.getByRole("log", { name: "팀 채팅 메시지 목록" });
    expect(
      await within(messageLog).findByText("@donggeun", { selector: "span" }),
    ).toBeVisible();

    // 자신의 메시지 수정
    expect(await screen.findAllByRole("button", { name: "메시지 수정" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "메시지 삭제" })).toHaveLength(1);
    const ownMessage = screen.getByRole("button", { name: "메시지 수정" }).closest("li")!;
    await within(ownMessage).findByRole("button", { name: "빠른 반응 추가" });
    expect(within(ownMessage).getAllByRole("button").map(button => button.getAttribute("aria-label")))
      .toEqual(["빠른 반응 추가", "메시지 수정", "메시지 삭제"]);
    expect(screen.queryByRole("button", { name: "내 메시지 메뉴" })).not.toBeInTheDocument();
    await user.click(within(ownMessage).getByRole("button", { name: "메시지 수정" }));
    const editInput = screen.getByLabelText("메시지 수정 입력");
    await user.clear(editInput);
    await user.type(editInput, "수정된 메시지입니다");
    await user.click(screen.getByRole("button", { name: "저장" }));
    expect(await screen.findByText("수정된 메시지입니다")).toBeVisible();
    expect(screen.getByText(/\(수정됨\)/)).toBeVisible();

    // 자신의 메시지 삭제
    await user.click(screen.getByRole("button", { name: "메시지 삭제" }));
    const confirm = await screen.findByRole("dialog", { name: "메시지를 삭제할까요?" });
    expect(screen.queryByText("삭제된 메시지입니다.")).not.toBeInTheDocument();
    await user.click(within(confirm).getByRole("button", { name: "삭제" }));
    expect(await screen.findByText("삭제된 메시지입니다.")).toBeVisible();

    act(() => {
      realtimeGateway.emitStatus({ ...realtimeGateway.status, state: "error" });
    });
    const unknown = await within(roster).findByRole("group", { name: "상태 확인 불가" });
    expect(within(unknown).getByRole("button", { name: "@donggeun" })).toBeVisible();
    expect(within(roster).queryByRole("group", { name: "오프라인" })).not.toBeInTheDocument();
    expect(textarea).toBeDisabled();

    act(() => {
      realtimeGateway.emitStatus({ ...realtimeGateway.status, state: "connected" });
    });
    expect(await within(roster).findByRole("group", { name: "온라인" })).toBeVisible();
    expect(textarea).toBeEnabled();
  });

  it.each([
    { width: "wide", narrow: false },
    { width: "narrow", narrow: true },
  ])("renders the pin at the end of the $width standalone chat header", async ({ narrow }) => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: narrow && query === "(max-width: 767px)",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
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
      await screen.findByRole("heading", { name: "팀 채팅", level: 1 }),
    ).toBeVisible();
    expect(await screen.findByText("팝아웃 창 확인")).toBeVisible();
    expect(screen.queryByText("OkHub 워크스페이스")).not.toBeInTheDocument();
    if (narrow) {
      expect(screen.queryByRole("complementary", { name: "팀원 목록" })).not.toBeInTheDocument();
    } else {
      expect(screen.getByRole("complementary", { name: "팀원 목록" })).toBeVisible();
    }
    expect(screen.queryByRole("button", { name: "새 창으로 열기" })).toBeNull();

    const pinButton = screen.getByRole("button", { name: "항상 위 고정" });
    const header = screen.getByRole("heading", { name: "팀 채팅", level: 1 }).closest("header")!;
    const headerButtons = within(header).getAllByRole("button");
    expect(headerButtons).toEqual(
      narrow ? [within(header).getByRole("button", { name: "참여자 목록" }), pinButton] : [pinButton],
    );
    expect(pinButton).toHaveTextContent(/^$/);
    expect(pinButton).toHaveAttribute("aria-pressed", "false");
    await user.click(pinButton);
    expect(realtimeGateway.alwaysOnTop).toBe(true);
    expect(pinButton).toHaveAttribute("aria-pressed", "true");
  });

  it("compresses attached images to WebP, sends image-only messages, and previews lightbox", async () => {
    const user = userEvent.setup();
    const copy = vi.spyOn(imageClipboard, "copyChatImage").mockResolvedValue(undefined);
    const compressSpy = vi
      .spyOn(imageCompression, "compressImageToWebp")
      .mockResolvedValue({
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

    const fileInput = await screen.findByLabelText("첨부할 파일 선택");
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
      type: "image/png",
    });
    await user.upload(fileInput, pngFile);

    expect(compressSpy).toHaveBeenCalledWith(pngFile, 0.9);
    expect(await screen.findByText("2KB · WebP")).toBeVisible();

    const sendButton = screen.getByRole("button", { name: "전송" });
    expect(sendButton).not.toHaveTextContent("전송");
    await user.click(sendButton);

    await waitFor(() =>
      expect(
        realtimeGateway.calls.some((call) => call.method === "uploadChatImage"),
      ).toBe(true),
    );
    const renderedImg = await screen.findByAltText("채팅 첨부 이미지");
    expect(renderedImg).toBeVisible();

    await user.click(renderedImg);
    const imageDialog = await screen.findByRole("dialog", { name: "이미지 확대 보기" });
    expect(imageDialog).toBeVisible();
    const copyButton = within(imageDialog).getByRole("button", { name: "이미지 복사" });
    await user.click(copyButton);
    expect(await within(imageDialog).findByText("이미지를 복사했어요.")).toBeVisible();
    expect(copy.mock.calls[0]?.[0]).toBe(within(imageDialog).getByAltText("확대된 채팅 이미지"));
    for (const modifier of ["ctrlKey", "metaKey"]) {
      copy.mockClear();
      fireEvent.keyDown(copyButton, { key: "c", [modifier]: true });
      await waitFor(() => expect(copy).toHaveBeenCalledOnce());
      await waitFor(() => expect(copyButton).toBeEnabled());
    }
    copy.mockClear();
    const composer = screen.getByRole("textbox", { name: "팀 채팅 메시지 입력" });
    expect(fireEvent.copy(composer)).toBe(false);
    await waitFor(() => expect(copy).toHaveBeenCalledOnce());
    copy.mockRestore();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "이미지 확대 보기" })).toBeNull(),
    );

    expect(fireEvent.paste(composer, { clipboardData: { files: [], items: [] } })).toBe(true);
    expect(fireEvent.paste(composer, {
      clipboardData: { files: [], items: [{ kind: "file", type: "image/png", getAsFile: () => pngFile }] },
    })).toBe(false);
    await screen.findByAltText("첨부 미리보기");
    await user.click(screen.getByRole("button", { name: "shot.png 첨부 제거" }));

    const pdfFile = new File(["%PDF-1.7"], "대시보드 기획.pdf", { type: "application/pdf" });
    const checklist = new File(["check"], "검토 목록.txt", { type: "text/plain" });
    const detail = new File([new Uint8Array([137, 80, 78, 71])], "detail.png", { type: "image/png" });
    const extraFiles = Array.from({ length: 6 }, (_, index) => new File(["notes"], `notes-${index + 1}.txt`));
    const tenAttachments = [pngFile, detail, pdfFile, checklist, ...extraFiles];
    await user.upload(fileInput, [checklist]);
    const staged = await screen.findByRole("group", { name: "작성 중인 첨부" });
    expect(within(staged).getByText("검토 목록.txt")).toBeVisible();
    await user.upload(fileInput, [pngFile, detail, pdfFile, ...extraFiles, new File(["notes"], "overflow.txt")]);
    expect(await screen.findByRole("alert")).toHaveTextContent("9개 더 첨부할 수 있어요");
    expect(within(staged).queryByText("대시보드 기획.pdf")).not.toBeInTheDocument();
    expect(within(staged).queryByAltText("첨부 미리보기")).not.toBeInTheDocument();
    expect(within(staged).getByText("검토 목록.txt")).toBeVisible();
    await user.click(within(staged).getByRole("button", { name: "검토 목록.txt 첨부 제거" }));
    const uploadFile = realtimeGateway.uploadChatFile.bind(realtimeGateway);
    let finishUpload: (() => void) | undefined;
    vi.spyOn(realtimeGateway, "uploadChatFile").mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { finishUpload = resolve; });
      return uploadFile(...args);
    });
    await user.upload(fileInput, tenAttachments);
    expect(await screen.findByText("대시보드 기획.pdf")).toBeVisible();
    const draftAttachments = screen.getByRole("group", { name: "작성 중인 첨부" });
    expect(within(draftAttachments).getAllByAltText("첨부 미리보기")).toHaveLength(2);
    expect(within(draftAttachments).getByText("검토 목록.txt")).toBeVisible();
    const cancel = vi.fn();
    const animate = vi.fn().mockReturnValue({ cancel });
    draftAttachments.animate = animate;
    let reduceMotion = false;
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduced-motion") && reduceMotion }));
    try {
      const overflow = new File(["extra"], "overflow.txt", { type: "text/plain" });
      const scrollArea = screen.getByRole("region", { name: "전송 전 첨부 목록" });
      scrollArea.scrollLeft = 54;
      await user.upload(fileInput, overflow);
      expect(screen.getByRole("alert")).toHaveTextContent("최대 10개");
      expect(animate).toHaveBeenCalledTimes(1);
      expect(scrollArea.scrollLeft).toBe(54);
      await user.upload(fileInput, overflow);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(animate).toHaveBeenCalledTimes(2);
      reduceMotion = true;
      await user.upload(fileInput, overflow);
      expect(screen.getByRole("alert")).toHaveTextContent("최대 10개");
      expect(animate).toHaveBeenCalledTimes(2);
      expect(within(draftAttachments).queryByText("overflow.txt")).not.toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
    await user.click(screen.getByRole("button", { name: "전송" }));
    const progress = await screen.findByRole("progressbar", { name: "첨부 파일 전송 진행 상태" });
    await waitFor(() => expect(progress).toHaveAttribute("value", "2"));
    expect(progress).toHaveAttribute("max", "10");
    expect(within(draftAttachments).getByText("대시보드 기획.pdf")).toBeVisible();
    expect(within(draftAttachments).queryByRole("button", { name: "대시보드 기획.pdf 첨부 제거" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "전송 중…" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "대시보드 기획.pdf 저장" })).not.toBeInTheDocument();
    await waitFor(() => expect(finishUpload).toBeTypeOf("function"));
    finishUpload?.();
    const download = await screen.findByRole("button", { name: "대시보드 기획.pdf 저장" });
    await user.click(download);
    await waitFor(() => expect(realtimeGateway.calls.some((call) => call.method === "saveChatFile")).toBe(true));

    const message = download.closest("li");
    expect(message).not.toBeNull();
    const inMessage = within(message!);
    const sentAttachments = inMessage.getByRole("group", { name: "메시지 첨부" });
    expect(await within(sentAttachments).findAllByAltText("채팅 첨부 이미지")).toHaveLength(2);
    expect(within(sentAttachments).getByRole("button", { name: "검토 목록.txt 저장" })).toBeVisible();
    expect(within(sentAttachments).getByRole("button", { name: "notes-6.txt 저장" })).toBeVisible();
    expect(screen.queryByRole("progressbar", { name: "첨부 파일 전송 진행 상태" })).not.toBeInTheDocument();
    expect(inMessage.queryByRole("button", { name: "반응 추가" })).not.toBeInTheDocument();
    await user.click(inMessage.getByRole("button", { name: "빠른 반응 추가" }));
    const reactionPicker = within(screen.getByRole("group", { name: "이모지로 반응" }));
    expect(reactionPicker.queryByText("이모지로 반응")).not.toBeInTheDocument();
    expect(reactionPicker.getAllByRole("button").map(button => button.getAttribute("aria-label")))
      .toEqual(["좋아요", "축하", "하트", "미소", "확인", "파티", "완료", "전체 이모지"]);
    const allEmoji = reactionPicker.getByRole("button", { name: "전체 이모지" });
    expect(allEmoji).toHaveTextContent(/^$/);
    allEmoji.focus();
    await user.keyboard("{Enter}");
    await user.type(reactionPicker.getByRole("searchbox", { name: "이모지 검색" }), "고양이");
    await user.click(await reactionPicker.findByRole("button", { name: "고양이" }));
    const cat = await inMessage.findByRole("button", { name: "🐈 반응 1개" });
    await user.click(cat);
    await waitFor(() => expect(cat).not.toBeInTheDocument());
    await user.click(inMessage.getByRole("button", { name: "빠른 반응 추가" }));
    await user.click(within(screen.getByRole("group", { name: "이모지로 반응" })).getByRole("button", { name: "하트" }));
    const chip = await inMessage.findByRole("button", { name: "하트 반응 1개" });
    expect(chip).toHaveAttribute("aria-pressed", "true");
    expect(inMessage.getByRole("button", { name: "반응 추가" })).toBeEnabled();
    const reactionReads = vi.spyOn(realtimeGateway, "listChatReactions");
    let finishReactionRead!: () => void;
    reactionReads.mockImplementationOnce(() => new Promise((resolve) => {
      finishReactionRead = () => resolve({});
    }));
    act(() => {
      realtimeGateway.emitChatMessage({
        id: "unrelated-message",
        workspaceId: "ws-alpha",
        installationId: 1001,
        authorId: 8,
        authorLogin: "jun",
        authorAvatarUrl: "",
        body: "다른 메시지가 도착했어요",
        createdAt: "2026-12-02T01:28:00Z",
      });
    });
    expect(await screen.findByText("다른 메시지가 도착했어요")).toBeVisible();
    expect(inMessage.getByRole("button", { name: "하트 반응 1개" })).toHaveAttribute("aria-pressed", "true");
    await user.click(chip);
    await waitFor(() => expect(inMessage.queryByRole("button", { name: "하트 반응 1개" })).not.toBeInTheDocument());
    expect(inMessage.queryByRole("button", { name: "반응 추가" })).not.toBeInTheDocument();
    finishReactionRead?.();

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

  it("uses bottom-sheet roster and long-press message action sheet on mobile without duplicate reaction icons", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }));

    try {
      const docsGateway = new FakeDocsRepositoryGateway();
      docsGateway.workspaces = [
        {
          id: "ws-mobile",
          title: "Mobile Workspace",
          project: null,
          docsRepository: {
            repositoryId: "repo-1",
            fullName: "Mockly-Company/mobile-docs",
          },
        },
      ];
      docsGateway.activeWorkspaceId = "ws-mobile";

      const realtimeGateway = FakeRealtimeHubGateway.connected();
      realtimeGateway.onlineUsers = [
        { userId: 99, login: "donggeun", avatarUrl: "" },
      ];
      realtimeGateway.chatByWorkspace.set("ws-mobile", [
        {
          id: "m-other",
          workspaceId: "ws-mobile",
          installationId: 1001,
          authorId: 99,
          authorLogin: "VeryLongGithubUsernameExample",
          authorAvatarUrl: "",
          body: "모바일 메시지 확인",
          createdAt: "2026-12-01T09:00:00Z",
        },
        {
          id: "m-mine",
          workspaceId: "ws-mobile",
          installationId: 1001,
          authorId: 7,
          authorLogin: "hyeeun",
          authorAvatarUrl: "",
          body: "내가 보낸 모바일 메시지",
          createdAt: "2026-12-01T09:05:00Z",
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

      expect(await screen.findByText("모바일 메시지 확인")).toBeVisible();
      expect(await screen.findByText("내가 보낸 모바일 메시지")).toBeVisible();

      // Inline right-hand roster is hidden on mobile; header exposes a bottom-sheet trigger instead.
      expect(screen.queryByRole("complementary", { name: "팀원 목록" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "참여자 목록" }));
      const rosterSheet = await screen.findByRole("dialog", { name: "참여자 목록" });
      await user.click(within(rosterSheet).getByRole("button", { name: "@donggeun" }));
      expect(screen.queryByRole("dialog", { name: "참여자 목록" })).not.toBeInTheDocument();
      expect(screen.getByLabelText("팀 채팅 메시지 입력")).toHaveValue("@donggeun ");

      // Floating top-right action buttons are not rendered on mobile messages.
      expect(screen.queryByRole("button", { name: "빠른 반응 추가" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "메시지 수정" })).not.toBeInTheDocument();

      // Wait until reactions query settles so reacting is enabled.
      await waitFor(() =>
        expect(
          realtimeGateway.calls.some((c) => c.method === "listChatReactions"),
        ).toBe(true),
      );

      // Long-press (contextmenu) on another user's message shows quick reactions & copy, without edit/delete.
      const otherMessageRow = screen.getByText("모바일 메시지 확인").closest(".chat-message")!;
      fireEvent.contextMenu(otherMessageRow);
      const otherSheet = await screen.findByRole("dialog", { name: "메시지 동작" });
      expect(within(otherSheet).getByRole("button", { name: "메시지 복사" })).toBeVisible();
      expect(within(otherSheet).queryByRole("button", { name: "메시지 수정" })).not.toBeInTheDocument();
      await user.click(within(otherSheet).getByRole("button", { name: "닫기" }));

      // Long-press on own message allows reacting without creating duplicate SmilePlus buttons.
      const ownMessageItem = screen.getByText("내가 보낸 모바일 메시지").closest("li")!;
      fireEvent.contextMenu(ownMessageItem.querySelector(".chat-message")!);
      const ownSheet = await screen.findByRole("dialog", { name: "메시지 동작" });
      await user.click(within(ownSheet).getByRole("button", { name: "하트" }));

      expect(await within(ownMessageItem).findByRole("button", { name: "하트 반응 1개" })).toBeVisible();
      expect(within(ownMessageItem).getAllByRole("button", { name: /반응 추가/ })).toHaveLength(1);
      expect(within(ownMessageItem).queryByRole("button", { name: "빠른 반응 추가" })).not.toBeInTheDocument();

      // Tapping the single inline + reaction button opens the full emoji picker inside the bottom sheet.
      await user.click(within(ownMessageItem).getByRole("button", { name: "반응 추가" }));
      const emojiSheet = await screen.findByRole("dialog", { name: "메시지 동작" });
      expect(within(emojiSheet).getByRole("searchbox", { name: "이모지 검색" })).toBeVisible();
      await user.click(within(emojiSheet).getByRole("button", { name: "닫기" }));

      // Long-press own message to open edit mode.
      fireEvent.contextMenu(ownMessageItem.querySelector(".chat-message")!);
      const editSheet = await screen.findByRole("dialog", { name: "메시지 동작" });
      await user.click(within(editSheet).getByRole("button", { name: "메시지 수정" }));
      const editInput = await screen.findByLabelText("메시지 수정 입력");
      expect(editInput).toHaveValue("내가 보낸 모바일 메시지");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
