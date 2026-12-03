import {
  act,
  cleanup,
  fireEvent,
  render as renderWithoutPreferences,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, useLocation } from "react-router-dom";
import {
  DocumentsProvider,
  useDocuments,
} from "@/features/documents/DocumentsProvider";
import { WorkspaceConnectionProvider } from "@/features/workspace-connection/WorkspaceConnectionProvider";
import { FakeWorkspaceConnectionGateway } from "@/test/FakeWorkspaceConnectionGateway";
import * as ActiveProjectModule from "@/features/active-project/ActiveProjectProvider";
import { FakeDocumentsGateway } from "@/test/FakeDocumentsGateway";
import { FakeDocsRepositoryGateway } from "@/test/FakeDocsRepositoryGateway";
import { FakeProjectBoardGateway } from "@/test/FakeProjectBoardGateway";
import { TestQueryProvider } from "@/test/queryTestUtils";
import { PreferencesProvider } from "@/features/preferences/PreferencesProvider";
import { FakePreferencesRepository } from "@/test/FakePreferencesRepository";
import { DocumentsPage } from "./DocumentsPage";
import type { ReactElement } from "react";

afterEach(cleanup);

function render(ui: ReactElement) {
  return renderWithoutPreferences(
    <TestQueryProvider>
      <PreferencesProvider repository={new FakePreferencesRepository()}>
        {ui}
      </PreferencesProvider>
    </TestQueryProvider>,
  );
}

function renderPage(gateway: FakeDocumentsGateway) {
  gateway.sessionSnapshot.lastOpenedPath = null;
  return render(
    <MemoryRouter>
      <DocumentsProvider gateway={gateway} searchDebounceMs={0}>
        <main aria-label="OkHub">
          <DocumentsPage />
        </main>
      </DocumentsProvider>
    </MemoryRouter>,
  );
}

describe("DocumentsPage", () => {
  it("keeps the Documents home focused on search and creation", async () => {
    const gateway = new FakeDocumentsGateway();
    renderPage(gateway);

    expect(await screen.findByRole("heading", { name: "Documents" })).toHaveClass(
      "font-[number:var(--font-weight-page-title)]",
    );
    expect(screen.getByRole("button", { name: "새 문서" })).toHaveClass(
      "h-[var(--control-height)]",
      "rounded-[var(--radius-md)]",
    );
    expect(screen.queryByRole("combobox", { name: "문서 작업 전환" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "모든 문서" })).not.toBeInTheDocument();
  });

  it("opens the same new-document dialog from the Documents-home text action", async () => {
    const gateway = new FakeDocumentsGateway();
    const user = userEvent.setup();
    renderPage(gateway);

    await user.click(await screen.findByRole("button", { name: "새 문서" }));

    expect(await screen.findByRole("dialog")).toHaveTextContent("새 문서");
  });

  it("keeps the new-document action in the search toolbar while results use the full page width", async () => {
    const gateway = new FakeDocumentsGateway();
    const view = renderPage(gateway);

    const search = await screen.findByRole("searchbox", { name: "문서 검색" });
    const newDocument = screen.getByRole("button", { name: "새 문서" });
    const toolbar = view.container.querySelector(".document-search__toolbar");
    const results = view.container.querySelector<HTMLElement>(".document-search__results");

    expect(toolbar).not.toBeNull();
    expect(results).not.toBeNull();
    expect(toolbar).toContainElement(search);
    expect(toolbar).toContainElement(newDocument);
    expect(toolbar).not.toContainElement(results);
  });

  it("renders the compact search home and opens a search result with its match", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.indexStatus = {
      status: "preparing",
      indexed: 3,
      total: 100,
    };
    gateway.searchResults = [
      {
        path: "docs/api.md",
        title: "API",
        matchField: "body",
        matchText: "응답 DTO",
        snippet: "응답 DTO 계약을 정의합니다.",
      },
    ];
    const user = userEvent.setup();
    renderPage(gateway);

    expect(await screen.findByRole("heading", { name: "Documents" })).toBeVisible();
    expect(screen.getByText("Guide")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Type|Status|Feature/ })).toBeNull();

    await user.type(screen.getByRole("searchbox", { name: "문서 검색" }), "api");
    await user.click(await screen.findByRole("button", { name: /API/ }));

    await waitFor(() =>
      expect(
        gateway.calls.filter((call) => call.method === "readDocument"),
      ).toContainEqual({
        method: "readDocument",
        args: [expect.any(String), expect.any(String), "docs/api.md"],
      }),
    );
  });

  it("focuses and scrolls the visible reader header for a title search match", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.searchResults = [
      {
        path: "docs/guide.md",
        title: "Guide",
        matchField: "title",
        matchText: "Guide",
        snippet: "Guide",
      },
    ];
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    const user = userEvent.setup();
    renderPage(gateway);

    await user.type(
      await screen.findByRole("searchbox", { name: "문서 검색" }),
      "Guide",
    );
    await user.click(await screen.findByRole("button", { name: /Guide/ }));

    const reader = await screen.findByRole("region", { name: "Guide" });
    const visibleHeader = reader.querySelector(".document-reader__header");
    expect(visibleHeader).not.toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(visibleHeader));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" });

    delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
  });

  it("renders a current-document notice after the reader header without displacing its title", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = "docs/guide.md";
    render(
      <MemoryRouter>
        <DocumentsProvider gateway={gateway} createId={() => gateway.sessionSnapshot.sessionId}>
          <main aria-label="OkHub"><DocumentsPage /></main>
        </DocumentsProvider>
      </MemoryRouter>,
    );
    await screen.findByRole("region", { name: "Guide" });
    const changedSummary = {
      ...gateway.guideCatalog.documents[0],
      modifiedAtUnixMs: gateway.guideCatalog.documents[0].modifiedAtUnixMs + 1,
      size: gateway.guideCatalog.documents[0].size + 1,
    };

    act(() => {
      gateway.emit({
        revision: 1,
        type: "tree_changed",
        sessionId: gateway.sessionSnapshot.sessionId,
        catalog: {
          documents: [changedSummary],
          roots: [{ kind: "document", summary: changedSummary }],
        },
      });
    });

    const notice = (await screen.findByText(
      "외부 변경사항을 반영했습니다.",
    )).closest('[role="alert"]');
    const reader = await screen.findByRole("region", { name: "Guide" });
    const header = reader.querySelector(".document-reader__header");

    expect(notice).not.toBeNull();
    if (!notice) throw new Error("expected the current-document notice alert");
    const canvas = reader.querySelector(".document-reader__canvas");
    expect(canvas?.firstElementChild).toBe(header);
    expect(notice.parentElement).toBe(canvas);
    expect(header?.nextElementSibling).toBe(notice);
  });

  it("does not nest a second main landmark inside the app shell", async () => {
    const gateway = new FakeDocumentsGateway();
    const view = renderPage(gateway);

    await screen.findByRole("heading", { name: "Documents" });
    expect(view.container.querySelectorAll("main")).toHaveLength(1);
  });

  it("offers retry when the local search cache is degraded", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.indexStatus = {
      status: "degraded",
      message: "검색 캐시를 사용할 수 없습니다.",
    };
    const user = userEvent.setup();
    renderPage(gateway);

    const feedback = (await screen.findByText(
      "검색 캐시를 사용할 수 없습니다.",
    )).closest("[data-feedback-variant]");
    expect(feedback).not.toBeNull();
    if (!feedback) throw new Error("expected index feedback banner");
    expect(feedback).toHaveAttribute("data-feedback-variant", "banner");
    expect(feedback).toHaveAttribute("data-feedback-tone", "warning");
    expect(feedback).toHaveAttribute("data-feedback-action-placement", "end");
    expect(feedback).toHaveTextContent(
      "검색 캐시를 사용할 수 없습니다.",
    );
    await user.click(screen.getByRole("button", { name: "다시 시도" }));
    expect(gateway.calls.some((call) => call.method === "refreshSession")).toBe(
      true,
    );
  });

  it("asks to choose a project for invalid document roots without one", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.startError = {
      code: "workspace_invalid",
      message: "설정한 문서 루트를 찾을 수 없습니다.",
      recovery: "open_workspace_file",
      details: {},
    };
    renderPage(gateway);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "설정한 문서 루트를 찾을 수 없습니다.",
    );
    expect(screen.getByText("프로젝트를 먼저 선택하세요")).toBeInTheDocument();
  });

  it("offers retry instead of Settings for a retryable start failure", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.startError = {
      code: "document_index_unavailable",
      message: "문서 검색을 준비하지 못했습니다.",
      recovery: "retry",
      details: {},
    };
    const user = userEvent.setup();
    renderPage(gateway);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "문서 검색을 준비하지 못했습니다.",
    );
    expect(screen.queryByRole("button", { name: "저장소 연결하기" })).toBeNull();
    gateway.startError = null;
    await user.click(screen.getByRole("button", { name: "다시 시도" }));
    await waitFor(() =>
      expect(
        gateway.calls.filter((call) => call.method === "startSession"),
      ).toHaveLength(2),
    );
    expect(await screen.findByText("Guide")).toBeVisible();
  });

  it("shows a selected-document read error with retry and home actions", async () => {
    const gateway = new FakeDocumentsGateway();
    const read = vi.spyOn(gateway, "readDocument").mockRejectedValue({
      code: "document_index_unavailable",
      message: "문서 파일을 읽지 못했습니다.",
      recovery: "retry",
      details: {},
    });
    const user = userEvent.setup();
    renderPage(gateway);

    await user.click(await screen.findByRole("button", { name: /Guide/ }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("문서 파일을 읽지 못했습니다.");
    expect(screen.queryByText("문서를 여는 중…")).toBeNull();
    await user.click(screen.getByRole("button", { name: "문서 다시 열기" }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await user.click(screen.getByRole("button", { name: "Documents 홈" }));
    expect(await screen.findByRole("searchbox", { name: "문서 검색" })).toBeVisible();
  });

  it("keeps matching title and path results available when body search is unavailable", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.deferSearch = true;
    const user = userEvent.setup();
    renderPage(gateway);

    fireEvent.change(
      await screen.findByRole("searchbox", { name: "문서 검색" }),
      { target: { value: "Guide" } },
    );
    await waitFor(() =>
      expect(
        gateway.calls.filter((call) => call.method === "searchDocuments"),
      ).toHaveLength(1),
    );
    const firstSearch = gateway.calls.find(
      (call) => call.method === "searchDocuments",
    )!;
    act(() => {
      gateway.rejectSearch(firstSearch.args[1] as string, {
        code: "document_index_unavailable",
        message: "본문 검색을 사용할 수 없습니다.",
        recovery: "retry",
        details: {},
      });
    });

    expect(await screen.findByRole("button", { name: /Guide/ })).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "검색 다시 시도" })).toBeNull();
  });

  it("returns to Documents home with a notice when a tree update removes the selected document", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = "docs/guide.md";
    render(
      <MemoryRouter>
        <DocumentsProvider gateway={gateway} createId={() => gateway.sessionSnapshot.sessionId}>
          <main aria-label="OkHub"><DocumentsPage /></main>
        </DocumentsProvider>
      </MemoryRouter>,
    );
    await screen.findByRole("region", { name: "Guide" });

    act(() => {
      gateway.emit({
        revision: 1,
        type: "tree_changed",
        sessionId: gateway.sessionSnapshot.sessionId,
        catalog: { documents: [], roots: [] },
      });
    });

    expect(await screen.findByRole("status")).toHaveTextContent(
      "선택한 문서가 삭제되었습니다.",
    );
    expect(screen.queryByRole("region", { name: "Guide" })).toBeNull();
  });

  it("clears a deleted-selection notice when the user opens a different document", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = "docs/guide.md";
    gateway.sessionSnapshot.catalog = {
      documents: [...gateway.guideCatalog.documents, ...gateway.apiCatalog.documents],
      roots: [...gateway.guideCatalog.roots, ...gateway.apiCatalog.roots],
    };
    render(
      <MemoryRouter>
        <DocumentsProvider gateway={gateway} createId={() => gateway.sessionSnapshot.sessionId}>
          <main aria-label="OkHub"><DocumentsPage /></main>
        </DocumentsProvider>
      </MemoryRouter>,
    );
    await screen.findByRole("region", { name: "Guide" });

    act(() => {
      gateway.emit({
        revision: 1,
        type: "tree_changed",
        sessionId: gateway.sessionSnapshot.sessionId,
        catalog: gateway.apiCatalog,
      });
    });
    expect(await screen.findByRole("status")).toHaveTextContent(
      "선택한 문서가 삭제되었습니다.",
    );

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /API/ }));
    await waitFor(() =>
      expect(screen.queryByRole("alert")).toBeNull(),
    );
    expect(await screen.findByRole("region", { name: "API" })).toBeVisible();
  });

  it("offers the docs repository picker when the active project has none", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    const spy = vi
      .spyOn(ActiveProjectModule, "useOptionalActiveProject")
      .mockReturnValue({
        docsMissing: true,
        activeProjectId: "project-1",
        selectProject: vi.fn(async () => {}),
      } as unknown as ActiveProjectModule.ActiveProjectContextValue);
    try {
      render(
        <MemoryRouter>
          <DocumentsProvider gateway={gateway} searchDebounceMs={0}>
            <DocumentsPage
              docsRepositoryGateway={new FakeDocsRepositoryGateway()}
              repositoryGateway={FakeWorkspaceConnectionGateway.connected()}
            />
          </DocumentsProvider>
        </MemoryRouter>,
      );

      expect(
        await screen.findByRole("group", { name: "문서 저장소 선택" }),
      ).toBeVisible();
      expect(screen.queryByRole("button", { name: "저장소 연결하기" })).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("warns while the connected docs repository is not in OKF format", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    const repositories = FakeWorkspaceConnectionGateway.connected();
    const current = repositories.currentWorkspace;
    if (current?.status !== "connected") throw new Error("connected fixture expected");
    repositories.currentWorkspace = { ...current, okf: false };
    render(
      <MemoryRouter>
        <DocumentsProvider gateway={gateway} searchDebounceMs={0}>
          <DocumentsPage
            docsRepositoryGateway={new FakeDocsRepositoryGateway()}
            repositoryGateway={repositories}
          />
        </DocumentsProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByText("OKF 형식에 맞지 않는 저장소입니다."),
    ).toBeVisible();
  });

  it("hides catalog and reader entry when the active project has no docs mapping", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = "docs/guide.md";
    const connectionGateway = FakeWorkspaceConnectionGateway.connected();
    const spy = vi
      .spyOn(ActiveProjectModule, "useOptionalActiveProject")
      .mockReturnValue({
        docsMissing: true,
      } as ActiveProjectModule.ActiveProjectContextValue);
    try {
      render(
        <MemoryRouter>
          <WorkspaceConnectionProvider gateway={connectionGateway}>
            <DocumentsProvider gateway={gateway} searchDebounceMs={0}>
              <main aria-label="OkHub">
                <DocumentsPage />
              </main>
            </DocumentsProvider>
          </WorkspaceConnectionProvider>
        </MemoryRouter>,
      );

      expect(await screen.findByText("프로젝트를 먼저 선택하세요")).toBeVisible();
      expect(screen.queryByRole("button", { name: "저장소 연결하기" })).toBeNull();
      expect(screen.queryByRole("searchbox", { name: "문서 검색" })).toBeNull();
      expect(screen.queryByRole("button", { name: "새 문서" })).toBeNull();
      expect(screen.queryByText("Guide")).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps untrusted Markdown inert when a document is opened from the Documents page", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    vi.spyOn(gateway, "readDocument").mockResolvedValue({
      summary: gateway.guideCatalog.documents[0],
      markdown:
        '# Guide\n\n<img src=x onerror="alert(1)">\n\n[bad](javascript:alert(2))',
      properties: {},
      tableOfContents: [],
      lastCommit: null,
    });
    const user = userEvent.setup();
    const view = renderPage(gateway);

    await user.click(await screen.findByRole("button", { name: /Guide/ }));

    expect(await screen.findByText(/<img src=x/)).toBeVisible();
    expect(screen.getByRole("link", { name: "bad" })).toHaveAttribute("href", "#");
    expect(view.container.querySelector("script")).toBeNull();
    expect(view.container.querySelector("img[src='x']")).toBeNull();
    expect(gateway.openedUrls).toEqual([]);
  });

  it("renders the unified workspace setup flow instead of a dead-end error when no workspaces exist", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.startError = {
      code: "workspace_missing",
      message: "워크스페이스가 연결되지 않았습니다.",
      recovery: "open_workspace_file",
      details: {},
    };
    const connectionGateway = FakeWorkspaceConnectionGateway.disconnected();
    const projectGateway = new FakeProjectBoardGateway();
    const docsRepoGateway = new FakeDocsRepositoryGateway();

    render(
      <MemoryRouter>
        <WorkspaceConnectionProvider gateway={connectionGateway}>
          <ActiveProjectModule.ActiveProjectProvider
            projectGateway={projectGateway}
            docsRepositoryGateway={docsRepoGateway}
          >
            <DocumentsProvider gateway={gateway} searchDebounceMs={0}>
              <main aria-label="OkHub">
                <DocumentsPage
                  docsRepositoryGateway={docsRepoGateway}
                  repositoryGateway={connectionGateway}
                />
              </main>
            </DocumentsProvider>
          </ActiveProjectModule.ActiveProjectProvider>
        </WorkspaceConnectionProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByText("GitHub에 로그인하고 문서 워크스페이스를 시작하세요"),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "GitHub로 로그인" }),
    ).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows read-only workspace context without duplicate management buttons and prompts inline only when docs are missing", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    const connectionGateway = FakeWorkspaceConnectionGateway.connected();
    const projectGateway = new FakeProjectBoardGateway();
    const docsRepoGateway = new FakeDocsRepositoryGateway();
    docsRepoGateway.workspaces = [
      {
        id: "project:PVT_1",
        title: "Mockly 기획 보드",
        project: {
          id: "PVT_1",
          owner: "Mockly-Company",
          number: 1,
          title: "Mockly 기획 보드",
          scope: "organization",
        },
        docsRepository: {
          repositoryId: "R_1",
          fullName: "Mockly-Company/Mockly",
        },
      },
      {
        id: "docs:Mockly-Company/handbook",
        title: "Mockly-Company/handbook",
        project: null,
        docsRepository: {
          repositoryId: "R_2",
          fullName: "Mockly-Company/handbook",
        },
      },
      {
        id: "project:PVT_2",
        title: "문서 미연결 보드",
        project: {
          id: "PVT_2",
          owner: "Mockly-Company",
          number: 2,
          title: "문서 미연결 보드",
          scope: "organization",
        },
        docsRepository: null,
      },
    ];
    docsRepoGateway.activeWorkspaceId = "project:PVT_1";

    function WorkspaceSwitcherButtons() {
      const { selectWorkspace } = ActiveProjectModule.useActiveProject();
      return (
        <div>
          <button
            type="button"
            onClick={() => void selectWorkspace("docs:Mockly-Company/handbook")}
          >
            switch-standalone
          </button>
          <button
            type="button"
            onClick={() => void selectWorkspace("project:PVT_2")}
          >
            switch-missing-docs
          </button>
        </div>
      );
    }

    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <WorkspaceConnectionProvider gateway={connectionGateway}>
          <ActiveProjectModule.ActiveProjectProvider
            projectGateway={projectGateway}
            docsRepositoryGateway={docsRepoGateway}
          >
            <DocumentsProvider gateway={gateway} searchDebounceMs={0}>
              <WorkspaceSwitcherButtons />
              <main aria-label="OkHub">
                <DocumentsPage
                  docsRepositoryGateway={docsRepoGateway}
                  repositoryGateway={connectionGateway}
                />
              </main>
            </DocumentsProvider>
          </ActiveProjectModule.ActiveProjectProvider>
        </WorkspaceConnectionProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("searchbox", { name: "문서 검색" }),
    ).toBeVisible();
    expect(
      await screen.findByRole("region", { name: "현재 작업 공간" }),
    ).toBeVisible();
    expect(screen.getByText("선택한 프로젝트 · Mockly 기획 보드")).toBeVisible();
    expect(screen.getByText("문서 저장소 · Mockly-Company/Mockly")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "워크스페이스 설정" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "다른 저장소 연결" }),
    ).toBeNull();

    await user.click(screen.getByRole("button", { name: "switch-standalone" }));

    expect(await screen.findByText("문서 전용")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Project 보드 연결" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "워크스페이스 설정" }),
    ).toBeNull();

    await user.click(
      screen.getByRole("button", { name: "switch-missing-docs" }),
    );

    expect(
      await screen.findByText("Mockly-Company #2"),
    ).toBeVisible();
    expect(
      screen.getByText(/문서 미연결 보드.*문서 저장소를 선택하세요/),
    ).toBeVisible();
  });

  it("deep-links /documents?pr= directly into the PR review view even if a document was previously open", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = gateway.guideCatalog.documents[0].path;
    gateway.openPullRequests = [
      {
        number: 17,
        title: "docs(v2): 기획 로드맵 및 기능 명세 제안",
        body: "변경 설명",
        htmlUrl: "https://github.com/Mockly-Company/Mockly/pull/17",
        authorLogin: "alice",
        headRef: "draft/alice/roadmap",
        headSha: "head17",
        baseRef: "main",
        baseSha: "base17",
        isDraft: false,
        mergeable: true,
        updatedAt: "2026-11-14T00:00:00Z",
      },
    ];
    gateway.pullRequestDetails.set(17, {
      pullRequest: gateway.openPullRequests[0],
      viewerLogin: "hyeeun",
      documents: [
        {
          path: "docs/product/roadmap-v2.md",
          title: "OkHub v2 로드맵",
          status: "modified",
          baseMarkdown: "# 기존",
          headMarkdown: "# 변경",
          companionHtml: "<!doctype html><html><body><h1>PR Review HTML</h1></body></html>",
          hasCompanionHtml: true,
        },
      ],
    });

    render(
      <MemoryRouter initialEntries={["/documents?pr=17"]}>
        <DocumentsProvider gateway={gateway} searchDebounceMs={0}>
          <main aria-label="OkHub">
            <DocumentsPage />
          </main>
        </DocumentsProvider>
      </MemoryRouter>,
    );

    const prSection = await screen.findByRole("region", {
      name: "열린 기획 PR 검토 및 승인",
    });
    expect(
      await within(prSection).findByRole("heading", {
        name: "docs(v2): 기획 로드맵 및 기능 명세 제안",
      }),
    ).toBeVisible();
  });

  it("deep-links /documents?doc= directly into the requested document reader", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    const guide = gateway.guideCatalog.documents[0];

    render(
      <MemoryRouter initialEntries={[`/documents?doc=${encodeURIComponent(guide.path)}`]}>
        <DocumentsProvider gateway={gateway} searchDebounceMs={0}>
          <main aria-label="OkHub">
            <DocumentsPage />
          </main>
        </DocumentsProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("region", { name: guide.title }),
    ).toBeVisible();
  });

  it("ignores nonexistent ?pr= deep-links (S20) and clears ?doc= when paired with ?pr= (S21)", async () => {
    function SearchEcho() {
      const location = useLocation();
      return <span data-testid="search-echo">{location.search}</span>;
    }

    const gatewayMissing = new FakeDocumentsGateway();
    gatewayMissing.openPullRequests = [];
    const detailSpy = vi.spyOn(gatewayMissing, "getDocsPullRequestDetail");

    const { unmount } = render(
      <MemoryRouter initialEntries={["/documents?pr=999"]}>
        <DocumentsProvider gateway={gatewayMissing} searchDebounceMs={0}>
          <main aria-label="OkHub">
            <DocumentsPage />
            <SearchEcho />
          </main>
        </DocumentsProvider>
      </MemoryRouter>,
    );

    await screen.findByRole("heading", { level: 1, name: "Documents" });
    await waitFor(() => {
      expect(screen.getByTestId("search-echo")).toHaveTextContent(/^$/);
    });
    expect(detailSpy).not.toHaveBeenCalled();
    unmount();

    const gateway = new FakeDocumentsGateway();
    const guide = gateway.guideCatalog.documents[0];
    gateway.openPullRequests = [
      {
        number: 17,
        title: "docs(v2): 동시 딥링크 우선순위 검증 PR",
        body: "설명",
        htmlUrl: "https://github.com/Mockly-Company/Mockly/pull/17",
        authorLogin: "alice",
        headRef: "draft/alice/spec",
        headSha: "head17",
        baseRef: "main",
        baseSha: "base17",
        isDraft: false,
        mergeable: true,
        updatedAt: "2026-11-14T00:00:00Z",
      },
    ];
    gateway.pullRequestDetails.set(17, {
      pullRequest: gateway.openPullRequests[0],
      viewerLogin: "hyeeun",
      documents: [
        {
          path: "docs/product/spec.md",
          title: "기획 명세",
          status: "modified",
          baseMarkdown: "# 전",
          headMarkdown: "# 후",
          companionHtml: "<!doctype html><html><body><h1>Spec</h1></body></html>",
          hasCompanionHtml: true,
        },
      ],
    });
    const selectSpy = vi.spyOn(gateway, "readDocument");

    render(
      <MemoryRouter initialEntries={[`/documents?pr=17&doc=${encodeURIComponent(guide.path)}`]}>
        <DocumentsProvider gateway={gateway} searchDebounceMs={0}>
          <main aria-label="OkHub">
            <DocumentsPage />
            <SearchEcho />
          </main>
        </DocumentsProvider>
      </MemoryRouter>,
    );

    const prSection = await screen.findByRole("region", {
      name: "열린 기획 PR 검토 및 승인",
    });
    expect(
      await within(prSection).findByRole("heading", {
        name: "docs(v2): 동시 딥링크 우선순위 검증 PR",
      }),
    ).toBeVisible();
    await waitFor(() => {
      expect(screen.getByTestId("search-echo")).toHaveTextContent(/^$/);
    });
    expect(selectSpy).not.toHaveBeenCalledWith(guide.path);
  });

  it("keeps the currently open document open when ?pr= does not exist (M9)", async () => {
    function SearchEcho() {
      const location = useLocation();
      return <span data-testid="search-echo">{location.search}</span>;
    }

    const gateway = new FakeDocumentsGateway();
    const guide = gateway.guideCatalog.documents[0];
    gateway.sessionSnapshot.lastOpenedPath = guide.path;
    gateway.openPullRequests = [];

    render(
      <MemoryRouter initialEntries={["/documents?pr=999"]}>
        <DocumentsProvider gateway={gateway} searchDebounceMs={0}>
          <main aria-label="OkHub">
            <DocumentsPage />
            <SearchEcho />
          </main>
        </DocumentsProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("region", { name: guide.title }),
    ).toBeVisible();
    await waitFor(() => {
      expect(screen.getByTestId("search-echo")).toHaveTextContent(/^$/);
    });
    expect(
      screen.getByRole("region", { name: guide.title }),
    ).toBeVisible();
  });

  it("preserves ?pr= query parameter when open PR list fails instead of dropping the deep link (M10, M11)", async () => {
    function SearchEcho() {
      const location = useLocation();
      return <span data-testid="search-echo">{location.search}</span>;
    }

    const gateway = new FakeDocumentsGateway();
    const guide = gateway.guideCatalog.documents[0];
    const prListSpy = vi
      .spyOn(gateway, "listDocsPullRequests")
      .mockRejectedValue(new Error("network timeout"));

    const { unmount } = render(
      <MemoryRouter initialEntries={["/documents?pr=17"]}>
        <DocumentsProvider gateway={gateway} searchDebounceMs={0}>
          <main aria-label="OkHub">
            <DocumentsPage />
            <SearchEcho />
          </main>
        </DocumentsProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(prListSpy).toHaveBeenCalled();
    });
    expect(screen.getByTestId("search-echo")).toHaveTextContent("?pr=17");
    unmount();

    const gatewayWithDoc = new FakeDocumentsGateway();
    gatewayWithDoc.sessionSnapshot.lastOpenedPath = guide.path;
    const docPrListSpy = vi
      .spyOn(gatewayWithDoc, "listDocsPullRequests")
      .mockRejectedValue(new Error("network timeout"));

    render(
      <MemoryRouter initialEntries={["/documents?pr=17"]}>
        <DocumentsProvider gateway={gatewayWithDoc} searchDebounceMs={0}>
          <main aria-label="OkHub">
            <DocumentsPage />
            <SearchEcho />
          </main>
        </DocumentsProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("region", { name: guide.title }),
    ).toBeVisible();
    await waitFor(() => {
      expect(docPrListSpy).toHaveBeenCalled();
    });
    expect(screen.getByTestId("search-echo")).toHaveTextContent("?pr=17");
  });

  it("supports ?view=markdown and .html ?doc= paths in Documents deep links", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    const specDoc = {
      summary: {
        path: "docs/specs/screen-spec.md",
        fileName: "screen-spec.md",
        title: "화면명세서",
        documentId: "spec-1",
        frontmatterStatus: { status: "valid" as const },
        modifiedAtUnixMs: 1_721_000_000_000,
        size: 100,
      },
      markdown: "# 화면명세서\n\n마크다운 원문 본문",
      properties: {},
      tableOfContents: [{ level: 1, title: "화면명세서", id: "spec-heading" }],
      lastCommit: null,
      companionHtml: {
        path: "docs/specs/screen-spec.html",
        html: "<!doctype html><html><body><h1>HTML 화면명세서</h1></body></html>",
        modifiedAtUnixMs: 1_721_000_000_500,
      },
      htmlSyncStatus: "in_sync" as const,
    };
    const readSpy = vi.spyOn(gateway, "readDocument").mockResolvedValue(specDoc);

    const view1 = render(
      <MemoryRouter initialEntries={["/documents?doc=docs%2Fspecs%2Fscreen-spec.md&view=markdown"]}>
        <DocumentsProvider gateway={gateway} searchDebounceMs={0}>
          <main aria-label="OkHub">
            <DocumentsPage />
          </main>
        </DocumentsProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("tab", { name: "원문 (.md)" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(await screen.findByText("마크다운 원문 본문")).toBeVisible();
    view1.unmount();

    readSpy.mockClear();
    render(
      <MemoryRouter initialEntries={["/documents?doc=docs%2Fspecs%2Fscreen-spec.html"]}>
        <DocumentsProvider gateway={gateway} searchDebounceMs={0}>
          <main aria-label="OkHub">
            <DocumentsPage />
          </main>
        </DocumentsProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(readSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        "docs/specs/screen-spec.md",
      );
    });
    expect(
      await screen.findByRole("tab", { name: "사람용 보기 (.html)" }),
    ).toHaveAttribute("aria-selected", "true");
  });

  it("resets preferredViewMode after consuming ?view=markdown so subsequent document selections default to HTML", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    const specSummary = {
      path: "docs/domains/dashboard/screen-spec.md",
      fileName: "screen-spec.md",
      title: "대시보드 화면명세서",
      documentId: "spec-1",
      frontmatterStatus: { status: "valid" as const },
      docType: "Screen Spec",
      domain: "dashboard",
      hasCompanionHtml: true,
      modifiedAtUnixMs: 1_721_000_000_000,
      size: 100,
    };
    const otherSummary = {
      path: "docs/domains/documents/screen-spec.md",
      fileName: "screen-spec.md",
      title: "문서 화면명세서",
      documentId: "spec-2",
      frontmatterStatus: { status: "valid" as const },
      docType: "Screen Spec",
      domain: "documents",
      hasCompanionHtml: true,
      modifiedAtUnixMs: 1_721_000_001_000,
      size: 120,
    };
    gateway.sessionSnapshot.catalog = {
      documents: [specSummary, otherSummary],
      roots: [],
    };
    vi.spyOn(gateway, "readDocument").mockImplementation(async (_sid, _rid, docPath) => {
      if (docPath === specSummary.path) {
        return {
          summary: specSummary,
          markdown: "# 대시보드 화면명세서\n\n원문 본문",
          properties: {},
          tableOfContents: [],
          lastCommit: null,
          companionHtml: {
            path: "docs/domains/dashboard/screen-spec.html",
            html: "<!doctype html><html><body><h1>대시보드 HTML</h1></body></html>",
            modifiedAtUnixMs: 1_721_000_000_500,
          },
          htmlSyncStatus: "in_sync",
        };
      }
      return {
        summary: otherSummary,
        markdown: "# 문서 화면명세서\n\n다른 원문 본문",
        properties: {},
        tableOfContents: [],
        lastCommit: null,
        companionHtml: {
          path: "docs/domains/documents/screen-spec.html",
          html: "<!doctype html><html><body><h1>문서 HTML</h1></body></html>",
          modifiedAtUnixMs: 1_721_000_001_500,
        },
        htmlSyncStatus: "in_sync",
      };
    });

    function BackToHomeControl() {
      const { state, showDocumentsHome } = useDocuments();
      return state.selectedPath ? (
        <button type="button" onClick={showDocumentsHome}>
          목록으로 돌아가기
        </button>
      ) : null;
    }

    const user = userEvent.setup();
    render(
      <MemoryRouter
        initialEntries={[
          "/documents?doc=docs%2Fdomains%2Fdashboard%2Fscreen-spec.md&view=markdown",
        ]}
      >
        <DocumentsProvider gateway={gateway} searchDebounceMs={0}>
          <BackToHomeControl />
          <main aria-label="OkHub">
            <DocumentsPage />
          </main>
        </DocumentsProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("tab", { name: "원문 (.md)" }),
    ).toHaveAttribute("aria-selected", "true");

    await user.click(screen.getByRole("button", { name: "목록으로 돌아가기" }));
    const nextDocButton = await screen.findByRole("button", {
      name: /문서 화면명세서/,
    });
    await user.click(nextDocButton);

    expect(
      await screen.findByRole("tab", { name: "사람용 보기 (.html)" }),
    ).toHaveAttribute("aria-selected", "true");
  });

  it("renders structured domain groups and opens NewDocumentDialog prefilled for a domain folder", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    const docsCatalog = {
      documents: [
        {
          path: "docs/domains/documents/prd.md",
          fileName: "prd.md",
          title: "문서 도메인 PRD",
          documentId: null,
          frontmatterStatus: { status: "valid" as const },
          docType: "Product Spec",
          domain: "documents",
          hasCompanionHtml: true,
          modifiedAtUnixMs: 1,
          size: 100,
        },
        {
          path: "docs/domains/dashboard/screen-spec.md",
          fileName: "screen-spec.md",
          title: "대시보드 화면명세",
          documentId: null,
          frontmatterStatus: { status: "valid" as const },
          docType: "Screen Spec",
          domain: "dashboard",
          hasCompanionHtml: false,
          modifiedAtUnixMs: 1,
          size: 100,
        },
      ],
      roots: [],
    };
    gateway.sessionSnapshot.catalog = docsCatalog;
    const user = userEvent.setup();

    render(
      <MemoryRouter initialEntries={["/documents"]}>
        <DocumentsProvider gateway={gateway} searchDebounceMs={0}>
          <main aria-label="OkHub">
            <DocumentsPage />
          </main>
        </DocumentsProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("heading", { level: 2, name: "Documents (문서)" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 2, name: "Dashboard (대시보드)" }),
    ).toBeVisible();

    await user.click(
      screen.getByRole("button", { name: "docs/domains/documents 폴더에 새 문서" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByRole("button", { name: "저장 폴더 선택" }),
    ).toHaveTextContent("docs / domains / documents");
  });

  it("normalizes backslashes and ./ prefixes on .html deep-links before calling readDocument", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    const specDoc = {
      summary: {
        path: "docs/domains/dashboard/screen-spec.md",
        fileName: "screen-spec.md",
        title: "대시보드 화면명세",
        documentId: "spec-norm",
        frontmatterStatus: { status: "valid" as const },
        modifiedAtUnixMs: 1_721_000_000_000,
        size: 100,
      },
      markdown: "# 대시보드 화면명세\n\n원문",
      properties: {},
      tableOfContents: [],
      lastCommit: null,
      companionHtml: {
        path: "docs/domains/dashboard/screen-spec.html",
        html: "<!doctype html><html><body><h1>대시보드 HTML</h1></body></html>",
        modifiedAtUnixMs: 1_721_000_000_500,
      },
      htmlSyncStatus: "in_sync" as const,
    };
    const readSpy = vi.spyOn(gateway, "readDocument").mockResolvedValue(specDoc);

    render(
      <MemoryRouter
        initialEntries={[
          "/documents?doc=%20.%5Cdocs%5Cdomains%5Cdashboard%5Cscreen-spec.html%20",
        ]}
      >
        <DocumentsProvider gateway={gateway} searchDebounceMs={0}>
          <main aria-label="OkHub">
            <DocumentsPage />
          </main>
        </DocumentsProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(readSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        "docs/domains/dashboard/screen-spec.md",
      );
    });
    expect(
      await screen.findByRole("tab", { name: "사람용 보기 (.html)" }),
    ).toHaveAttribute("aria-selected", "true");
  });

  it("maintains workbench tabs, back/forward history, and new-window popout actions", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    gateway.sessionSnapshot.catalog = {
      documents: [
        {
          path: "docs/domains/documents/prd.md",
          fileName: "prd.md",
          title: "문서 도메인 PRD",
          documentId: null,
          frontmatterStatus: { status: "valid" },
          docType: "Product Spec",
          domain: "documents",
          hasCompanionHtml: false,
          modifiedAtUnixMs: 1,
          size: 100,
        },
        {
          path: "docs/domains/documents/screen-spec.md",
          fileName: "screen-spec.md",
          title: "문서 도메인 화면명세서",
          documentId: null,
          frontmatterStatus: { status: "valid" },
          docType: "Screen Spec",
          domain: "documents",
          hasCompanionHtml: false,
          modifiedAtUnixMs: 2,
          size: 120,
        },
      ],
      roots: [],
    };
    const user = userEvent.setup();
    renderPage(gateway);

    await user.click(
      await screen.findByRole("button", { name: /문서 도메인 PRD/ }),
    );
    expect(
      await screen.findByRole("heading", { level: 1, name: "문서 도메인 PRD" }),
    ).toBeVisible();

    const tabsNav = screen.getByRole("navigation", { name: "열린 문서 탭" });
    await user.click(within(tabsNav).getByRole("tab", { name: "문서 맵" }));
    await user.click(
      await screen.findByRole("button", { name: /문서 도메인 화면명세서/ }),
    );
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "문서 도메인 화면명세서",
      }),
    ).toBeVisible();

    const updatedTabsNav = screen.getByRole("navigation", { name: "열린 문서 탭" });
    const prdTab = within(updatedTabsNav).getByRole("tab", { name: "문서 도메인 PRD" });
    const specTab = within(updatedTabsNav).getByRole("tab", {
      name: "문서 도메인 화면명세서",
    });
    expect(prdTab).toHaveAttribute("aria-selected", "false");
    expect(prdTab).toHaveAttribute("tabindex", "-1");
    expect(specTab).toHaveAttribute("aria-selected", "true");
    expect(specTab).toHaveAttribute("tabindex", "0");
    expect(specTab).toHaveAttribute("aria-controls", "documents-workbench-panel");
    expect(
      screen.getByRole("tabpanel", { name: "문서 도메인 화면명세서" }),
    ).toHaveAttribute("tabindex", "0");

    // Keyboard navigation moves across tablist with ArrowLeft/Home/End.
    specTab.focus();
    await user.keyboard("{ArrowLeft}");
    expect(
      await screen.findByRole("heading", { level: 1, name: "문서 도메인 PRD" }),
    ).toBeVisible();
    await user.keyboard("{Home}");
    expect(
      await screen.findByRole("heading", { name: "Documents" }),
    ).toBeVisible();
    await user.keyboard("{End}");
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "문서 도메인 화면명세서",
      }),
    ).toBeVisible();

    // Back / Forward history moves across visited documents & map home.
    await user.click(
      within(updatedTabsNav).getByRole("button", { name: "이전 문서" }),
    );
    expect(
      await screen.findByRole("heading", { name: "Documents" }),
    ).toBeVisible();

    await user.click(
      within(screen.getByRole("navigation", { name: "열린 문서 탭" })).getByRole(
        "button",
        { name: "다음 문서" },
      ),
    );
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "문서 도메인 화면명세서",
      }),
    ).toBeVisible();

    // Popout opens current document in an independent OS window.
    const popoutButton = within(
      screen.getByRole("navigation", { name: "열린 문서 탭" }),
    ).getByRole("button", { name: "새 창으로 열기" });
    expect(popoutButton).not.toHaveTextContent(/\S/);
    await user.click(popoutButton);
    expect(gateway.openedWindows).toContainEqual({
      path: "docs/domains/documents/screen-spec.md",
      viewMode: undefined,
      title: "문서 도메인 화면명세서",
    });

    // Closing the active tab selects the neighbor tab.
    const activeTabGroup = within(
      screen.getByRole("navigation", { name: "열린 문서 탭" }),
    )
      .getByRole("tab", { name: "문서 도메인 화면명세서" })
      .closest<HTMLElement>(".document-workbench-tab-group")!;
    // The close button is pointer-only: a tablist may only own tabs (aria-required-children).
    expect(
      within(activeTabGroup).queryByRole("button", {
        name: "문서 도메인 화면명세서 탭 닫기",
      }),
    ).not.toBeInTheDocument();
    await user.click(
      within(activeTabGroup).getByLabelText("문서 도메인 화면명세서 탭 닫기"),
    );
    expect(
      await screen.findByRole("heading", { level: 1, name: "문서 도메인 PRD" }),
    ).toBeVisible();

    // Regression (M7): after back/forward, the next normal navigation is still recorded,
    // so "이전 문서" returns to the screen spec instead of skipping to the map home.
    await user.click(
      within(screen.getByRole("navigation", { name: "열린 문서 탭" })).getByRole(
        "button",
        { name: "이전 문서" },
      ),
    );
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "문서 도메인 화면명세서",
      }),
    ).toBeVisible();
  });
  it("moves back two entries when 이전 문서 is clicked twice before re-render (S21)", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    gateway.sessionSnapshot.catalog = {
      documents: [
        {
          path: "docs/domains/documents/prd.md",
          fileName: "prd.md",
          title: "문서 도메인 PRD",
          documentId: null,
          frontmatterStatus: { status: "valid" },
          docType: "Product Spec",
          domain: "documents",
          hasCompanionHtml: false,
          modifiedAtUnixMs: 1,
          size: 100,
        },
        {
          path: "docs/domains/documents/screen-spec.md",
          fileName: "screen-spec.md",
          title: "문서 도메인 화면명세서",
          documentId: null,
          frontmatterStatus: { status: "valid" },
          docType: "Screen Spec",
          domain: "documents",
          hasCompanionHtml: false,
          modifiedAtUnixMs: 2,
          size: 120,
        },
      ],
      roots: [],
    };
    const user = userEvent.setup();
    renderPage(gateway);

    await user.click(
      await screen.findByRole("button", { name: /문서 도메인 PRD/ }),
    );
    expect(
      await screen.findByRole("heading", { level: 1, name: "문서 도메인 PRD" }),
    ).toBeVisible();
    const tabsNav = screen.getByRole("navigation", { name: "열린 문서 탭" });
    await user.click(within(tabsNav).getByRole("tab", { name: "문서 맵" }));
    await user.click(
      await screen.findByRole("button", { name: /문서 도메인 화면명세서/ }),
    );
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "문서 도메인 화면명세서",
      }),
    ).toBeVisible();

    // History: [home, PRD, home, spec]. Two clicks in one batch must land on PRD, not home.
    const backButton = within(
      screen.getByRole("navigation", { name: "열린 문서 탭" }),
    ).getByRole("button", { name: "이전 문서" });
    act(() => {
      fireEvent.click(backButton);
      fireEvent.click(backButton);
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: "문서 도메인 PRD" }),
    ).toBeVisible();

    // Keyboard users close the focused tab with Delete; focus follows the next selected tab.
    const prdTab = within(
      screen.getByRole("navigation", { name: "열린 문서 탭" }),
    ).getByRole("tab", { name: "문서 도메인 PRD" });
    prdTab.focus();
    await user.keyboard("{Delete}");
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "문서 도메인 화면명세서",
      }),
    ).toBeVisible();
    expect(
      screen.queryByRole("tab", { name: "문서 도메인 PRD" }),
    ).not.toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.getByRole("tab", { name: "문서 도메인 화면명세서" }),
      ).toHaveFocus(),
    );
  });
});

