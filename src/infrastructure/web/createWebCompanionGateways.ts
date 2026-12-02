import type { AiGateway } from "@/features/ai/AiGateway";
import type { PersonalDashboardGateway } from "@/features/dashboard/PersonalDashboardGateway";
import type { DocsRepositoryGateway } from "@/features/docs-repository/DocsRepositoryGateway";
import type { DocumentsGateway } from "@/features/documents/DocumentsGateway";
import type { PreferencesRepository } from "@/features/preferences/PreferencesRepository";
import type { ProjectBoardGateway } from "@/features/project-board/ProjectBoardGateway";
import type { RealtimeHubGateway } from "@/features/realtime/RealtimeHubGateway";
import type { WorkspaceConnectionGateway } from "@/features/workspace-connection/WorkspaceConnectionGateway";
import { BrowserPreferencesRepository } from "@/infrastructure/preferences/BrowserPreferencesRepository";
import { WebAiGateway } from "./WebAiGateway";
import { WebDocsRepositoryGateway } from "./WebDocsRepositoryGateway";
import { WebDocumentsGateway } from "./WebDocumentsGateway";
import { WebPersonalDashboardGateway } from "./WebPersonalDashboardGateway";
import { WebProjectBoardGateway } from "./WebProjectBoardGateway";
import { WebRealtimeHubGateway } from "./WebRealtimeHubGateway";
import { WebSessionStore, type WebSessionStoreOptions } from "./WebSessionStore";
import { WebWorkspaceConnectionGateway } from "./WebWorkspaceConnectionGateway";

export interface WebCompanionGateways {
  sessionStore: WebSessionStore;
  workspaceGateway: WorkspaceConnectionGateway;
  preferencesRepository: PreferencesRepository;
  documentsGateway: DocumentsGateway;
  projectBoardGateway: ProjectBoardGateway;
  docsRepositoryGateway: DocsRepositoryGateway;
  aiGateway: AiGateway;
  personalDashboardGateway: PersonalDashboardGateway;
  realtimeHubGateway: RealtimeHubGateway;
}

export function createWebCompanionGateways(
  options: WebSessionStoreOptions = {},
): WebCompanionGateways {
  const sessionStore = new WebSessionStore(options);
  const workspaceGateway = new WebWorkspaceConnectionGateway(sessionStore);
  const realtimeHubGateway = new WebRealtimeHubGateway(sessionStore);
  const docsRepositoryGateway = new WebDocsRepositoryGateway(
    sessionStore,
    realtimeHubGateway,
  );
  const projectBoardGateway = new WebProjectBoardGateway(
    sessionStore,
    () => realtimeHubGateway.listSharedWorkspaces(),
  );
  const documentsGateway = new WebDocumentsGateway(sessionStore);
  const personalDashboardGateway = new WebPersonalDashboardGateway(
    sessionStore,
    realtimeHubGateway,
    projectBoardGateway,
    options.storage,
  );
  const aiGateway = new WebAiGateway();
  const preferencesRepository = new BrowserPreferencesRepository(
    options.storage ?? window.localStorage,
  );

  return {
    sessionStore,
    workspaceGateway,
    preferencesRepository,
    documentsGateway,
    projectBoardGateway,
    docsRepositoryGateway,
    aiGateway,
    personalDashboardGateway,
    realtimeHubGateway,
  };
}
