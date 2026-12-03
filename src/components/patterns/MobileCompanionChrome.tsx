import { useEffect, useRef, useState, type RefObject } from "react";
import {
  ChevronsUpDown,
  FolderGit2,
  FolderOpen,
  LayoutDashboard,
  Menu,
  MessageSquare,
  RefreshCw,
  Settings,
  SquareKanban,
} from "lucide-react";
import { useLocation } from "react-router-dom";
import {
  GuardedNavLink as NavLink,
  useNavigationGuard,
} from "@/features/navigation/NavigationGuard";
import { Button, IconButton } from "@/components/ui/button";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useOptionalActiveProject } from "@/features/active-project/ActiveProjectProvider";
import { useOptionalPersonalDashboard } from "@/features/dashboard/PersonalDashboardProvider";
import { useOptionalDocuments } from "@/features/documents/DocumentsProvider";
import { usePwaRuntime } from "@/features/pwa/PwaRuntimeContext";
import { useOptionalRealtimeHub } from "@/features/realtime/RealtimeHubProvider";
import { resolveWorkspaceDisplayTitle } from "@/features/realtime/workspaceAlias";
import { useWorkspaceConnection } from "@/features/workspace-connection/WorkspaceConnectionProvider";
import { cn } from "@/lib/utils";

const MOBILE_NAV_ITEMS = [
  { to: "/home", label: "홈", icon: LayoutDashboard, end: true },
  { to: "/chat", label: "채팅", icon: MessageSquare, end: false },
  { to: "/project", label: "보드", icon: SquareKanban, end: false },
  { to: "/documents", label: "문서", icon: FolderOpen, end: false },
  { to: "/settings", label: "설정", icon: Settings, end: false },
] as const;

export function MobileTopBar({
  onOpenSidebar,
}: {
  onOpenSidebar(): void;
}) {
  const activeProject = useOptionalActiveProject();
  const realtime = useOptionalRealtimeHub();
  const navigation = useNavigationGuard();

  const currentWorkspace = activeProject?.activeWorkspace ?? null;
  const workspaces = activeProject?.workspaces ?? [];
  const sharedWorkspaces = realtime?.sharedWorkspaces;
  const displayTitle = currentWorkspace
    ? resolveWorkspaceDisplayTitle(currentWorkspace, sharedWorkspaces)
    : "OkHub";

  const hubState = realtime?.status.state ?? "disconnected";
  const statusDotClass =
    hubState === "connected"
      ? "bg-[var(--color-primary-action)]"
      : hubState === "connecting"
        ? "bg-[var(--color-warning)]"
        : "bg-[var(--color-text-muted)]";

  return (
    <header className="mobile-top-bar" aria-label="모바일 상단 바">
      <IconButton
        label="메뉴 및 문서 탐색 열기"
        onClick={onOpenSidebar}
        className="shrink-0"
      >
        <Menu aria-hidden="true" strokeWidth={1.75} />
      </IconButton>

      <div className="min-w-0 flex-1">
        {activeProject && workspaces.length > 0 ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <UnstyledButton
                type="button"
                aria-label={`워크스페이스 전환, 현재 ${displayTitle}`}
                disabled={activeProject.isSelecting}
                className="flex min-h-9 w-full min-w-0 items-center gap-[var(--space-2)] rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface)] px-[var(--space-2)] text-left"
              >
                {currentWorkspace?.project ? (
                  <SquareKanban
                    aria-hidden="true"
                    strokeWidth={1.75}
                    className="size-4 shrink-0 text-[var(--color-primary-text)]"
                  />
                ) : (
                  <FolderGit2
                    aria-hidden="true"
                    strokeWidth={1.75}
                    className="size-4 shrink-0 text-[var(--color-text-muted)]"
                  />
                )}
                <span className="truncate text-[length:var(--font-ui-size)] font-[number:var(--font-weight-control)] text-[var(--color-text-strong)]">
                  {displayTitle}
                </span>
                <ChevronsUpDown
                  aria-hidden="true"
                  strokeWidth={1.75}
                  className="ml-auto size-4 shrink-0 text-[var(--color-text-muted)]"
                />
              </UnstyledButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="w-72 max-w-[calc(100vw-var(--space-6))]"
            >
              <DropdownMenuRadioGroup
                value={currentWorkspace?.id ?? ""}
                onValueChange={(id) =>
                  navigation.request(() => {
                    void activeProject.selectWorkspace(id).catch(() => undefined);
                  })
                }
              >
                {workspaces.map((ws) => (
                  <DropdownMenuRadioItem
                    key={ws.id}
                    value={ws.id}
                    disabled={activeProject.isSelecting}
                  >
                    <span className="truncate">
                      {resolveWorkspaceDisplayTitle(ws, sharedWorkspaces)}
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <div className="flex items-center gap-[var(--space-2)]">
            <span className="app-sidebar__logo size-7 text-[11px]" aria-hidden="true">
              OK
            </span>
            <strong className="truncate text-[length:var(--font-ui-size)] text-[var(--color-text-strong)]">
              OkHub
            </strong>
          </div>
        )}
      </div>

      <span
        className="flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--color-border)] px-2 py-1 text-[11px] text-[var(--color-text-muted)]"
        aria-label={
          hubState === "connected"
            ? "실시간 허브 연결됨"
            : hubState === "connecting"
              ? "실시간 허브 연결 중"
              : "실시간 허브 오프라인"
        }
      >
        <span className={cn("size-2 rounded-full", statusDotClass)} aria-hidden="true" />
        <span>{hubState === "connected" ? "실시간" : hubState === "connecting" ? "연결 중" : "대기"}</span>
      </span>
    </header>
  );
}

const PULL_DEADZONE_PX = 10;
const PULL_THRESHOLD_PX = 64;
const PULL_MAX_PX = 108;

function isTargetAtTop(target: EventTarget | null, boundary: HTMLElement): boolean {
  if (!(target instanceof Element)) {
    return true;
  }
  if (
    target.closest(
      '[role="dialog"], [role="listbox"], [role="menu"], input, textarea, select, [contenteditable="true"]',
    )
  ) {
    return false;
  }
  // Pulling down directly from the mobile top bar always allows refresh even when scrolled down.
  if (target.closest(".mobile-top-bar")) {
    return true;
  }
  let node: HTMLElement | null = target as HTMLElement;
  while (node && node !== boundary) {
    if (node.scrollTop > 2) {
      return false;
    }
    node = node.parentElement;
  }
  return boundary.scrollTop <= 2;
}

export function MobilePullToRefresh({
  containerRef,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
}) {
  const { isWebPwa, isRefreshing, applyUpdate } = usePwaRuntime();
  const [pullDistance, setPullDistance] = useState(0);
  const startRef = useRef<{ x: number; y: number } | null>(null);
  const pullingRef = useRef(false);
  const thresholdReachedRef = useRef(false);
  const pullDistanceRef = useRef(0);

  useEffect(() => {
    const container = containerRef.current;
    if (!isWebPwa || !container) {
      return;
    }

    const reset = () => {
      startRef.current = null;
      pullingRef.current = false;
      thresholdReachedRef.current = false;
      pullDistanceRef.current = 0;
      setPullDistance(0);
    };

    const onTouchStart = (event: TouchEvent) => {
      if (isRefreshing || event.touches.length !== 1) {
        reset();
        return;
      }
      if (!isTargetAtTop(event.target, container)) {
        reset();
        return;
      }
      const touch = event.touches[0];
      if (!touch) return;
      startRef.current = { x: touch.clientX, y: touch.clientY };
      pullingRef.current = false;
      thresholdReachedRef.current = false;
    };

    const onTouchMove = (event: TouchEvent) => {
      const start = startRef.current;
      if (!start || isRefreshing || event.touches.length !== 1) {
        return;
      }
      const touch = event.touches[0];
      if (!touch) return;
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;

      if (!pullingRef.current) {
        if (dy < -4 || Math.abs(dx) > Math.abs(dy)) {
          startRef.current = null;
          return;
        }
        if (dy <= PULL_DEADZONE_PX) {
          return;
        }
        if (!isTargetAtTop(event.target, container)) {
          startRef.current = null;
          return;
        }
        pullingRef.current = true;
      }

      if (dy <= PULL_DEADZONE_PX) {
        pullDistanceRef.current = 0;
        setPullDistance(0);
        return;
      }

      if (event.cancelable) {
        event.preventDefault();
      }
      const next = Math.min(PULL_MAX_PX, (dy - PULL_DEADZONE_PX) * 0.52);
      pullDistanceRef.current = next;
      setPullDistance(next);

      if (next >= PULL_THRESHOLD_PX && !thresholdReachedRef.current) {
        thresholdReachedRef.current = true;
        try {
          navigator.vibrate?.(10);
        } catch {
          // Optional haptic feedback.
        }
      } else if (next < PULL_THRESHOLD_PX && thresholdReachedRef.current) {
        thresholdReachedRef.current = false;
      }
    };

    const onTouchEnd = () => {
      if (!pullingRef.current) {
        startRef.current = null;
        return;
      }
      const reached = pullDistanceRef.current >= PULL_THRESHOLD_PX;
      reset();
      if (reached) {
        void applyUpdate();
      }
    };

    container.addEventListener("touchstart", onTouchStart, { passive: true });
    container.addEventListener("touchmove", onTouchMove, { passive: false });
    container.addEventListener("touchend", onTouchEnd, { passive: true });
    container.addEventListener("touchcancel", reset, { passive: true });
    return () => {
      container.removeEventListener("touchstart", onTouchStart);
      container.removeEventListener("touchmove", onTouchMove);
      container.removeEventListener("touchend", onTouchEnd);
      container.removeEventListener("touchcancel", reset);
    };
  }, [applyUpdate, containerRef, isRefreshing, isWebPwa]);

  const visible = isRefreshing || pullDistance > 4;
  if (!isWebPwa || !visible) {
    return null;
  }

  const ready = pullDistance >= PULL_THRESHOLD_PX;
  const offset = isRefreshing ? 44 : Math.min(64, pullDistance * 0.72);
  const rotation = Math.round((pullDistance / PULL_THRESHOLD_PX) * 180);

  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        "mobile-ptr-indicator",
        (ready || isRefreshing) && "mobile-ptr-indicator--ready",
      )}
      style={{ transform: `translate(-50%, ${offset}px)` }}
    >
      <RefreshCw
        aria-hidden="true"
        strokeWidth={1.75}
        className={cn("size-4 shrink-0", isRefreshing && "animate-spin")}
        style={isRefreshing ? undefined : { transform: `rotate(${rotation}deg)` }}
      />
      <span>
        {isRefreshing
          ? "새로고침 중…"
          : ready
            ? "놓으면 새로고침"
            : "당겨서 새로고침"}
      </span>
    </div>
  );
}

export function MobileUpdateBanner() {
  const { isWebPwa, hasUpdate, isRefreshing, applyUpdate } = usePwaRuntime();
  if (!isWebPwa || !hasUpdate) {
    return null;
  }
  return (
    <div
      className="mobile-update-banner"
      role="region"
      aria-label="앱 업데이트 알림"
    >
      <div className="flex min-w-0 items-center gap-[var(--space-2)]">
        <RefreshCw
          aria-hidden="true"
          strokeWidth={1.75}
          className="size-4 shrink-0 text-[var(--color-primary-text)]"
        />
        <span role="status" aria-live="polite" className="truncate">
          새 버전이 있어요.
        </span>
      </div>
      <Button
        type="button"
        variant="primary"
        loading={isRefreshing}
        disabled={isRefreshing}
        className="h-7 shrink-0 px-2.5 text-[length:var(--font-meta-size)]"
        onClick={() => void applyUpdate()}
      >
        업데이트
      </Button>
    </div>
  );
}

export function MobileBottomNav() {
  const location = useLocation();
  const { account } = useWorkspaceConnection();
  const activeProject = useOptionalActiveProject();
  const dashboard = useOptionalPersonalDashboard();
  const realtime = useOptionalRealtimeHub();
  const documents = useOptionalDocuments();

  const currentWorkspace = activeProject?.activeWorkspace ?? null;
  const unreadDashboardCount =
    account.status === "authenticated" && dashboard ? dashboard.unreadCount : 0;
  const unreadChatCount = currentWorkspace
    ? (realtime?.unreadCounts[currentWorkspace.id] ?? 0)
    : Object.values(realtime?.unreadCounts ?? {}).reduce((a, b) => a + b, 0);

  const isWorkAliasPath =
    location.pathname === "/work" || location.pathname.startsWith("/work/");

  return (
    <nav className="mobile-bottom-nav" aria-label="모바일 하단 메뉴">
      {MOBILE_NAV_ITEMS.map(({ to, label, icon: Icon, end }) => {
        const badgeCount =
          to === "/home"
            ? unreadDashboardCount
            : to === "/chat"
              ? unreadChatCount
              : 0;
        const badgeDisplay = badgeCount > 99 ? "99+" : String(badgeCount);
        const ariaLabel =
          badgeCount > 0 ? `${label} (읽지 않은 항목 ${badgeDisplay}개)` : undefined;
        return (
          <NavLink
            key={to}
            to={to}
            end={end}
            aria-label={ariaLabel}
            beforeNavigate={to === "/documents" ? documents?.showDocumentsHome : undefined}
            className={({ isActive }) =>
              cn(
                "mobile-bottom-nav__item",
                (isActive || (to === "/project" && isWorkAliasPath)) &&
                  "mobile-bottom-nav__item--active",
              )
            }
          >
            <span className="mobile-bottom-nav__icon-wrap">
              <Icon aria-hidden="true" strokeWidth={1.75} />
              {badgeCount > 0 ? (
                <span className="mobile-bottom-nav__badge" aria-hidden="true">
                  {badgeCount > 99 ? "99+" : badgeCount}
                </span>
              ) : null}
            </span>
            <span className="mobile-bottom-nav__label">{label}</span>
          </NavLink>
        );
      })}
    </nav>
  );
}
