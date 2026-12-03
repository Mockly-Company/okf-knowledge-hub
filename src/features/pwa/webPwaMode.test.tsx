import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { App } from "@/app/App";
import { MobileBottomNav } from "@/components/patterns/MobileCompanionChrome";
import { WorkspaceConnectionProvider } from "@/features/workspace-connection/WorkspaceConnectionProvider";
import * as webRuntime from "@/infrastructure/web/webRuntime";
import { FakeAiGateway } from "@/test/FakeAiGateway";
import { FakeDocsRepositoryGateway } from "@/test/FakeDocsRepositoryGateway";
import { FakeDocumentsGateway } from "@/test/FakeDocumentsGateway";
import { FakePersonalDashboardGateway } from "@/test/FakePersonalDashboardGateway";
import { FakePreferencesRepository } from "@/test/FakePreferencesRepository";
import { FakeProjectBoardGateway } from "@/test/FakeProjectBoardGateway";
import { FakeRealtimeHubGateway } from "@/test/FakeRealtimeHubGateway";
import { FakeWorkspaceConnectionGateway } from "@/test/FakeWorkspaceConnectionGateway";

describe("Mobile PWA companion mode", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
    document
      .querySelectorAll('script[data-test-entry-bundle="true"]')
      .forEach((node) => node.remove());
  });

  beforeEach(() => {
    window.location.hash = "#/home";
    localStorage.clear();
  });

  function renderWebPwaApp(
    initialHash = "#/home",
    overrides?: { realtimeHubGateway?: FakeRealtimeHubGateway },
  ) {
    window.location.hash = initialHash;
    const workspaceGateway = new FakeWorkspaceConnectionGateway();
    workspaceGateway.authState = {
      status: "authenticated",
      user: {
        id: 7,
        login: "hyeeun",
        avatarUrl: "https://example.test/avatar.png",
      },
    };
    const docsRepositoryGateway = new FakeDocsRepositoryGateway();
    const projectBoardGateway = new FakeProjectBoardGateway();
    const documentsGateway = new FakeDocumentsGateway();
    const realtimeHubGateway =
      overrides?.realtimeHubGateway ?? FakeRealtimeHubGateway.connected();
    const personalDashboardGateway = new FakePersonalDashboardGateway();

    return render(
      <App
        runtimeMode="web-pwa"
        workspaceGateway={workspaceGateway}
        preferencesRepository={new FakePreferencesRepository()}
        documentsGateway={documentsGateway}
        projectBoardGateway={projectBoardGateway}
        docsRepositoryGateway={docsRepositoryGateway}
        aiGateway={new FakeAiGateway()}
        personalDashboardGateway={personalDashboardGateway}
        realtimeHubGateway={realtimeHubGateway}
      />,
    );
  }

  it("renders mobile top bar and bottom tab navigation while hiding desktop-only AI nav tab", async () => {
    renderWebPwaApp("#/home");

    const bottomNav = await screen.findByRole("navigation", {
      name: "모바일 하단 메뉴",
    });
    expect(bottomNav).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "홈" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "채팅" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "보드" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "문서" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "설정" })).toBeInTheDocument();

    expect(
      screen.getByRole("banner", { name: "모바일 상단 바" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /^AI$/ })).not.toBeInTheDocument();
  });

  it("shows desktop-only guidance when visiting /ai directly in web-pwa mode", async () => {
    renderWebPwaApp("#/ai");

    expect(
      await screen.findByText("AI 터미널은 데스크톱 OkHub 앱 전용입니다"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "팀 채팅으로 이동" }),
    ).toBeInTheDocument();
  });

  it("defaults Settings to 외부 연결 and renders the PWA install card", async () => {
    const user = userEvent.setup();
    renderWebPwaApp("#/home");

    await user.click(await screen.findByRole("link", { name: "설정" }));

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "모바일 홈 화면 설치 (PWA)" }),
      ).toBeInTheDocument();
    });
    expect(screen.getByRole("heading", { name: "GitHub 계정" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "AI 연동" }),
    ).not.toBeInTheDocument();
  });

  it("renders MobileBottomNav safely outside DocumentsProvider and exposes unread badge count in aria-label", async () => {
    const workspaceGateway = new FakeWorkspaceConnectionGateway();
    workspaceGateway.authState = {
      status: "authenticated",
      user: { id: 7, login: "hyeeun", avatarUrl: "https://example.test/avatar.png" },
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const standalone = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/home"]}>
          <WorkspaceConnectionProvider gateway={workspaceGateway}>
            <MobileBottomNav />
          </WorkspaceConnectionProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByRole("link", { name: "문서" })).toBeInTheDocument();
    standalone.unmount();

    const realtimeHubGateway = FakeRealtimeHubGateway.connected();
    realtimeHubGateway.unreadCounts = { "ws-1": 3 };
    renderWebPwaApp("#/home", { realtimeHubGateway });

    expect(
      await screen.findByRole("link", {
        name: "채팅 (읽지 않은 항목 3개)",
      }),
    ).toBeInTheDocument();
  });

  it("extracts entry bundle hash and detects newer deployed index.html", async () => {
    expect(
      webRuntime.extractEntryBundleScriptSrc(
        '<html><head><script type="module" crossorigin src="/assets/index-NEW123.js"></script></head></html>',
      ),
    ).toBe("/assets/index-NEW123.js");
    expect(
      webRuntime.extractEntryBundleScriptSrc(
        '<script src="/assets/index-ALT999.js" type="module"></script>',
      ),
    ).toBe("/assets/index-ALT999.js");
    expect(webRuntime.extractEntryBundleScriptSrc("<html></html>")).toBeNull();

    // Without an entry script in DOM, returns false without fetching.
    const unusedFetch = vi.fn();
    expect(await webRuntime.checkForPwaUpdate(unusedFetch)).toBe(false);
    expect(unusedFetch).not.toHaveBeenCalled();

    const script = document.createElement("script");
    script.type = "module";
    script.src = "/assets/index-OLD111.js";
    script.dataset.testEntryBundle = "true";
    document.head.appendChild(script);

    const sameFetch = vi.fn().mockResolvedValue(
      new Response(
        '<script type="module" crossorigin src="/assets/index-OLD111.js"></script>',
        { status: 200 },
      ),
    );
    expect(await webRuntime.checkForPwaUpdate(sameFetch)).toBe(false);

    const updatedFetch = vi.fn().mockResolvedValue(
      new Response(
        '<script type="module" crossorigin src="/assets/index-NEW222.js"></script>',
        { status: 200 },
      ),
    );
    expect(await webRuntime.checkForPwaUpdate(updatedFetch)).toBe(true);
    expect(updatedFetch).toHaveBeenCalledWith(
      expect.stringMatching(/^\/\?_okhub_v=\d+$/),
      expect.objectContaining({ cache: "no-store" }),
    );

    const absoluteSameFetch = vi.fn().mockResolvedValue(
      new Response(
        '<script type="module" crossorigin src="https://hub.example.com/assets/index-OLD111.js"></script>',
        { status: 200 },
      ),
    );
    expect(await webRuntime.checkForPwaUpdate(absoluteSameFetch)).toBe(false);

    const querySameFetch = vi.fn().mockResolvedValue(
      new Response(
        '<script type="module" crossorigin src="/assets/index-OLD111.js?v=1"></script>',
        { status: 200 },
      ),
    );
    expect(await webRuntime.checkForPwaUpdate(querySameFetch)).toBe(false);

    const absoluteUpdatedFetch = vi.fn().mockResolvedValue(
      new Response(
        '<script type="module" crossorigin src="https://hub.example.com/assets/index-NEW222.js"></script>',
        { status: 200 },
      ),
    );
    expect(await webRuntime.checkForPwaUpdate(absoluteUpdatedFetch)).toBe(true);
  });

  it("hardRefreshPwa waits for controllerchange after SKIP_WAITING, preserves shell caches, and reloads", async () => {
    const deleteCache = vi.fn().mockResolvedValue(true);
    const originalCaches = globalThis.caches;
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      value: {
        keys: vi
          .fn()
          .mockResolvedValue(["okhub-pwa-shell-v1", "okhub-pwa-shell-v2", "other-cache"]),
        delete: deleteCache,
      },
    });

    const listeners = new Map<string, Set<EventListener>>();
    const addEventListener = vi.fn((type: string, listener: EventListener) => {
      const set = listeners.get(type) ?? new Set<EventListener>();
      set.add(listener);
      listeners.set(type, set);
    });
    const removeEventListener = vi.fn((type: string, listener: EventListener) => {
      listeners.get(type)?.delete(listener);
    });
    const emit = (type: string) => {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener(new Event(type));
      }
    };

    const postMessage = vi.fn();
    const update = vi.fn().mockResolvedValue(undefined);
    const originalSw = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        getRegistration: vi.fn().mockResolvedValue({
          waiting: { postMessage },
          update,
        }),
        addEventListener,
        removeEventListener,
      },
    });

    const reload = vi.fn();
    try {
      const refreshPromise = webRuntime.hardRefreshPwa(reload, 1000);
      await waitFor(() => {
        expect(postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
      });
      expect(update).toHaveBeenCalledTimes(1);
      expect(reload).not.toHaveBeenCalled();

      emit("controllerchange");
      await refreshPromise;

      expect(deleteCache).not.toHaveBeenCalled();
      expect(reload).toHaveBeenCalledTimes(1);
      expect(removeEventListener).toHaveBeenCalledWith(
        "controllerchange",
        expect.any(Function),
      );

      // Timeout fallback still reloads and cleans up listener if controllerchange never fires.
      const fallbackReload = vi.fn();
      await webRuntime.hardRefreshPwa(fallbackReload, 20);
      expect(fallbackReload).toHaveBeenCalledTimes(1);
      expect(listeners.get("controllerchange")?.size ?? 0).toBe(0);
    } finally {
      Object.defineProperty(globalThis, "caches", {
        configurable: true,
        value: originalCaches,
      });
      if (originalSw) {
        Object.defineProperty(navigator, "serviceWorker", originalSw);
      } else {
        delete (navigator as { serviceWorker?: unknown }).serviceWorker;
      }
    }
  });

  it("ignores initial SW controllerclaim and shows update banner on subsequent controllerchange", async () => {
    const listeners = new Map<string, Set<EventListener>>();
    const swMock: {
      controller: Record<string, unknown> | null;
      addEventListener: (type: string, listener: EventListener) => void;
      removeEventListener: (type: string, listener: EventListener) => void;
    } = {
      controller: null,
      addEventListener: (type, listener) => {
        const set = listeners.get(type) ?? new Set<EventListener>();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener: (type, listener) => {
        listeners.get(type)?.delete(listener);
      },
    };
    const emit = (type: string) => {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener(new Event(type));
      }
    };
    const originalSw = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: swMock,
    });

    try {
      renderWebPwaApp("#/home");
      await screen.findByRole("banner", { name: "모바일 상단 바" });

      // First install claim (null -> controller): must NOT trigger update banner.
      act(() => {
        swMock.controller = {};
        emit("controllerchange");
      });
      expect(screen.queryByText("새 버전이 있어요.")).not.toBeInTheDocument();

      // Subsequent update (controller -> new controller): MUST show update banner.
      act(() => {
        swMock.controller = {};
        emit("controllerchange");
      });
      expect(await screen.findByText("새 버전이 있어요.")).toBeInTheDocument();
    } finally {
      if (originalSw) {
        Object.defineProperty(navigator, "serviceWorker", originalSw);
      } else {
        delete (navigator as { serviceWorker?: unknown }).serviceWorker;
      }
    }
  });

  it("shows update banner when focus detects a new bundle and triggers hardRefreshPwa on click", async () => {
    const user = userEvent.setup();
    vi.spyOn(webRuntime, "checkForPwaUpdate").mockResolvedValue(true);
    const hardRefreshSpy = vi
      .spyOn(webRuntime, "hardRefreshPwa")
      .mockResolvedValue(undefined);

    renderWebPwaApp("#/home");
    await screen.findByRole("banner", { name: "모바일 상단 바" });

    fireEvent(window, new Event("focus"));

    const region = await screen.findByRole("region", { name: "앱 업데이트 알림" });
    expect(region).toBeInTheDocument();
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("새 버전이 있어요.");
    const updateButton = screen.getByRole("button", { name: "업데이트" });
    expect(status).not.toContainElement(updateButton);

    await user.click(updateButton);
    expect(hardRefreshSpy).toHaveBeenCalledTimes(1);
  });

  it("supports pull-to-refresh from top or mobile top bar while ignoring scrolled content", async () => {
    const hardRefreshSpy = vi
      .spyOn(webRuntime, "hardRefreshPwa")
      .mockResolvedValue(undefined);

    renderWebPwaApp("#/home");
    const topBar = await screen.findByRole("banner", { name: "모바일 상단 바" });
    const main = screen.getByRole("main", { name: "OkHub" });

    // When scrolled down inside main, pulling on main must not activate PTR.
    main.scrollTop = 120;
    fireEvent.touchStart(main, {
      touches: [{ clientX: 120, clientY: 100 }],
    });
    fireEvent.touchMove(main, {
      touches: [{ clientX: 120, clientY: 280 }],
    });
    expect(screen.queryByText("당겨서 새로고침")).not.toBeInTheDocument();
    expect(screen.queryByText("놓으면 새로고침")).not.toBeInTheDocument();
    fireEvent.touchEnd(main);
    expect(hardRefreshSpy).not.toHaveBeenCalled();

    // Even when main is scrolled down, pulling down from the top bar triggers PTR.
    fireEvent.touchStart(topBar, {
      touches: [{ clientX: 120, clientY: 20 }],
    });
    fireEvent.touchMove(topBar, {
      touches: [{ clientX: 120, clientY: 80 }],
    });
    expect(screen.getByText("당겨서 새로고침")).toBeInTheDocument();

    fireEvent.touchMove(topBar, {
      touches: [{ clientX: 120, clientY: 180 }],
    });
    expect(screen.getByText("놓으면 새로고침")).toBeInTheDocument();

    fireEvent.touchEnd(topBar);
    await waitFor(() => {
      expect(hardRefreshSpy).toHaveBeenCalledTimes(1);
    });
  });
});
