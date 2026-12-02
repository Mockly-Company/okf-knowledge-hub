import type {
  ActivatedHubWorkspace,
  ConnectedDocsRepository,
  ConnectedHubWorkspace,
  DocsRepositoryGateway,
  HubWorkspace,
  HubWorkspaceList,
  PreparedDocsRepository,
  PullOutcome,
} from "@/features/docs-repository/DocsRepositoryGateway";
import type { WebRealtimeHubGateway } from "./WebRealtimeHubGateway";
import {
  sharedWorkspaceToHubWorkspace,
  type WebSessionStore,
} from "./WebSessionStore";

const DESKTOP_ONLY_WORKSPACE_ERROR =
  "워크스페이스 생성·저장소 클론은 데스크톱 OkHub 앱에서 설정한 뒤 공유해 주세요.";

export class WebDocsRepositoryGateway implements DocsRepositoryGateway {
  constructor(
    private readonly session: WebSessionStore,
    private readonly realtime: WebRealtimeHubGateway,
  ) {}

  async prepare(): Promise<PreparedDocsRepository> {
    return { parentDirectory: "", alreadyCloned: true };
  }

  async connect(): Promise<ConnectedDocsRepository> {
    throw new Error(DESKTOP_ONLY_WORKSPACE_ERROR);
  }

  async pull(): Promise<PullOutcome> {
    return "up_to_date";
  }

  async listWorkspaces(): Promise<HubWorkspaceList> {
    if (!this.session.getAuth()) {
      return {
        workspaces: [],
        activeWorkspaceId: null,
        activeDocsConnected: false,
        registeredWorkspaceIds: [],
      };
    }

    let records = this.session.getSharedWorkspaces();
    if (this.session.getAuth()) {
      try {
        records = await this.realtime.listSharedWorkspaces();
      } catch {
        records = this.session.getSharedWorkspaces();
      }
    }

    const workspaces: HubWorkspace[] = records.map(sharedWorkspaceToHubWorkspace);
    const activeWorkspaceId = this.session.getActiveWorkspaceId();
    const active =
      workspaces.find((item) => item.id === activeWorkspaceId) ??
      workspaces[0] ??
      null;
    if (active && active.id !== activeWorkspaceId) {
      this.session.setActiveWorkspaceId(active.id);
    }

    return {
      workspaces,
      activeWorkspaceId: active?.id ?? null,
      activeDocsConnected: Boolean(active?.docsRepository),
      registeredWorkspaceIds: workspaces.map((w) => w.id),
    };
  }

  async setActiveWorkspace(workspaceId: string): Promise<ActivatedHubWorkspace> {
    const list = await this.listWorkspaces();
    const matched = list.workspaces.find((item) => item.id === workspaceId);
    if (!matched) {
      throw new Error("선택한 공유 워크스페이스를 찾을 수 없습니다.");
    }
    this.session.setActiveWorkspaceId(matched.id);
    return {
      workspace: matched,
      docsConnected: Boolean(matched.docsRepository),
    };
  }

  async createStandaloneWorkspace(): Promise<ConnectedHubWorkspace> {
    throw new Error(DESKTOP_ONLY_WORKSPACE_ERROR);
  }

  async createProjectWorkspace(): Promise<ConnectedHubWorkspace> {
    throw new Error(DESKTOP_ONLY_WORKSPACE_ERROR);
  }

  async connectWorkspaceDocs(): Promise<ConnectedHubWorkspace> {
    throw new Error(DESKTOP_ONLY_WORKSPACE_ERROR);
  }

  async attachProject(): Promise<HubWorkspace> {
    throw new Error(DESKTOP_ONLY_WORKSPACE_ERROR);
  }

  async detachProject(): Promise<HubWorkspaceList> {
    throw new Error(DESKTOP_ONLY_WORKSPACE_ERROR);
  }

  async removeWorkspace(): Promise<HubWorkspaceList> {
    throw new Error(DESKTOP_ONLY_WORKSPACE_ERROR);
  }
}
