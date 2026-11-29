import { MemoryRouter, Route, Routes } from "react-router-dom";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceConnectionProvider } from "@/features/workspace-connection/WorkspaceConnectionProvider";
import { DocumentsProvider } from "@/features/documents/DocumentsProvider";
import { FakeDocumentsGateway } from "@/test/FakeDocumentsGateway";
import { FakeWorkspaceConnectionGateway } from "@/test/FakeWorkspaceConnectionGateway";
import { TestQueryProvider } from "@/test/queryTestUtils";
import { AppShell } from "./AppShell";

function renderShell(
  initialEntry = "/",
  gateway = FakeWorkspaceConnectionGateway.connected(),
) {
  return render(
    <TestQueryProvider>
      <WorkspaceConnectionProvider gateway={gateway}>
        <DocumentsProvider gateway={new FakeDocumentsGateway()}>
          <MemoryRouter initialEntries={[initialEntry]}>
            <Routes>
              <Route element={<AppShell />}>
                <Route index element={<h1>프로젝트 진행 상황</h1>} />
                <Route path="documents" element={<h1>Documents</h1>} />
                <Route path="project" element={<h1>Project</h1>} />
                <Route path="settings" element={<h1>Settings</h1>} />
              </Route>
            </Routes>
          </MemoryRouter>
        </DocumentsProvider>
      </WorkspaceConnectionProvider>
    </TestQueryProvider>,
  );
}

describe("AppShell", () => {
  it.each(["viewport", "shortcut"])("closes the workspace menu on %s collapse and restores focus without reopening it", async (method) => {
    const {ActiveProjectProvider} = await import("@/features/active-project/ActiveProjectProvider");
    const {FakeDocsRepositoryGateway} = await import("@/test/FakeDocsRepositoryGateway");
    const {FakeProjectBoardGateway} = await import("@/test/FakeProjectBoardGateway");
    const media = new EventTarget() as EventTarget & {matches: boolean};
    media.matches = false;
    vi.stubGlobal("matchMedia", () => media);
    const docs = new FakeDocsRepositoryGateway();
    docs.workspaces = [{id: "docs:test", title: "Test docs", project: null, docsRepository: {repositoryId: "R_DOCS", fullName: "team/docs"}}];
    docs.activeWorkspaceId = "docs:test";
    const gateway = FakeWorkspaceConnectionGateway.connected();
    render(<TestQueryProvider><WorkspaceConnectionProvider gateway={gateway}><DocumentsProvider gateway={new FakeDocumentsGateway()}><ActiveProjectProvider projectGateway={new FakeProjectBoardGateway()} docsRepositoryGateway={docs}><MemoryRouter initialEntries={["/documents"]}><Routes><Route element={<AppShell docsRepositoryGateway={docs} repositoryGateway={gateway}/>}><Route path="documents" element={<h1>Documents</h1>}/></Route></Routes></MemoryRouter></ActiveProjectProvider></DocumentsProvider></WorkspaceConnectionProvider></TestQueryProvider>);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", {name: /^워크스페이스 전환/}));
    screen.getByRole("menuitem", {name: "새 워크스페이스 추가"}).focus();
    act(() => {
      if (method === "viewport") {media.matches = true; media.dispatchEvent(new Event("change"));}
      else fireEvent.keyDown(window, {key: "\\", ctrlKey: true});
    });
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", {name: "사이드바 열기"})).toHaveFocus());
    act(() => {
      if (method === "viewport") {media.matches = false; media.dispatchEvent(new Event("change"));}
      else fireEvent.keyDown(window, {key: "\\", ctrlKey: true});
    });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", {name: /^워크스페이스 전환/}));
    expect(await screen.findByRole("menu")).toBeVisible();
  });
  it("preserves a sidebar-owned dialog and its input when the viewport narrows", async () => {
    const {ActiveProjectProvider} = await import("@/features/active-project/ActiveProjectProvider");
    const {FakeDocsRepositoryGateway} = await import("@/test/FakeDocsRepositoryGateway");
    const {FakeProjectBoardGateway} = await import("@/test/FakeProjectBoardGateway");
    const media = new EventTarget() as EventTarget & {matches: boolean};
    media.matches = false;
    vi.stubGlobal("matchMedia", () => media);
    const docs = new FakeDocsRepositoryGateway();
    docs.workspaces = [{id: "docs:test", title: "Test docs", project: null, docsRepository: {repositoryId: "R_DOCS", fullName: "team/docs"}}];
    docs.activeWorkspaceId = "docs:test";
    const gateway = FakeWorkspaceConnectionGateway.connected();
    render(<TestQueryProvider><WorkspaceConnectionProvider gateway={gateway}><DocumentsProvider gateway={new FakeDocumentsGateway()}><ActiveProjectProvider projectGateway={new FakeProjectBoardGateway()} docsRepositoryGateway={docs}><MemoryRouter initialEntries={["/documents"]}><Routes><Route element={<AppShell docsRepositoryGateway={docs} repositoryGateway={gateway}/>}><Route path="documents" element={<h1>Documents</h1>}/></Route></Routes></MemoryRouter></ActiveProjectProvider></DocumentsProvider></WorkspaceConnectionProvider></TestQueryProvider>);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", {name: /^워크스페이스 전환/}));
    await user.click(await screen.findByRole("menuitem", {name: "새 워크스페이스 추가"}));
    const dialog = await screen.findByRole("dialog", {name: "새 워크스페이스 추가"});
    const input = dialog.querySelector("input")!;
    await user.type(input, "draft-name");
    act(() => {media.matches = true; media.dispatchEvent(new Event("change"));});
    expect(screen.getByRole("dialog", {name: "새 워크스페이스 추가"})).toBeVisible();
    expect(input).toHaveValue("draft-name");
  });
  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("navigates without leaving the application", async () => {
    renderShell();
    await userEvent.click(screen.getByRole("link", { name: "Documents" }));
    expect(screen.getByRole("heading", { name: "Documents" })).toBeInTheDocument();
  });

  it("starts with the overlay sidebar closed on narrow screens", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(max-width: 1023px)" }));
    renderShell("/documents");
    expect(screen.queryByRole("navigation", { name: "주 메뉴" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "사이드바 열기" }));
    expect(screen.getByRole("navigation", { name: "주 메뉴" })).toBeVisible();
  });

  it("collapses and restores the sidebar", async () => {
    renderShell();
    await userEvent.click(screen.getByRole("button", { name: "사이드바 접기" }));
    expect(screen.queryByRole("navigation", { name: "주 메뉴" })).not.toBeInTheDocument();
    const openButton = screen.getByRole("button", { name: "사이드바 열기" });
    expect(openButton).toHaveFocus();
    await userEvent.click(openButton);
    expect(screen.getByRole("navigation", { name: "주 메뉴" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "사이드바 접기" })).toHaveFocus();
  });

  it("follows viewport changes without stealing focus from the main content", async () => {
    const media = new EventTarget() as EventTarget & { matches: boolean };
    media.matches = false;
    vi.stubGlobal("matchMedia", () => media);
    renderShell("/documents");
    const main = screen.getByRole("main", { name: "OkHub" });
    main.tabIndex = -1;
    main.focus();
    act(() => { media.matches = true; media.dispatchEvent(new Event("change")); });
    expect(screen.queryByRole("navigation", { name: "주 메뉴" })).not.toBeInTheDocument();
    expect(main).toHaveFocus();
    act(() => { media.matches = false; media.dispatchEvent(new Event("change")); });
    expect(screen.getByRole("navigation", { name: "주 메뉴" })).toBeVisible();
    expect(main).toHaveFocus();
    await userEvent.click(screen.getByRole("button", { name: "사이드바 접기" }));
    act(() => { media.matches = true; media.dispatchEvent(new Event("change")); });
    act(() => { media.matches = false; media.dispatchEvent(new Event("change")); });
    expect(screen.getByRole("navigation", { name: "주 메뉴" })).toBeVisible();
  });

  it("reserves space for the open button only while collapsed", async () => {
    renderShell();
    const main = screen.getByRole("main", { name: "OkHub" });
    expect(main).not.toHaveClass("app-shell__main--sidebar-collapsed");

    await userEvent.click(screen.getByRole("button", { name: "사이드바 접기" }));
    expect(main).toHaveClass("app-shell__main--sidebar-collapsed");

    await userEvent.click(screen.getByRole("button", { name: "사이드바 열기" }));
    expect(main).not.toHaveClass("app-shell__main--sidebar-collapsed");
  });

  it("toggles the sidebar with the platform shortcut", () => {
    renderShell();
    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    expect(screen.queryByRole("navigation", { name: "주 메뉴" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "사이드바 열기" })).toHaveFocus();
    fireEvent.keyDown(window, { key: "\\", metaKey: true });
    expect(screen.getByRole("navigation", { name: "주 메뉴" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "사이드바 접기" })).toHaveFocus();
  });

  it("keeps the sidebar menu discoverable before the main content for keyboard users", async () => {
    const user = userEvent.setup();
    renderShell("/documents");

    await user.tab();

    expect(screen.getByRole("button", { name: "사이드바 접기" })).toHaveFocus();
    expect(screen.getByRole("navigation", { name: "주 메뉴" })).toContainElement(
      screen.getByRole("link", { name: "Documents" }),
    );
    expect(screen.getByRole("link", { name: "Documents" })).toBeVisible();
  });

  it.each(["/", "/documents", "/project", "/settings"])(
    "shows the GitHub reauthentication banner on %s",
    async (initialEntry) => {
      const gateway = FakeWorkspaceConnectionGateway.connected();
      gateway.authState = { status: "reauthentication_required" };
      renderShell(initialEntry, gateway);

      const banner = await screen.findByRole("status");
      expect(banner).toHaveTextContent("GitHub 재로그인 필요");
      expect(banner).toHaveTextContent("GitHub 인증이 만료되었습니다.");
      expect(
        screen.getByRole("link", { name: "Settings에서 다시 연결" }),
      ).toHaveAttribute("href", "/settings");
    },
  );

  it("asks a signed-out user to sign in from Settings", async () => {
    const gateway = FakeWorkspaceConnectionGateway.connected();
    gateway.authState = { status: "signed_out" };
    renderShell("/", gateway);

    const banner = await screen.findByRole("status");
    expect(banner).toHaveTextContent("GitHub 로그인 필요");
    expect(
      screen.getByRole("link", { name: "Settings에서 로그인" }),
    ).toHaveAttribute("href", "/settings");
  });

  it("shows no sign-in banner while signed in", async () => {
    renderShell("/", FakeWorkspaceConnectionGateway.connected());

    await screen.findByRole("main", { name: "OkHub" });
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "Settings에서 로그인" })).toBeNull(),
    );
  });

  it("hides the duplicate top sign-in banner on /documents while 0-workspace inline onboarding is active", async () => {
    const { ActiveProjectProvider } = await import(
      "@/features/active-project/ActiveProjectProvider"
    );
    const { FakeDocsRepositoryGateway } = await import(
      "@/test/FakeDocsRepositoryGateway"
    );
    const { FakeProjectBoardGateway } = await import(
      "@/test/FakeProjectBoardGateway"
    );
    const gateway = FakeWorkspaceConnectionGateway.disconnected();
    const docsRepoGateway = new FakeDocsRepositoryGateway();
    const projectGateway = new FakeProjectBoardGateway();

    render(
      <TestQueryProvider>
        <WorkspaceConnectionProvider gateway={gateway}>
          <ActiveProjectProvider
            projectGateway={projectGateway}
            docsRepositoryGateway={docsRepoGateway}
          >
            <DocumentsProvider gateway={new FakeDocumentsGateway()}>
              <MemoryRouter initialEntries={["/documents"]}>
                <Routes>
                  <Route
                    element={
                      <AppShell
                        docsRepositoryGateway={docsRepoGateway}
                        repositoryGateway={gateway}
                      />
                    }
                  >
                    <Route path="documents" element={<h1>Documents</h1>} />
                    <Route path="project" element={<h1>Project</h1>} />
                  </Route>
                </Routes>
              </MemoryRouter>
            </DocumentsProvider>
          </ActiveProjectProvider>
        </WorkspaceConnectionProvider>
      </TestQueryProvider>,
    );

    await screen.findByText("연결된 워크스페이스 없음");
    expect(
      screen.queryByRole("link", { name: "Settings에서 로그인" }),
    ).toBeNull();

    await userEvent.click(screen.getByRole("link", { name: "Board" }));
    expect(
      await screen.findByRole("link", { name: "Settings에서 로그인" }),
    ).toHaveAttribute("href", "/settings");
  });
});
