import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeAiGateway } from "@/test/FakeAiGateway";
import { FakeDocumentsGateway } from "@/test/FakeDocumentsGateway";
import { FakeDocsRepositoryGateway } from "@/test/FakeDocsRepositoryGateway";
import { FakeProjectBoardGateway } from "@/test/FakeProjectBoardGateway";
import { FakeTerminalRenderer } from "@/test/FakeTerminalRenderer";
import { FakeWorkspaceConnectionGateway } from "@/test/FakeWorkspaceConnectionGateway";
import { FakePreferencesRepository } from "@/test/FakePreferencesRepository";
import { FakePersonalDashboardGateway } from "@/test/FakePersonalDashboardGateway";
import * as HomePageModule from "@/pages/HomePage";
import * as AppRoutesModule from "./AppRoutes";
import { App } from "./App";

const { initializeMermaid, renderMermaid } = vi.hoisted(() => ({
  initializeMermaid: vi.fn(),
  renderMermaid: vi.fn(),
}));

vi.mock("mermaid", () => ({
  default: { initialize: initializeMermaid, render: renderMermaid },
}));

vi.mock("@/infrastructure/ai/XtermRenderer", async () => {
  const { FakeTerminalRenderer: FakeRenderer } = await import(
    "@/test/FakeTerminalRenderer"
  );
  return {
    createXtermRenderer: FakeRenderer.create,
  };
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  window.location.hash = "";
  FakeTerminalRenderer.created = [];
  initializeMermaid.mockReset();
  renderMermaid.mockReset();
});

describe("App", () => {
  it("hides Settings and its open dialog on expiry, then returns to Settings", async () => {
    const gateway = FakeWorkspaceConnectionGateway.connected();
    const user = userEvent.setup();
    window.location.hash = "#/settings";
    render(<App workspaceGateway={gateway} documentsGateway={new FakeDocumentsGateway()} docsRepositoryGateway={new FakeDocsRepositoryGateway()} projectBoardGateway={new FakeProjectBoardGateway()} preferencesRepository={new FakePreferencesRepository()} />);
    await user.click(await screen.findByRole("button", { name: "외부 연결" }));
    await user.click(await screen.findByRole("button", { name: "로그아웃" }));
    expect(screen.getByRole("alertdialog")).toBeVisible();
    const previousRoute = window.location.hash;

    await act(async () => gateway.emitAuth({ status: "reauthentication_required", requestId: "expired" }));
    const login = await screen.findByRole("button", { name: "다시 로그인" });
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "주 메뉴" })).not.toBeInTheDocument();
    await user.click(login);
    await screen.findByRole("button", { name: "GitHub 인증 페이지 열기" });
    await act(async () => gateway.approveAuthentication());
    expect(window.location.hash).toBe(previousRoute);
    await user.keyboard("{Escape}");
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeVisible();
  });

  it("returns to an open document draft with its unsaved text after reauthentication", async () => {
    const gateway = FakeWorkspaceConnectionGateway.connected();
    const docs = new FakeDocsRepositoryGateway();
    docs.workspaces = [{ id: "docs:guide", title: "Guide workspace", project: null, docsRepository: { repositoryId: "R_GUIDE", fullName: "okf/example-knowledge" } }];
    docs.activeWorkspaceId = "docs:guide";
    window.location.hash = "#/documents";
    const user = userEvent.setup();
    render(<App workspaceGateway={gateway} documentsGateway={new FakeDocumentsGateway()} docsRepositoryGateway={docs} projectBoardGateway={new FakeProjectBoardGateway()} preferencesRepository={new FakePreferencesRepository()} />);

    await user.click(await screen.findByRole("button", { name: "편집" }));
    await user.click(await screen.findByRole("tab", { name: "Markdown 원문" }));
    const editor = await screen.findByRole("textbox", { name: "Markdown 원문" });
    await act(async () => {
      fireEvent.change(editor, { target: { value: "# Unsaved reauthentication draft" } });
      gateway.emitAuth({ status: "reauthentication_required", requestId: "expired" });
    });
    expect(screen.queryByRole("textbox", { name: "Markdown 원문" })).not.toBeInTheDocument();

    await user.click(await screen.findByRole("button", { name: "다시 로그인" }));
    await screen.findByRole("button", { name: "GitHub 인증 페이지 열기" });
    await act(async () => gateway.approveAuthentication());
    expect(await screen.findByRole("textbox", { name: "Markdown 원문" })).toHaveValue("# Unsaved reauthentication draft");
    expect(window.location.hash).toBe("#/documents");
  });

  it("reads the same historical document again after signing back in", async () => {
    const gateway = FakeWorkspaceConnectionGateway.connected();
    const docs = new FakeDocsRepositoryGateway();
    docs.workspaces = [{ id: "docs:guide", title: "Guide workspace", project: null, docsRepository: { repositoryId: "R_GUIDE", fullName: "okf/example-knowledge" } }];
    docs.activeWorkspaceId = "docs:guide";
    const files = new FakeDocumentsGateway();
    const firstPageCursor = { beforeCommitOid: "ffffffffff", trackedPath: "docs/guide.md" };
    const issuedSessions = new Set<string>();
    let originalSession: string | undefined;
    vi.spyOn(files, "listDocumentHistory").mockImplementation(async (sessionId, _path, cursor) => {
      originalSession ??= sessionId;
      if (sessionId !== originalSession && cursor === null) {
        return { items: [], nextCursor: firstPageCursor };
      }
      issuedSessions.add(sessionId);
      return {
        items: [{ commitOid: "aabbccddeeff", shortOid: "aabbccd", pathAtCommit: "docs/renamed-guide.md", authorName: "Kim", authoredAtUnix: 1_721_000_000, message: "이전 이름" }],
        nextCursor: null,
      };
    });
    const readVersion = files.readDocumentVersion.bind(files);
    vi.spyOn(files, "readDocumentVersion").mockImplementation(async (...args) => {
      if (!issuedSessions.has(args[0])) throw new Error("version not issued for this session");
      return readVersion(...args);
    });
    const startSession = files.startSession.bind(files);
    vi.spyOn(files, "startSession").mockImplementation(async (sessionId) => {
      const snapshot = await startSession(sessionId);
      if (originalSession !== undefined) {
        files.emit({ type: "tree_changed", sessionId, revision: snapshot.revision + 1, catalog: snapshot.catalog });
      }
      return snapshot;
    });
    window.location.hash = "#/documents";
    const user = userEvent.setup();
    render(<App workspaceGateway={gateway} documentsGateway={files} docsRepositoryGateway={docs} projectBoardGateway={new FakeProjectBoardGateway()} preferencesRepository={new FakePreferencesRepository()} />);
    await screen.findByRole("region", { name: "Guide" });
    await user.click(screen.getByRole("tab", { name: "History" }));
    await user.click(await screen.findByRole("button", { name: /이전 이름/ }));
    expect(await screen.findByText("커밋 · aabbccd")).toBeVisible();
    await act(async () => gateway.emitAuth({ status: "reauthentication_required", requestId: "expired" }));
    expect(screen.queryByText("커밋 · aabbccd")).not.toBeVisible();
    await user.click(await screen.findByRole("button", { name: "다시 로그인" }));
    await screen.findByRole("button", { name: "GitHub 인증 페이지 열기" });
    await act(async () => gateway.approveAuthentication());
    expect(await screen.findByText("커밋 · aabbccd")).toBeVisible();
    expect(files.calls.filter(call => call.method === "readDocumentVersion")).toHaveLength(2);
  });

  it("requests the new account's recovery and restores the first account's draft when it returns", async () => {
    const gateway = FakeWorkspaceConnectionGateway.connected();
    const docs = new FakeDocsRepositoryGateway();
    docs.workspaces = [{ id: "docs:guide", title: "Guide workspace", project: null, docsRepository: { repositoryId: "R_GUIDE", fullName: "okf/example-knowledge" } }];
    docs.activeWorkspaceId = "docs:guide";
    const files = new FakeDocumentsGateway();
    window.location.hash = "#/documents";
    const user = userEvent.setup();
    render(<App workspaceGateway={gateway} documentsGateway={files} docsRepositoryGateway={docs} projectBoardGateway={new FakeProjectBoardGateway()} preferencesRepository={new FakePreferencesRepository()} />);
    await user.click(await screen.findByRole("button", { name: "편집" }));
    await user.click(await screen.findByRole("tab", { name: "Markdown 원문" }));
    await screen.findByRole("textbox", { name: "Markdown 원문" });
    const recoveryRequest = files.calls.find((call) => call.method === "editExistingDocumentDraft")!.args[0] as Parameters<typeof files.editExistingDocumentDraft>[0];
    const { document } = await files.editExistingDocumentDraft(recoveryRequest);
    const aliceRecovery = { document: { ...document, markdown: "# First account's draft" }, hasUnsavedRecovery: true, conflict: null };
    const previousRecoveryCalls = files.calls.filter((call) => call.method === "getActiveDraftRecovery").length;
    await act(async () => gateway.emitAuth({ status: "reauthentication_required", requestId: "expired" }));
    await user.click(await screen.findByRole("button", { name: "다시 로그인" }));
    await screen.findByRole("button", { name: "GitHub 인증 페이지 열기" });
    const requestId = gateway.calls.find(call => call.method === "beginGithubAuth")!.args[0] as string;
    files.activeRecovery = null;
    await act(async () => gateway.emitAuth({ status: "authenticated", requestId, user: {
      id: 99, login: "other-account", avatarUrl: "https://example.test/avatar.png",
    } }));
    await screen.findByText("@other-account");
    await waitFor(() => expect(files.calls.filter((call) => call.method === "getActiveDraftRecovery")).toHaveLength(previousRecoveryCalls + 1));
    expect(screen.queryByRole("textbox", { name: "Markdown 원문" })).not.toBeInTheDocument();

    await act(async () => gateway.emitAuth({ status: "reauthentication_required", requestId: "expired-again" }));
    await user.click(await screen.findByRole("button", { name: "다시 로그인" }));
    await screen.findByRole("button", { name: "GitHub 인증 페이지 열기" });
    files.activeRecovery = aliceRecovery;
    await act(async () => gateway.approveAuthentication());
    await user.click(await screen.findByRole("tab", { name: "Markdown 원문" }));
    expect(await screen.findByRole("textbox", { name: "Markdown 원문" })).toHaveValue("# First account's draft");
  });
  it("keeps routing alive and replaces the displayed account after signing in as another user", async () => {
    const gateway = FakeWorkspaceConnectionGateway.connected();
    const user = userEvent.setup();
    render(<App workspaceGateway={gateway} documentsGateway={new FakeDocumentsGateway()} preferencesRepository={new FakePreferencesRepository()} />);
    await user.click(await screen.findByRole("link", {name: "Settings"}));
    await user.click(screen.getByRole("button", {name: "외부 연결"}));
    await user.click(await screen.findByRole("button", {name: "로그아웃"}));
    await user.click(screen.getByRole("button", {name: "GitHub에서 로그아웃"}));
    await user.click(await screen.findByRole("button", {name: "GitHub 다시 로그인"}));
    const requestId = gateway.calls.find(call => call.method === "beginGithubAuth")!.args[0] as string;
    await act(async () => gateway.emitAuth({status: "authenticated", requestId, user: {id: 99, login: "second-user", avatarUrl: "https://example.test/second-avatar.png"}}));
    expect((await screen.findAllByText("@second-user")).length).toBeGreaterThan(0);
    expect(screen.queryByText("@hyeeun")).not.toBeInTheDocument();
    await user.click(screen.getByRole("link", {name: "Documents"}));
    expect(await screen.findByRole("heading", {name: "Documents"})).toBeVisible();
    expect(await screen.findByRole("main", {name: "OkHub"})).toBeVisible();
    expect(screen.getByText("@second-user")).toBeVisible();
  });
  it("renders the OkHub application landmark", async () => {
    render(
      <App
        workspaceGateway={FakeWorkspaceConnectionGateway.connected()}
        preferencesRepository={new FakePreferencesRepository()}
      />,
    );
    expect(await screen.findByRole("main", { name: "OkHub" })).toBeInTheDocument();
  });

  it("lands directly on Documents and shows inline workspace onboarding when none is saved", async () => {
    const documentsGateway = new FakeDocumentsGateway();
    documentsGateway.startError = {
      code: "workspace_missing",
      message: "워크스페이스가 연결되지 않았습니다.",
      recovery: "open_workspace_file",
      details: {},
    };
    render(
      <App
        workspaceGateway={FakeWorkspaceConnectionGateway.disconnected()}
        documentsGateway={documentsGateway}
        docsRepositoryGateway={new FakeDocsRepositoryGateway()}
        preferencesRepository={new FakePreferencesRepository()}
      />,
    );

    expect(await screen.findByRole("main", { name: "OkHub" })).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { name: "Documents" }),
    ).toBeVisible();
    expect(
      await screen.findByText("GitHub에 로그인하고 문서 워크스페이스를 시작하세요"),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "GitHub로 로그인" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "설정에서 로그인" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "워크스페이스 연결" }),
    ).toBeNull();
  });

  it("closes the document session and keeps the app shell after logout", async () => {
    const workspaceGateway = FakeWorkspaceConnectionGateway.connected();
    const documentsGateway = new FakeDocumentsGateway();
    const user = userEvent.setup();
    render(
      <App
        workspaceGateway={workspaceGateway}
        documentsGateway={documentsGateway}
        preferencesRepository={new FakePreferencesRepository()}
      />,
    );
    await waitFor(() => {
      const call = documentsGateway.calls.find(
        (candidate) => candidate.method === "startSession",
      );
      expect(call).toBeDefined();
    });

    await user.click(await screen.findByRole("link", { name: "Settings" }));
    await user.click(screen.getByRole("button", { name: "외부 연결" }));
    await user.click(await screen.findByRole("button", { name: "로그아웃" }));
    await user.click(screen.getByRole("button", { name: "GitHub에서 로그아웃" }));

    expect(
      await screen.findByRole("main", { name: "OkHub" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "GitHub에 연결" }),
    ).not.toBeInTheDocument();
    // 연결 설정은 유지하지만, 이전 계정이 열어 둔 문서 세션은 정리한다.
    const signedInSession = documentsGateway.calls.find(call => call.method === "startSession")?.args[0];
    expect(documentsGateway.calls).toContainEqual({ method: "stopSession", args: [signedInSession] });
    expect(documentsGateway.listenerCount()).toBe(1);
    expect(workspaceGateway.currentWorkspace?.status).toBe("connected");
  });

  it("completes the Documents flow and releases its document session on unmount", async () => {
    const workspaceGateway = FakeWorkspaceConnectionGateway.connected();
    const documentsGateway = new FakeDocumentsGateway();
    documentsGateway.sessionSnapshot.lastOpenedPath = null;
    const guide = documentsGateway.guideCatalog.documents[0];
    const api = documentsGateway.apiCatalog.documents[0];
    documentsGateway.sessionSnapshot.catalog = {
      documents: [guide, api],
      roots: [
        {
          kind: "folder",
          name: "docs",
          path: "docs",
          children: [
            { kind: "document", summary: guide },
            { kind: "document", summary: api },
          ],
        },
      ],
    };
    documentsGateway.searchResults = [
      {
        path: api.path,
        title: api.title,
        matchField: "body",
        matchText: "portal flow",
        snippet: "The portal flow is rendered below.",
      },
    ];
    documentsGateway.historyPage = {
      items: [
        {
          commitOid: "a".repeat(40),
          shortOid: "aaaaaaa",
          pathAtCommit: api.path,
          authorName: "OKF",
          authoredAtUnix: 1_721_000_000,
          message: "Add portal flow",
        },
      ],
      nextCursor: null,
    };
    vi.spyOn(documentsGateway, "readDocument").mockResolvedValue({
      summary: api,
      markdown: "# API\n\n```mermaid\nflowchart LR\nPortal --> API\n```",
      properties: {},
      tableOfContents: [],
      lastCommit: null,
    });
    vi.spyOn(documentsGateway, "readDocumentVersion").mockResolvedValue({
      summary: api,
      markdown: "# Historical API",
      properties: {},
      tableOfContents: [],
      lastCommit: null,
    });
    renderMermaid.mockResolvedValue({
      svg: "<svg><text>Mermaid rendered</text></svg>",
    });
    const user = userEvent.setup();
    const view = render(
      <App
        workspaceGateway={workspaceGateway}
        documentsGateway={documentsGateway}
        preferencesRepository={new FakePreferencesRepository()}
      />,
    );

    await user.click(await screen.findByRole("link", { name: "Documents" }));
    const folder = await screen.findByRole("treeitem", { name: "docs" });
    await user.click(folder);
    expect(await screen.findByRole("treeitem", { name: "API" })).toBeVisible();

    await user.type(screen.getByRole("searchbox", { name: "문서 검색" }), "portal");
    await user.click(
      await within(screen.getByLabelText("문서 찾기")).findByRole("button", {
        name: /API/,
      }),
    );
    expect(await screen.findByRole("region", { name: "API" })).toBeVisible();
    expect(await screen.findByText("Mermaid rendered")).toBeVisible();

    await user.click(screen.getByRole("tab", { name: "History" }));
    await user.click(await screen.findByRole("button", { name: /Add portal flow/ }));
    expect(await screen.findByText("Historical API")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "현재 문서 보기" }));
    expect(await screen.findByText("Mermaid rendered")).toBeVisible();

    const sessionId = documentsGateway.calls.find(
      (call) => call.method === "startSession",
    )?.args[0];
    view.unmount();
    await waitFor(() => {
      expect(documentsGateway.calls).toContainEqual({
        method: "stopSession",
        args: [sessionId],
      });
      expect(documentsGateway.listenerCount()).toBe(0);
    });
  });

  it("supports creating both Project+Docs and standalone Docs workspaces and switching between them", async () => {
    const workspaceGateway = FakeWorkspaceConnectionGateway.connected();
    workspaceGateway.currentWorkspace = null;
    workspaceGateway.repositories = [
      {
        id: "R_mockly",
        owner: "Mockly-Company",
        name: "Mockly",
        fullName: "Mockly-Company/Mockly",
        defaultBranch: "main",
        isEmpty: false,
      },
      {
        id: "R_handbook",
        owner: "Mockly-Company",
        name: "handbook",
        fullName: "Mockly-Company/handbook",
        defaultBranch: "main",
        isEmpty: false,
      },
    ];
    const projectGateway = FakeProjectBoardGateway.empty();
    projectGateway.projectList = [
      {
        id: "PVT_1",
        owner: "Mockly-Company",
        number: 1,
        title: "Mockly Board",
        scope: "organization",
      },
    ];
    const docsRepoGateway = new FakeDocsRepositoryGateway();
    docsRepoGateway.prepareResult = {
      parentDirectory: "/app/repos/Mockly-Company",
      alreadyCloned: true,
    };
    const documentsGateway = new FakeDocumentsGateway();
    documentsGateway.sessionSnapshot.lastOpenedPath = null;
    const user = userEvent.setup();

    render(
      <App
        workspaceGateway={workspaceGateway}
        projectBoardGateway={projectGateway}
        docsRepositoryGateway={docsRepoGateway}
        documentsGateway={documentsGateway}
        preferencesRepository={new FakePreferencesRepository()}
      />,
    );

    // 1. Project + 소속 문서 저장소 연결
    await user.click(
      await screen.findByRole("button", { name: /Mockly Board/ }),
    );
    await user.click(
      await screen.findByRole("button", { name: /Mockly-Company\/Mockly/ }),
    );

    const switcher = await screen.findByRole("button", {
      name: /^워크스페이스 전환/,
    });
    await waitFor(() => {
      expect(switcher).toHaveTextContent("Mockly Board");
      expect(switcher).toHaveTextContent("문서 · Mockly-Company/Mockly");
    });
    expect(
      await screen.findByText("선택한 프로젝트 · Mockly Board"),
    ).toBeVisible();
    expect(screen.getByText("Mockly-Company #1")).toBeVisible();

    // 2. 사이드바에서 단독 문서 저장소 워크스페이스 추가
    await user.click(switcher);
    await user.click(
      await screen.findByRole("menuitem", { name: "새 워크스페이스 추가" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "새 워크스페이스 추가",
    });
    await user.click(
      within(dialog).getByRole("tab", { name: /문서 저장소만 관리/ }),
    );
    await user.click(
      await within(dialog).findByRole("button", {
        name: /Mockly-Company\/handbook/,
      }),
    );

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /^워크스페이스 전환/ }),
      ).toHaveTextContent("문서 전용 · Mockly-Company/handbook");
    });

    // 3. 단독 문서 모드에서 Board 탭으로 이동 시 친절한 보드 연결 안내 제공
    await user.click(screen.getByRole("link", { name: "Board" }));
    expect(
      await screen.findByText("문서 저장소 단독으로 관리 중인 워크스페이스입니다"),
    ).toBeVisible();
  });

  it("isolates AI CLI sessions per project workspace and preserves background terminals across switches", async () => {
    const workspaceGateway = FakeWorkspaceConnectionGateway.connected();
    const projectGateway = FakeProjectBoardGateway.empty();
    const docsRepoGateway = new FakeDocsRepositoryGateway();
    await docsRepoGateway.createProjectWorkspace(
      {
        id: "PVT_alpha",
        owner: "Mockly-Company",
        number: 1,
        title: "Alpha Project",
        scope: "organization",
      },
      { repositoryId: "R_alpha", fullName: "Mockly-Company/alpha-docs" },
    );
    await docsRepoGateway.createProjectWorkspace(
      {
        id: "PVT_beta",
        owner: "Mockly-Company",
        number: 2,
        title: "Beta Project",
        scope: "organization",
      },
      { repositoryId: "R_beta", fullName: "Mockly-Company/beta-docs" },
    );
    await docsRepoGateway.setActiveWorkspace("PVT_alpha");

    const documentsGateway = new FakeDocumentsGateway();
    documentsGateway.sessionSnapshot.lastOpenedPath = null;
    const aiGateway = new FakeAiGateway();
    const user = userEvent.setup();

    render(
      <App
        workspaceGateway={workspaceGateway}
        projectBoardGateway={projectGateway}
        docsRepositoryGateway={docsRepoGateway}
        documentsGateway={documentsGateway}
        aiGateway={aiGateway}
        preferencesRepository={new FakePreferencesRepository()}
      />,
    );

    const switcher = await screen.findByRole("button", {
      name: /^워크스페이스 전환/,
    });
    await waitFor(() =>
      expect(switcher).toHaveTextContent("Alpha Project"),
    );

    // Alpha Project에서 AI 화면으로 이동 후 Antigravity CLI 실행
    await user.click(screen.getByRole("link", { name: "AI" }));
    await user.click(await screen.findByRole("button", { name: "Antigravity" }));
    expect(
      await screen.findByRole("tab", { name: /Antigravity/ }),
    ).toBeInTheDocument();

    const aiNavLink = screen.getByRole("link", { name: /^AI/ });
    expect(within(aiNavLink).getByText("1")).toBeInTheDocument();

    // 사이드바에서 Beta Project로 전환
    await user.click(switcher);
    await user.click(
      await screen.findByRole("menuitemradio", { name: /Beta Project/ }),
    );

    const contextBar = await screen.findByRole("region", {
      name: "현재 작업 공간",
    });
    await waitFor(() =>
      expect(within(contextBar).getByText("선택한 프로젝트 · Beta Project")).toBeInTheDocument(),
    );
    expect(
      within(contextBar).getByText("문서 저장소 · Mockly-Company/beta-docs"),
    ).toBeInTheDocument();

    // Beta Project에서는 이전 Alpha의 CLI 탭이 보이지 않고 백그라운드 실행 안내가 표시된다
    expect(screen.queryByRole("tab", { name: /Antigravity/ })).toBeNull();
    expect(within(aiNavLink).queryByText("1")).toBeNull();
    expect(
      screen.getByText("다른 워크스페이스 AI 실행 중 1개"),
    ).toBeInTheDocument();

    // 다시 Alpha Project로 돌아오면 실행 중이던 Antigravity 탭이 그대로 복원된다
    await user.click(screen.getByRole("button", { name: /^워크스페이스 전환/ }));
    await user.click(
      await screen.findByRole("menuitemradio", { name: /Alpha Project/ }),
    );
    await waitFor(() =>
      expect(within(contextBar).getByText("선택한 프로젝트 · Alpha Project")).toBeInTheDocument(),
    );
    expect(
      await screen.findByRole("tab", { name: /Antigravity/ }),
    ).toBeInTheDocument();
    expect(aiGateway.terminalStops).toEqual([]);
  });

  it("lands on 내 대시보드 (/home) by default when at least one workspace is connected", async () => {
    const workspaceGateway = FakeWorkspaceConnectionGateway.connected();
    const docsRepoGateway = new FakeDocsRepositoryGateway();
    await docsRepoGateway.createProjectWorkspace(
      {
        id: "PVT_alpha",
        owner: "Mockly-Company",
        number: 1,
        title: "Alpha Project",
        scope: "organization",
      },
      { repositoryId: "R_alpha", fullName: "Mockly-Company/alpha-docs" },
    );
    await docsRepoGateway.setActiveWorkspace("PVT_alpha");

    const dashboardGateway = new FakePersonalDashboardGateway({
      viewerLogin: "hyeeun",
    });

    render(
      <App
        workspaceGateway={workspaceGateway}
        projectBoardGateway={FakeProjectBoardGateway.empty()}
        docsRepositoryGateway={docsRepoGateway}
        documentsGateway={new FakeDocumentsGateway()}
        personalDashboardGateway={dashboardGateway}
        preferencesRepository={new FakePreferencesRepository()}
      />,
    );

    const dashboardLink = await screen.findByRole("link", {
      name: /Dashboard/,
    });
    await waitFor(() =>
      expect(dashboardLink).toHaveAttribute("aria-current", "page"),
    );
  });

  it("renders shared not-found screen with 홈으로 이동 for unmatched hash routes instead of a blank white screen", async () => {
    const docsRepoGateway = new FakeDocsRepositoryGateway();
    await docsRepoGateway.createProjectWorkspace(
      {
        id: "PVT_alpha",
        owner: "Mockly-Company",
        number: 1,
        title: "Alpha Project",
        scope: "organization",
      },
      { repositoryId: "R_alpha", fullName: "Mockly-Company/alpha-docs" },
    );
    await docsRepoGateway.setActiveWorkspace("PVT_alpha");

    window.location.hash = "#/2026-11-15-unknown-toc";
    const user = userEvent.setup();
    render(
      <App
        workspaceGateway={FakeWorkspaceConnectionGateway.connected()}
        projectBoardGateway={FakeProjectBoardGateway.empty()}
        docsRepositoryGateway={docsRepoGateway}
        documentsGateway={new FakeDocumentsGateway()}
        personalDashboardGateway={new FakePersonalDashboardGateway({ viewerLogin: "hyeeun" })}
        preferencesRepository={new FakePreferencesRepository()}
      />,
    );

    expect(
      await screen.findByRole("heading", { level: 1, name: "요청한 화면을 찾을 수 없습니다" }),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "홈으로 이동" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "내 대시보드" }),
    ).toBeVisible();
    expect(window.location.hash).toBe("#/home");
  });

  it("keeps HashRouter on /documents when clicking TOC and in-document #hash links", async () => {
    const docsRepoGateway = new FakeDocsRepositoryGateway();
    await docsRepoGateway.createProjectWorkspace(
      {
        id: "PVT_alpha",
        owner: "Mockly-Company",
        number: 1,
        title: "Alpha Project",
        scope: "organization",
      },
      { repositoryId: "R_alpha", fullName: "Mockly-Company/alpha-docs" },
    );
    await docsRepoGateway.setActiveWorkspace("PVT_alpha");

    const documentsGateway = new FakeDocumentsGateway();
    const specSummary = {
      path: "docs/log.md",
      fileName: "log.md",
      title: "변경 로그",
      documentId: "log-1",
      frontmatterStatus: { status: "valid" as const },
      modifiedAtUnixMs: 1_721_000_000_000,
      size: 200,
    };
    documentsGateway.sessionSnapshot.catalog = {
      documents: [specSummary],
      roots: [{ kind: "document", summary: specSummary }],
    };
    documentsGateway.sessionSnapshot.lastOpenedPath = "docs/log.md";
    vi.spyOn(documentsGateway, "readDocument").mockResolvedValue({
      summary: specSummary,
      markdown: "# 변경 로그\n\n- [2026-11-14](#2026-11-14)\n\n## 2026-11-14\n\n반영 내역",
      properties: {},
      tableOfContents: [
        { level: 1, title: "변경 로그", id: "log-title" },
        { level: 2, title: "2026-11-14", id: "2026-11-14" },
      ],
      lastCommit: null,
    });

    window.location.hash = "#/documents";
    const user = userEvent.setup();
    render(
      <App
        workspaceGateway={FakeWorkspaceConnectionGateway.connected()}
        projectBoardGateway={FakeProjectBoardGateway.empty()}
        docsRepositoryGateway={docsRepoGateway}
        documentsGateway={documentsGateway}
        personalDashboardGateway={new FakePersonalDashboardGateway({ viewerLogin: "hyeeun" })}
        preferencesRepository={new FakePreferencesRepository()}
      />,
    );

    const tocNav = await screen.findByRole("navigation", { name: "목차" });
    await user.click(within(tocNav).getByRole("link", { name: "2026-11-14" }));
    expect(window.location.hash).toBe("#/documents");
    expect(screen.queryByRole("heading", { name: "요청한 화면을 찾을 수 없습니다" })).toBeNull();

    const docRegion = screen.getByRole("region", { name: "변경 로그" });
    const inlineDateLink = within(docRegion).getAllByRole("link", { name: "2026-11-14" })[0];
    await user.click(inlineDateLink);
    expect(window.location.hash).toBe("#/documents");
    expect(screen.queryByRole("heading", { name: "요청한 화면을 찾을 수 없습니다" })).toBeNull();
  });

  it("catches route render errors via AppErrorBoundary and recovers cleanly on 홈으로 이동", async () => {
    const docsRepoGateway = new FakeDocsRepositoryGateway();
    await docsRepoGateway.createProjectWorkspace(
      {
        id: "PVT_alpha",
        owner: "Mockly-Company",
        number: 1,
        title: "Alpha Project",
        scope: "organization",
      },
      { repositoryId: "R_alpha", fullName: "Mockly-Company/alpha-docs" },
    );
    await docsRepoGateway.setActiveWorkspace("PVT_alpha");

    let shouldCrash = true;
    const OriginalHomePage = HomePageModule.HomePage;
    const suppressWindowError = (event: ErrorEvent) => {
      event.preventDefault();
    };
    window.addEventListener("error", suppressWindowError);
    const spy = vi
      .spyOn(HomePageModule, "HomePage")
      .mockImplementation((...args: Parameters<typeof OriginalHomePage>) => {
        if (shouldCrash) {
          throw new Error("Rendered crash test");
        }
        return OriginalHomePage(...args);
      });
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const user = userEvent.setup();
    try {
      render(
        <App
          workspaceGateway={FakeWorkspaceConnectionGateway.connected()}
          projectBoardGateway={FakeProjectBoardGateway.empty()}
          docsRepositoryGateway={docsRepoGateway}
          documentsGateway={new FakeDocumentsGateway()}
          personalDashboardGateway={new FakePersonalDashboardGateway({ viewerLogin: "hyeeun" })}
          preferencesRepository={new FakePreferencesRepository()}
        />,
      );

      expect(
        await screen.findByRole("heading", {
          level: 1,
          name: "화면을 표시하는 중 문제가 발생했습니다",
        }),
      ).toBeVisible();
      shouldCrash = false;
      await user.click(screen.getByRole("button", { name: "홈으로 이동" }));
      expect(
        await screen.findByRole("heading", { level: 1, name: "내 대시보드" }),
      ).toBeVisible();
    } finally {
      spy.mockRestore();
      consoleErrorSpy.mockRestore();
      window.removeEventListener("error", suppressWindowError);
    }
  });

  it("resets the root AppErrorBoundary when window hash changes manually", async () => {
    const docsRepoGateway = new FakeDocsRepositoryGateway();
    await docsRepoGateway.createProjectWorkspace(
      {
        id: "PVT_alpha",
        owner: "Mockly-Company",
        number: 1,
        title: "Alpha Project",
        scope: "organization",
      },
      { repositoryId: "R_alpha", fullName: "Mockly-Company/alpha-docs" },
    );
    await docsRepoGateway.setActiveWorkspace("PVT_alpha");

    let shouldCrash = true;
    const OriginalAppRoutes = AppRoutesModule.AppRoutes;
    const suppressWindowError = (event: ErrorEvent) => {
      event.preventDefault();
    };
    window.addEventListener("error", suppressWindowError);
    const spy = vi
      .spyOn(AppRoutesModule, "AppRoutes")
      .mockImplementation((...args: Parameters<typeof OriginalAppRoutes>) => {
        if (shouldCrash) {
          throw new Error("Root boundary crash test");
        }
        return OriginalAppRoutes(...args);
      });
    const documentsGateway = new FakeDocumentsGateway();
    documentsGateway.sessionSnapshot.lastOpenedPath = null;
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      render(
        <App
          workspaceGateway={FakeWorkspaceConnectionGateway.connected()}
          projectBoardGateway={FakeProjectBoardGateway.empty()}
          docsRepositoryGateway={docsRepoGateway}
          documentsGateway={documentsGateway}
          personalDashboardGateway={new FakePersonalDashboardGateway({ viewerLogin: "hyeeun" })}
          preferencesRepository={new FakePreferencesRepository()}
        />,
      );

      expect(
        await screen.findByRole("heading", {
          level: 1,
          name: "화면을 표시하는 중 문제가 발생했습니다",
        }),
      ).toBeVisible();

      shouldCrash = false;
      window.location.hash = "#/documents";
      window.dispatchEvent(new HashChangeEvent("hashchange"));

      expect(
        await screen.findByRole("heading", { level: 1, name: "Documents" }),
      ).toBeVisible();
    } finally {
      spy.mockRestore();
      consoleErrorSpy.mockRestore();
      window.removeEventListener("error", suppressWindowError);
    }
  });
});
