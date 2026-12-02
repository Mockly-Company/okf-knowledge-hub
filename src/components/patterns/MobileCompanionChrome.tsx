import {
  ChevronsUpDown,
  FolderGit2,
  FolderOpen,
  LayoutDashboard,
  Menu,
  MessageSquare,
  Settings,
  SquareKanban,
} from "lucide-react";
import { useLocation } from "react-router-dom";
import {
  GuardedNavLink as NavLink,
  useNavigationGuard,
} from "@/features/navigation/NavigationGuard";
import { IconButton } from "@/components/ui/button";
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
