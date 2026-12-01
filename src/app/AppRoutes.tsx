import { Suspense, lazy, type PropsWithChildren } from "react";
import { Navigate, Route, Routes, useLocation, useNavigate, useOutletContext } from "react-router-dom";
import { AppFallbackScreen } from "@/components/patterns/AppFallbackScreen";
import { AppShell } from "@/components/patterns/AppShell";
import { Button } from "@/components/ui/button";
import {
  StatusFeedback,
  StatusFeedbackDescription,
  StatusFeedbackTitle,
} from "@/components/ui/status-feedback";
import { DocumentsPage } from "@/pages/DocumentsPage";
import { HomePage } from "@/pages/HomePage";
import { ProjectPage } from "@/pages/ProjectPage";
import { ChatPage } from "@/pages/ChatPage";
import { SettingsPage } from "@/pages/SettingsPage";
import { StandaloneChatWindowPage } from "@/pages/StandaloneChatWindowPage";
import { StandaloneDocumentWindowPage } from "@/pages/StandaloneDocumentWindowPage";
import { DesignSystemPage } from "@/pages/DesignSystemPage";
import { WorkspaceGate } from "@/features/workspace-connection/WorkspaceGate";
import { useOptionalActiveProject } from "@/features/active-project/ActiveProjectProvider";
import { DocumentsProvider } from "@/features/documents/DocumentsProvider";
import {
  DocumentsFollowActiveProject,
  sharedDocsRepositoryGateway,
  sharedRepositoryGateway,
  type ProjectRepositoryGateway,
} from "@/features/docs-repository/ProjectDocsRepository";
import type { DocsRepositoryGateway } from "@/features/docs-repository/DocsRepositoryGateway";
import { DocsSyncRetryContext, useDocsRepositorySync } from "@/features/docs-repository/useDocsRepositorySync";
import type { DocumentsGateway } from "@/features/documents/DocumentsGateway";
import type { AiGateway } from "@/features/ai/AiGateway";
import type { ProjectBoardGateway } from "@/features/project-board/ProjectBoardGateway";
import { usePwaRuntime } from "@/features/pwa/PwaRuntimeContext";
import { TauriAiGateway } from "@/infrastructure/ai/TauriAiGateway";
import { TauriProjectBoardGateway } from "@/infrastructure/project-board/TauriProjectBoardGateway";

function DocsRepositorySync({ gateway, children }: PropsWithChildren<{ gateway: DocsRepositoryGateway }>) {
  const retry = useDocsRepositorySync(gateway);
  return <DocsSyncRetryContext.Provider value={retry}>{children}</DocsSyncRetryContext.Provider>;
}

function ConnectedAppShell({
  documentsGateway,
  docsRepositoryGateway,
  repositoryGateway,
  aiGateway,
}: {
  documentsGateway: DocumentsGateway;
  docsRepositoryGateway: DocsRepositoryGateway;
  repositoryGateway: ProjectRepositoryGateway;
  aiGateway: AiGateway;
}) {
  const suppressDraftRecovery = useOutletContext<boolean | undefined>();
  return (
    <DocumentsProvider gateway={documentsGateway} suppressDraftRecovery={suppressDraftRecovery}>
      <DocumentsFollowActiveProject />
      <DocsRepositorySync gateway={docsRepositoryGateway}>
        <AppShell
          docsRepositoryGateway={docsRepositoryGateway}
          repositoryGateway={repositoryGateway}
          aiGateway={aiGateway}
        />
      </DocsRepositorySync>
    </DocumentsProvider>
  );
}

// AI 화면을 열기 전에는 터미널 라이브러리를 불러오지 않는다.
const AiPage = lazy(() =>
  import("@/pages/AiPage").then((module) => ({ default: module.AiPage })),
);

const sharedAiGateway = new TauriAiGateway();
const sharedProjectBoardGateway = new TauriProjectBoardGateway();

function ConnectedAiPage({
  aiGateway,
  docsRepositoryGateway,
  repositoryGateway,
}: {
  aiGateway: AiGateway;
  docsRepositoryGateway: DocsRepositoryGateway;
  repositoryGateway: ProjectRepositoryGateway;
}) {
  const { isWebPwa } = usePwaRuntime();
  const navigate = useNavigate();

  if (isWebPwa) {
    return (
      <section className="min-h-full bg-[var(--color-surface)] px-[var(--page-padding-inline)] pt-[var(--page-block-start)] pb-[var(--space-10)]">
        <StatusFeedback
          variant="banner"
          tone="info"
          action={
            <Button
              type="button"
              variant="secondary"
              onClick={() => navigate("/chat")}
            >
              팀 채팅으로 이동
            </Button>
          }
        >
          <StatusFeedbackTitle>
            AI 터미널은 데스크톱 OkHub 앱 전용입니다
          </StatusFeedbackTitle>
          <StatusFeedbackDescription>
            모바일 웹앱(PWA)에서는 팀 채팅, 실시간 PR 알림, 내 대시보드, 프로젝트
            보드 조회·상태 변경, 문서 열람 기능을 사용할 수 있습니다.
          </StatusFeedbackDescription>
        </StatusFeedback>
      </section>
    );
  }

  return (
    <Suspense fallback={<p role="status">AI 화면을 불러오는 중…</p>}>
      <AiPage
        aiGateway={aiGateway}
        docsRepositoryGateway={docsRepositoryGateway}
        repositoryGateway={repositoryGateway}
      />
    </Suspense>
  );
}

function IndexRedirect() {
  const { isWebPwa } = usePwaRuntime();
  const activeProject = useOptionalActiveProject();
  if (activeProject?.isListing) {
    return (
      <div
        role="status"
        className="p-[var(--space-6)] text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]"
      >
        작업 공간을 불러오는 중…
      </div>
    );
  }
  const target =
    isWebPwa || (activeProject && activeProject.workspaces.length > 0)
      ? "/home"
      : "/documents";
  return <Navigate to={target} replace />;
}

function RouteNotFoundScreen() {
  const location = useLocation();
  const navigate = useNavigate();

  return (
    <AppFallbackScreen
      kind="not_found"
      detail={location.pathname !== "/" ? location.pathname : null}
      onGoHome={() => navigate("/home", { replace: true })}
      onGoDocuments={() => navigate("/documents", { replace: true })}
    />
  );
}

export function AppRoutes({
  documentsGateway,
  aiGateway = sharedAiGateway,
  projectBoardGateway = sharedProjectBoardGateway,
  docsRepositoryGateway = sharedDocsRepositoryGateway,
  repositoryGateway = sharedRepositoryGateway,
}: {
  documentsGateway: DocumentsGateway;
  aiGateway?: AiGateway;
  projectBoardGateway?: ProjectBoardGateway;
  docsRepositoryGateway?: DocsRepositoryGateway;
  repositoryGateway?: ProjectRepositoryGateway;
}) {
  return (
    <Routes>
      <Route element={<WorkspaceGate />}>
        <Route
          path="doc-window"
          element={
            <StandaloneDocumentWindowPage documentsGateway={documentsGateway} />
          }
        />
        <Route
          path="chat-window"
          element={
            <StandaloneChatWindowPage
              projectBoardGateway={projectBoardGateway}
            />
          }
        />
        <Route
          element={
            <ConnectedAppShell
              documentsGateway={documentsGateway}
              docsRepositoryGateway={docsRepositoryGateway}
              repositoryGateway={repositoryGateway}
              aiGateway={aiGateway}
            />
          }
        >
          <Route index element={<IndexRedirect />} />
          <Route path="home" element={<HomePage />} />
          <Route
            path="documents"
            element={
              <DocumentsPage
                docsRepositoryGateway={docsRepositoryGateway}
                repositoryGateway={repositoryGateway}
              />
            }
          />
          <Route
            path="project"
            element={
              <ProjectPage
                gateway={projectBoardGateway}
                docsRepositoryGateway={docsRepositoryGateway}
                repositoryGateway={repositoryGateway}
              />
            }
          />
          {/* /work는 /project 별칭. 사이드바 "Board" 탭과 같은 화면이다. */}
          <Route
            path="work"
            element={
              <ProjectPage
                gateway={projectBoardGateway}
                docsRepositoryGateway={docsRepositoryGateway}
                repositoryGateway={repositoryGateway}
              />
            }
          />
          <Route
            path="ai"
            element={
              <ConnectedAiPage
                aiGateway={aiGateway}
                docsRepositoryGateway={docsRepositoryGateway}
                repositoryGateway={repositoryGateway}
              />
            }
          />
          <Route
            path="chat"
            element={<ChatPage projectBoardGateway={projectBoardGateway} />}
          />
          <Route path="settings" element={<SettingsPage aiGateway={aiGateway} />} />
          <Route path="dev/design-system" element={<DesignSystemPage />} />
          <Route path="*" element={<RouteNotFoundScreen />} />
        </Route>
      </Route>
      <Route path="*" element={<RouteNotFoundScreen />} />
    </Routes>
  );
}
