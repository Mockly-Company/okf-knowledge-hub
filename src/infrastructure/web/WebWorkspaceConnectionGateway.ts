import type { WorkspaceConnectionGateway } from "@/features/workspace-connection/WorkspaceConnectionGateway";
import type {
  AppError,
  AuthState,
  AuthStatusEvent,
  CloneJob,
  CloneProgressEvent,
  CurrentWorkspaceState,
  DeviceAuthorization,
  GithubRepositorySummary,
  GithubUserSummary,
  Page,
  Unlisten,
} from "@/features/workspace-connection/types";
import { openExternalUrl } from "./webRuntime";
import type { WebSessionStore } from "./WebSessionStore";

function appError(
  code: AppError["code"],
  message: string,
  recovery: AppError["recovery"] = "retry",
): AppError {
  return { code, message, recovery, details: {} };
}

interface DeviceCodeApiResponse {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

type DeviceTokenPollResponse =
  | { status: "pending"; interval?: number }
  | { status: "slow_down"; interval?: number }
  | { status: "denied" }
  | { status: "expired" }
  | {
      status: "authorized";
      accessToken: string;
      refreshToken: string | null;
      expiresIn: number | null;
    };

export class WebWorkspaceConnectionGateway implements WorkspaceConnectionGateway {
  private readonly authListeners = new Set<(event: AuthStatusEvent) => void>();
  private activePollAbort: { requestId: string; cancelled: boolean } | null = null;

  constructor(private readonly session: WebSessionStore) {}

  private emitAuth(event: AuthStatusEvent): void {
    for (const listener of Array.from(this.authListeners)) {
      listener(event);
    }
  }

  async getCurrentWorkspace(): Promise<CurrentWorkspaceState> {
    const active = this.session.getActiveHubWorkspace();
    if (!active || !active.docsRepository) {
      return null;
    }
    return {
      path: `github://${active.docsRepository.fullName}`,
      status: "connected",
      summary: {
        id: active.id,
        name: active.title,
        schemaVersion: 1,
        documentRoots: ["docs"],
        repositoryCount: 1,
      },
      repository: {
        id: active.docsRepository.repositoryId,
        fullName: active.docsRepository.fullName,
      },
      okf: true,
    };
  }

  async getAuthState(): Promise<AuthState> {
    const stored = this.session.getAuth();
    if (!stored) {
      return { status: "signed_out" };
    }
    try {
      await this.session.ensureValidGithubToken(false);
      return { status: "authenticated", user: stored.user };
    } catch {
      return { status: "reauthentication_required" };
    }
  }

  async beginGithubAuth(requestId: string): Promise<DeviceAuthorization> {
    if (this.activePollAbort) {
      this.activePollAbort.cancelled = true;
    }

    const res = await this.session.fetchImpl(
      `${this.session.getHubUrl()}/api/auth/github/device-code`,
      { method: "POST" },
    );
    if (!res.ok) {
      throw appError(
        "github_unavailable",
        "GitHub 로그인 코드를 발급받지 못했습니다. 잠시 후 다시 시도해 주세요.",
      );
    }
    const data = (await res.json()) as DeviceCodeApiResponse;
    const authorization: DeviceAuthorization = {
      requestId,
      userCode: data.userCode,
      verificationUri: data.verificationUri,
      expiresAtUnix: Math.floor(Date.now() / 1000) + data.expiresIn,
      intervalSeconds: data.interval || 5,
    };

    const tracker = { requestId, cancelled: false };
    this.activePollAbort = tracker;
    this.emitAuth({ status: "waiting_for_user", requestId });
    void this.pollDeviceAuthorization(
      tracker,
      data.deviceCode,
      authorization.intervalSeconds,
      authorization.expiresAtUnix,
    );

    return authorization;
  }

  private async pollDeviceAuthorization(
    tracker: { requestId: string; cancelled: boolean },
    deviceCode: string,
    initialIntervalSeconds: number,
    expiresAtUnix: number,
  ): Promise<void> {
    let intervalMs = Math.max(initialIntervalSeconds, 5) * 1000;
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        globalThis.setTimeout(resolve, ms);
      });

    while (!tracker.cancelled) {
      await wait(intervalMs);
      if (tracker.cancelled) {
        return;
      }
      if (Math.floor(Date.now() / 1000) >= expiresAtUnix) {
        this.emitAuth({
          status: "failed",
          requestId: tracker.requestId,
          error: appError(
            "authentication_expired",
            "인증 코드가 만료되었습니다. 다시 로그인해 주세요.",
            "restart_login",
          ),
        });
        return;
      }

      try {
        const res = await this.session.fetchImpl(
          `${this.session.getHubUrl()}/api/auth/github/device-token`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ deviceCode }),
          },
        );
        if (!res.ok) {
          continue;
        }
        const poll = (await res.json()) as DeviceTokenPollResponse;
        if (tracker.cancelled) {
          return;
        }
        if (poll.status === "pending") {
          continue;
        }
        if (poll.status === "slow_down") {
          intervalMs = Math.max((poll.interval ?? intervalMs / 1000 + 5) * 1000, intervalMs + 5000);
          continue;
        }
        if (poll.status === "denied") {
          this.emitAuth({
            status: "failed",
            requestId: tracker.requestId,
            error: appError(
              "authentication_denied",
              "GitHub 인증이 취소되었습니다.",
              "restart_login",
            ),
          });
          return;
        }
        if (poll.status === "expired") {
          this.emitAuth({
            status: "failed",
            requestId: tracker.requestId,
            error: appError(
              "authentication_expired",
              "인증 코드가 만료되었습니다. 다시 로그인해 주세요.",
              "restart_login",
            ),
          });
          return;
        }
        if (poll.status === "authorized") {
          const user = await this.fetchAuthenticatedUser(poll.accessToken);
          const expiresAtMs =
            typeof poll.expiresIn === "number" && poll.expiresIn > 0
              ? Date.now() + poll.expiresIn * 1000
              : null;
          this.session.setAuth({
            accessToken: poll.accessToken,
            refreshToken: poll.refreshToken,
            expiresAtMs,
            user,
          });
          this.emitAuth({
            status: "authenticated",
            requestId: tracker.requestId,
            user,
          });
          return;
        }
      } catch {
        // Keep polling on transient mobile network hiccups until expiry or cancel.
      }
    }
  }

  private async fetchAuthenticatedUser(
    accessToken: string,
  ): Promise<GithubUserSummary> {
    const res = await this.session.fetchImpl("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!res.ok) {
      throw appError(
        "github_unavailable",
        "GitHub 계정 정보를 불러오지 못했습니다.",
      );
    }
    const json = (await res.json()) as {
      id: number;
      login: string;
      avatar_url?: string;
    };
    return {
      id: json.id,
      login: json.login,
      avatarUrl: json.avatar_url ?? "",
    };
  }

  async cancelGithubAuth(requestId: string): Promise<boolean> {
    if (this.activePollAbort && this.activePollAbort.requestId === requestId) {
      this.activePollAbort.cancelled = true;
      this.activePollAbort = null;
      this.emitAuth({ status: "cancelled", requestId });
      return true;
    }
    return false;
  }

  async logoutGithub(): Promise<void> {
    if (this.activePollAbort) {
      this.activePollAbort.cancelled = true;
      this.activePollAbort = null;
    }
    this.session.clearAuth();
  }

  async onAuthStatus(
    listener: (event: AuthStatusEvent) => void,
  ): Promise<Unlisten> {
    this.authListeners.add(listener);
    return () => {
      this.authListeners.delete(listener);
    };
  }

  async listRepositories(cursor?: string): Promise<Page<GithubRepositorySummary>> {
    const page = cursor ? Math.max(Number(cursor) || 1, 1) : 1;
    const res = await this.session.githubRestFetch(
      `/user/repos?per_page=50&sort=updated&page=${page}`,
    );
    if (!res.ok) {
      return { items: [], nextCursor: null };
    }
    const raw = (await res.json()) as Array<{
      id: number;
      name: string;
      full_name: string;
      owner?: { login?: string };
      default_branch?: string | null;
      size?: number;
    }>;
    const items: GithubRepositorySummary[] = raw.map((repo) => ({
      id: String(repo.id),
      owner: repo.owner?.login ?? repo.full_name.split("/")[0] ?? "",
      name: repo.name,
      fullName: repo.full_name,
      defaultBranch: repo.default_branch ?? null,
      isEmpty: (repo.size ?? 0) === 0,
    }));
    return {
      items,
      nextCursor: raw.length >= 50 ? String(page + 1) : null,
    };
  }

  async openExternal(url: string): Promise<void> {
    await openExternalUrl(url);
  }

  async cloneRepository(): Promise<CloneJob> {
    throw appError(
      "desktop_only",
      "로컬 저장소 클론은 데스크톱 OkHub 앱에서만 사용할 수 있습니다.",
      null,
    );
  }

  async cancelRepositoryClone(): Promise<boolean> {
    return false;
  }

  async onCloneProgress(
    _listener: (event: CloneProgressEvent) => void,
  ): Promise<Unlisten> {
    return () => {};
  }
}
