import { useEffect, useRef, useState } from "react";
import { Outlet, useLocation, useNavigate } from "react-router-dom";
import { GuardedLink as Link, NavigationGuardProvider } from "@/features/navigation/NavigationGuard";
import { PanelLeftOpen } from "lucide-react";
import { AppErrorBoundary } from "@/app/AppErrorBoundary";
import { Button, IconButton } from "@/components/ui/button";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import {
  StatusFeedback,
  StatusFeedbackDescription,
  StatusFeedbackTitle,
} from "@/components/ui/status-feedback";
import { useOptionalActiveProject } from "@/features/active-project/ActiveProjectProvider";
import { useWorkspaceConnection } from "@/features/workspace-connection/WorkspaceConnectionProvider";
import type { AiGateway } from "@/features/ai/AiGateway";
import type { DocsRepositoryGateway } from "@/features/docs-repository/DocsRepositoryGateway";
import {
  sharedRepositoryGateway,
  useCurrentDocsRepositoryQuery,
  type ProjectRepositoryGateway,
} from "@/features/docs-repository/ProjectDocsRepository";
import { AppSidebar } from "./AppSidebar";
import {
  MobileBottomNav,
  MobilePullToRefresh,
  MobileTopBar,
  MobileUpdateBanner,
} from "./MobileCompanionChrome";
import { usePwaRuntime } from "@/features/pwa/PwaRuntimeContext";

function AppShellContent({
  docsRepositoryGateway,
  repositoryGateway,
  aiGateway,
}: {
  docsRepositoryGateway?: DocsRepositoryGateway;
  repositoryGateway?: ProjectRepositoryGateway;
  aiGateway?: AiGateway;
}) {
  const { isWebPwa } = usePwaRuntime();
  const shellRef = useRef<HTMLDivElement>(null);
  const location = useLocation();
  const navigate = useNavigate();
  const { account } = useWorkspaceConnection();
  const activeProject = useOptionalActiveProject();
  const currentDocsQuery = useCurrentDocsRepositoryQuery(
    repositoryGateway ?? sharedRepositoryGateway,
  );
  const connectedWorkspace =
    currentDocsQuery.data?.status === "connected"
      ? currentDocsQuery.data
      : null;
  const isDocumentsLanding =
    location.pathname === "/" || location.pathname === "/documents";
  const inlineOnboardingActive = Boolean(
    !isWebPwa &&
      isDocumentsLanding &&
      activeProject &&
      Array.isArray(activeProject.workspaces) &&
      activeProject.workspaces.length === 0 &&
      !activeProject.isListing &&
      !activeProject.isListError &&
      !connectedWorkspace &&
      !currentDocsQuery.isPending &&
      !currentDocsQuery.isError,
  );
  const [isSidebarOpen, setSidebarOpen] = useState(
    () => !window.matchMedia?.("(max-width: 1023px)").matches,
  );
  const collapseButtonRef = useRef<HTMLButtonElement>(null);
  const openButtonRef = useRef<HTMLButtonElement>(null);
  const shouldMoveFocus = useRef(false);
  const chatReturnTo = useRef<string | null>(null);
  useEffect(() => {
    if (location.pathname !== "/" && !location.pathname.startsWith("/chat")) {
      chatReturnTo.current = location.pathname + location.search + location.hash;
    }
  }, [location.pathname, location.search, location.hash]);

  useEffect(() => {
    const media = window.matchMedia?.("(max-width: 1023px)");
    if (!media) return;
    const followViewport = () => {
      shouldMoveFocus.current = Boolean(
        document.activeElement?.closest(".app-sidebar, .app-shell__open-sidebar, [data-sidebar-workspace-menu]"),
      );
      setSidebarOpen(!media.matches);
    };
    media.addEventListener?.("change", followViewport);
    return () => media.removeEventListener?.("change", followViewport);
  }, []);

  // 모바일 뷰포트에서 탭 전환 시 오버레이 사이드바를 자동으로 닫는다.
  useEffect(() => {
    if (isWebPwa && window.matchMedia?.("(max-width: 767px)").matches) {
      setSidebarOpen(false);
    }
  }, [isWebPwa, location.pathname]);

  const updateSidebar = (isOpen: boolean) => {
    shouldMoveFocus.current = true;
    setSidebarOpen(isOpen);
  };

  useEffect(() => {
    if (!shouldMoveFocus.current) return;
    const target = isSidebarOpen ? collapseButtonRef.current : openButtonRef.current;
    target?.focus();
    shouldMoveFocus.current = false;
  }, [isSidebarOpen]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "\\") {
        event.preventDefault();
        shouldMoveFocus.current = true;
        setSidebarOpen((value) => !value);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div
      ref={shellRef}
      className={isWebPwa ? "app-shell app-shell--pwa-mobile" : "app-shell"}
    >
      {isWebPwa ? (
        <>
          <MobileTopBar onOpenSidebar={() => updateSidebar(true)} />
          <MobilePullToRefresh containerRef={shellRef} />
          <MobileUpdateBanner />
        </>
      ) : null}
      {isWebPwa && isSidebarOpen ? (
        <UnstyledButton
          type="button"
          className="mobile-sidebar-backdrop"
          aria-label="사이드바 닫기"
          onClick={() => updateSidebar(false)}
        />
      ) : null}
      <div style={{ display: isSidebarOpen ? "contents" : "none" }}>
        <AppSidebar
          visible={isSidebarOpen}
          collapseButtonRef={collapseButtonRef}
          onCollapse={() => updateSidebar(false)}
          docsRepositoryGateway={docsRepositoryGateway}
          repositoryGateway={repositoryGateway}
          aiGateway={aiGateway}
        />
      </div>
      {!isSidebarOpen && (
        <div className="app-shell__open-sidebar">
          <IconButton
            ref={openButtonRef}
            label="사이드바 열기"
            onClick={() => updateSidebar(true)}
          >
            <PanelLeftOpen aria-hidden="true" strokeWidth={1.75} />
          </IconButton>
        </div>
      )}
      <main
        aria-label="OkHub"
        className={`app-shell__main overflow-y-auto bg-[var(--color-surface)]${
          isSidebarOpen ? "" : " app-shell__main--sidebar-collapsed"
        }`}
      >
        {!inlineOnboardingActive && account.status === "signed_out" ? (
          <StatusFeedback
            variant="banner"
            tone="info"
            actionPlacement="end"
            className="app-shell__sign-in-banner"
            action={
              <Button asChild variant="secondary">
                <Link to="/settings">설정에서 로그인</Link>
              </Button>
            }
          >
            <StatusFeedbackTitle>GitHub 로그인 필요</StatusFeedbackTitle>
            <StatusFeedbackDescription>
              프로젝트와 문서 저장소를 연결하려면 GitHub에 로그인해 주세요.
            </StatusFeedbackDescription>
          </StatusFeedback>
        ) : null}
        <AppErrorBoundary
          resetKey={`${location.pathname}${location.search}`}
          onGoHome={() => navigate("/home", { replace: true })}
          onGoDocuments={() => navigate("/documents", { replace: true })}
        >
          <Outlet context={{ chatReturnTo: chatReturnTo.current }} />
        </AppErrorBoundary>
      </main>
      {isWebPwa ? <MobileBottomNav /> : null}
    </div>
  );
}

export function AppShell(props: Parameters<typeof AppShellContent>[0]) { return <NavigationGuardProvider><AppShellContent {...props} /></NavigationGuardProvider>; }
