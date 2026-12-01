import { Suspense, lazy, useCallback, useEffect, useState, useRef } from "react";
import { createHashRouter, RouterProvider, useRouteError } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "@/infrastructure/query/queryClient";
import type { DocumentsGateway } from "@/features/documents/DocumentsGateway";
import type { AiGateway } from "@/features/ai/AiGateway";
import { setTerminalAccount } from "@/features/ai/TerminalSessionStore";
import { PreferencesProvider } from "@/features/preferences/PreferencesProvider";
import type { PreferencesRepository } from "@/features/preferences/PreferencesRepository";
import { ActiveProjectProvider } from "@/features/active-project/ActiveProjectProvider";
import type { DocsRepositoryGateway } from "@/features/docs-repository/DocsRepositoryGateway";
import type { ProjectBoardGateway } from "@/features/project-board/ProjectBoardGateway";
import { PersonalDashboardProvider } from "@/features/dashboard/PersonalDashboardProvider";
import type { PersonalDashboardGateway } from "@/features/dashboard/PersonalDashboardGateway";
import { RealtimeHubProvider } from "@/features/realtime/RealtimeHubProvider";
import type { RealtimeHubGateway } from "@/features/realtime/RealtimeHubGateway";
import { WorkspaceConnectionProvider } from "@/features/workspace-connection/WorkspaceConnectionProvider";
import type { WorkspaceConnectionGateway } from "@/features/workspace-connection/WorkspaceConnectionGateway";
import { createDocumentsGateway } from "@/infrastructure/documents/createDocumentsGateway";
import { TauriDocsRepositoryGateway } from "@/infrastructure/docs-repository/TauriDocsRepositoryGateway";
import { createPersonalDashboardGateway } from "@/infrastructure/dashboard/createPersonalDashboardGateway";
import { createPreferencesRepository } from "@/infrastructure/preferences/createPreferencesRepository";
import { createWorkspaceConnectionGateway } from "@/infrastructure/workspace/createWorkspaceConnectionGateway";
import { TauriAiGateway } from "@/infrastructure/ai/TauriAiGateway";
import { TauriProjectBoardGateway } from "@/infrastructure/project-board/TauriProjectBoardGateway";
import {
  PwaRuntimeProvider,
  type AppRuntimeMode,
} from "@/features/pwa/PwaRuntimeContext";
import { AppErrorBoundary } from "./AppErrorBoundary";
import { AppRoutes } from "./AppRoutes";

interface AppProps {
  runtimeMode?: AppRuntimeMode;
  workspaceGateway?: WorkspaceConnectionGateway;
  preferencesRepository?: PreferencesRepository;
  documentsGateway?: DocumentsGateway;
  projectBoardGateway?: ProjectBoardGateway;
  docsRepositoryGateway?: DocsRepositoryGateway;
  aiGateway?: AiGateway;
  personalDashboardGateway?: PersonalDashboardGateway;
  realtimeHubGateway?: RealtimeHubGateway;
}

// React Query devtools는 dev 웹뷰에서만 띄운다. 테스트에서는 DOM 오염 방지.
const showQueryDevtools =
  import.meta.env.DEV &&
  (typeof process === "undefined" || !process.env.VITEST);

// 프로덕션 빌드에서 동적 import까지 사라지도록 DEV로 직접 분기한다.
const ReactQueryDevtools = import.meta.env.DEV
  ? lazy(() =>
      import("@tanstack/react-query-devtools").then((module) => ({
        default: module.ReactQueryDevtools,
      })),
    )
  : null;

function RethrowRouteError():never{throw useRouteError();}
function HashApplicationRouter(props:Parameters<typeof AppRoutes>[0]){
  const [router]=useState(()=>createHashRouter([{path:"*",element:<AppRoutes {...props}/>,errorElement:<RethrowRouteError/>}])) ;
  const mounted=useRef(false);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;queueMicrotask(()=>{if(!mounted.current)router.dispose();});};},[router]);
  return <RouterProvider router={router}/>;
}
export function App({
  runtimeMode = "desktop",
  workspaceGateway = createWorkspaceConnectionGateway(),
  preferencesRepository = createPreferencesRepository(),
  documentsGateway = createDocumentsGateway(),
  projectBoardGateway,
  docsRepositoryGateway,
  aiGateway,
  personalDashboardGateway,
  realtimeHubGateway,
}: AppProps) {
  const [repository] = useState(() => preferencesRepository);
  const [workspace] = useState(() => workspaceGateway);
  const [documents] = useState(() => documentsGateway);
  const [projectBoard] = useState(
    () => projectBoardGateway ?? new TauriProjectBoardGateway(),
  );
  const [docsRepo] = useState(
    () => docsRepositoryGateway ?? new TauriDocsRepositoryGateway(),
  );
  const [ai] = useState(() => aiGateway ?? new TauriAiGateway());
  const scopeTerminals = useCallback((accountId: number) => setTerminalAccount(ai, accountId), [ai]);
  const [personalDashboard] = useState(
    () => personalDashboardGateway ?? createPersonalDashboardGateway(),
  );
  const [queryClient] = useState(() => createQueryClient());
  const [hashResetKey, setHashResetKey] = useState(() => window.location.hash);

  useEffect(() => {
    const syncHash = () => setHashResetKey(window.location.hash);
    window.addEventListener("hashchange", syncHash);
    return () => window.removeEventListener("hashchange", syncHash);
  }, []);

  return (
    <AppErrorBoundary
      resetKey={hashResetKey}
      onGoHome={() => {
        window.location.hash = "#/home";
      }}
    >
      <PwaRuntimeProvider mode={runtimeMode}>
        <QueryClientProvider client={queryClient}>
          <PreferencesProvider repository={repository}>
            <WorkspaceConnectionProvider gateway={workspace} onAuthenticated={scopeTerminals}>
              <ActiveProjectProvider
                projectGateway={projectBoard}
                docsRepositoryGateway={docsRepo}
                aiGateway={ai}
              >
                <PersonalDashboardProvider gateway={personalDashboard}>
                  <RealtimeHubProvider gateway={realtimeHubGateway}>
                    <HashApplicationRouter
                      documentsGateway={documents}
                      aiGateway={ai}
                      projectBoardGateway={projectBoard}
                      docsRepositoryGateway={docsRepo}
                      repositoryGateway={workspace}
                    />
                  </RealtimeHubProvider>
                </PersonalDashboardProvider>
              </ActiveProjectProvider>
            </WorkspaceConnectionProvider>
          </PreferencesProvider>
          {ReactQueryDevtools && showQueryDevtools ? (
            <Suspense fallback={null}>
              <ReactQueryDevtools initialIsOpen={false} />
            </Suspense>
          ) : null}
        </QueryClientProvider>
      </PwaRuntimeProvider>
    </AppErrorBoundary>
  );
}
