import type { HubWorkspace } from "@/features/docs-repository/DocsRepositoryGateway";
import type { SharedWorkspaceRecord } from "@/features/realtime/model";
import type { GithubUserSummary } from "@/features/workspace-connection/types";

export const OFFICIAL_REALTIME_HUB_URL =
  "https://okhub-realtime-hub.okhub-realtime-hub.workers.dev";
export const DEV_REALTIME_HUB_URL =
  "https://okhub-realtime-hub-dev.okhub-realtime-hub.workers.dev";

const STORAGE_AUTH_KEY = "okhub.web.auth.v1";
const STORAGE_HUB_URL_KEY = "okhub.web.hub-url.v1";
const STORAGE_ACTIVE_WS_KEY = "okhub.web.active-workspace-id.v1";

export interface StoredGithubSession {
  accessToken: string;
  refreshToken: string | null;
  expiresAtMs: number | null;
  user: GithubUserSummary;
}

export interface HubSessionState {
  sessionToken: string;
  expiresAtMs: number;
  installationIds: number[];
}

export interface WebSessionStoreOptions {
  fetchImpl?: typeof fetch;
  storage?: Storage;
  defaultHubUrl?: string;
}

function normalizeHubUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\/+$/g, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/g, "");
  } catch {
    return null;
  }
}

export function resolveDefaultWebHubUrl(
  isDev: boolean = import.meta.env.DEV,
): string {
  const envUrl = normalizeHubUrl(
    import.meta.env.VITE_REALTIME_HUB_URL as string | undefined,
  );
  if (envUrl) {
    return envUrl;
  }
  if (typeof window !== "undefined") {
    const { protocol, hostname, origin } = window.location;
    // When served directly by the Cloudflare Worker (Workers Static Assets),
    // API and PWA share the exact same origin so no CORS is needed.
    if (
      protocol === "https:" &&
      hostname !== "localhost" &&
      hostname !== "127.0.0.1"
    ) {
      return origin;
    }
  }
  return isDev ? DEV_REALTIME_HUB_URL : OFFICIAL_REALTIME_HUB_URL;
}

export function sharedWorkspaceToHubWorkspace(
  record: SharedWorkspaceRecord,
): HubWorkspace {
  const project =
    record.projectId &&
    record.projectOwner &&
    typeof record.projectNumber === "number" &&
    record.projectNumber > 0
      ? {
          id: record.projectId,
          owner: record.projectOwner,
          number: record.projectNumber,
          title: record.projectTitle || record.name,
          scope: (record.projectScope === "user" ? "user" : "organization") as
            | "organization"
            | "user",
        }
      : null;

  const docsRepoFullName =
    record.docsRepositoryFullName || record.baseRepositoryFullName || null;
  const docsRepoId =
    record.docsRepositoryId || record.baseRepositoryId || docsRepoFullName;

  const docsRepository = docsRepoFullName
    ? {
        repositoryId: docsRepoId ?? docsRepoFullName,
        fullName: docsRepoFullName,
      }
    : null;

  return {
    id: record.workspaceId,
    title: record.name || record.projectTitle || docsRepoFullName || record.workspaceId,
    project,
    docsRepository,
  };
}

export class WebSessionStore {
  readonly fetchImpl: typeof fetch;
  private readonly storage: Storage | null;
  private readonly defaultHubUrl: string;
  private auth: StoredGithubSession | null = null;
  private hubUrl: string;
  private hubSession: HubSessionState | null = null;
  private sharedWorkspaces: SharedWorkspaceRecord[] = [];
  private activeWorkspaceId: string | null = null;
  private listeners = new Set<() => void>();
  private hubExchangePromise: Promise<HubSessionState> | null = null;
  private githubRefreshPromise: Promise<string> | null = null;

  constructor(options: WebSessionStoreOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.storage =
      options.storage ??
      (typeof localStorage !== "undefined" ? localStorage : null);
    this.defaultHubUrl = options.defaultHubUrl ?? resolveDefaultWebHubUrl();
    this.hubUrl = this.loadHubUrl();
    this.auth = this.loadAuth();
    this.activeWorkspaceId = this.loadActiveWorkspaceId();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of Array.from(this.listeners)) {
      listener();
    }
  }

  private loadHubUrl(): string {
    try {
      const saved = normalizeHubUrl(this.storage?.getItem(STORAGE_HUB_URL_KEY));
      return saved ?? this.defaultHubUrl;
    } catch {
      return this.defaultHubUrl;
    }
  }

  private loadAuth(): StoredGithubSession | null {
    try {
      const raw = this.storage?.getItem(STORAGE_AUTH_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<StoredGithubSession>;
      if (
        typeof parsed.accessToken !== "string" ||
        !parsed.accessToken.trim() ||
        !parsed.user ||
        typeof parsed.user.id !== "number" ||
        typeof parsed.user.login !== "string"
      ) {
        return null;
      }
      return {
        accessToken: parsed.accessToken.trim(),
        refreshToken:
          typeof parsed.refreshToken === "string" && parsed.refreshToken.trim()
            ? parsed.refreshToken.trim()
            : null,
        expiresAtMs:
          typeof parsed.expiresAtMs === "number" &&
          Number.isFinite(parsed.expiresAtMs)
            ? parsed.expiresAtMs
            : null,
        user: {
          id: parsed.user.id,
          login: parsed.user.login,
          avatarUrl:
            typeof parsed.user.avatarUrl === "string"
              ? parsed.user.avatarUrl
              : "",
        },
      };
    } catch {
      return null;
    }
  }

  private loadActiveWorkspaceId(): string | null {
    try {
      const raw = this.storage?.getItem(STORAGE_ACTIVE_WS_KEY);
      return raw && raw.trim() ? raw.trim() : null;
    } catch {
      return null;
    }
  }

  getHubUrl(): string {
    return this.hubUrl;
  }

  setHubUrl(url: string | null): string {
    const normalized = normalizeHubUrl(url) ?? this.defaultHubUrl;
    this.hubUrl = normalized;
    this.hubSession = null;
    try {
      if (url && normalizeHubUrl(url)) {
        this.storage?.setItem(STORAGE_HUB_URL_KEY, normalized);
      } else {
        this.storage?.removeItem(STORAGE_HUB_URL_KEY);
      }
    } catch {
      // ignore storage errors
    }
    this.emit();
    return normalized;
  }

  getAuth(): StoredGithubSession | null {
    return this.auth;
  }

  setAuth(session: StoredGithubSession | null): void {
    this.auth = session;
    this.hubSession = null;
    if (!session) {
      this.sharedWorkspaces = [];
    }
    try {
      if (session) {
        this.storage?.setItem(STORAGE_AUTH_KEY, JSON.stringify(session));
      } else {
        this.storage?.removeItem(STORAGE_AUTH_KEY);
      }
    } catch {
      // ignore storage errors
    }
    this.emit();
  }

  clearAuth(): void {
    this.setAuth(null);
  }

  getHubSession(): HubSessionState | null {
    return this.hubSession;
  }

  invalidateHubSession(): void {
    this.hubSession = null;
  }

  getSharedWorkspaces(): SharedWorkspaceRecord[] {
    return this.sharedWorkspaces;
  }

  setSharedWorkspaces(records: SharedWorkspaceRecord[]): void {
    this.sharedWorkspaces = records;
    if (
      this.activeWorkspaceId &&
      !records.some((r) => r.workspaceId === this.activeWorkspaceId)
    ) {
      this.activeWorkspaceId = records[0]?.workspaceId ?? null;
    } else if (!this.activeWorkspaceId && records.length > 0) {
      this.activeWorkspaceId = records[0].workspaceId;
    }
    this.persistActiveWorkspaceId();
    this.emit();
  }

  getActiveWorkspaceId(): string | null {
    if (
      this.activeWorkspaceId &&
      (this.sharedWorkspaces.length === 0 ||
        this.sharedWorkspaces.some((w) => w.workspaceId === this.activeWorkspaceId))
    ) {
      return this.activeWorkspaceId;
    }
    return this.sharedWorkspaces[0]?.workspaceId ?? null;
  }

  setActiveWorkspaceId(workspaceId: string | null): void {
    this.activeWorkspaceId = workspaceId?.trim() || null;
    this.persistActiveWorkspaceId();
    this.emit();
  }

  private persistActiveWorkspaceId(): void {
    try {
      if (this.activeWorkspaceId) {
        this.storage?.setItem(STORAGE_ACTIVE_WS_KEY, this.activeWorkspaceId);
      } else {
        this.storage?.removeItem(STORAGE_ACTIVE_WS_KEY);
      }
    } catch {
      // ignore storage errors
    }
  }

  getActiveSharedWorkspace(): SharedWorkspaceRecord | null {
    const activeId = this.getActiveWorkspaceId();
    if (!activeId) return this.sharedWorkspaces[0] ?? null;
    return (
      this.sharedWorkspaces.find((w) => w.workspaceId === activeId) ??
      this.sharedWorkspaces[0] ??
      null
    );
  }

  getActiveHubWorkspace(): HubWorkspace | null {
    const shared = this.getActiveSharedWorkspace();
    return shared ? sharedWorkspaceToHubWorkspace(shared) : null;
  }

  findInstallationIdForWorkspace(workspaceId: string): number | null {
    const matched = this.sharedWorkspaces.find(
      (item) => item.workspaceId === workspaceId,
    );
    if (matched) {
      return matched.installationId;
    }
    return this.hubSession?.installationIds[0] ?? null;
  }

  async ensureValidGithubToken(forceRefresh = false): Promise<string> {
    if (!this.auth) {
      throw new Error("GitHub 로그인이 필요합니다.");
    }
    const now = Date.now();
    const needsRefresh =
      forceRefresh ||
      (this.auth.expiresAtMs !== null && this.auth.expiresAtMs - now < 120_000);

    if (!needsRefresh) {
      return this.auth.accessToken;
    }

    if (!this.auth.refreshToken) {
      if (!forceRefresh && (this.auth.expiresAtMs === null || this.auth.expiresAtMs > now)) {
        return this.auth.accessToken;
      }
      throw new Error("GitHub 인증이 만료되었습니다. 다시 로그인해 주세요.");
    }

    if (this.githubRefreshPromise) {
      return this.githubRefreshPromise;
    }

    const refreshToken = this.auth.refreshToken;
    const currentUser = this.auth.user;

    this.githubRefreshPromise = (async () => {
      try {
        const res = await this.fetchImpl(`${this.hubUrl}/api/auth/github/refresh`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ refreshToken }),
        });
        if (!res.ok) {
          throw new Error("GitHub 인증이 만료되었습니다. 다시 로그인해 주세요.");
        }
        const data = (await res.json()) as {
          accessToken: string;
          refreshToken: string | null;
          expiresIn: number | null;
        };
        const expiresAtMs =
          typeof data.expiresIn === "number" && data.expiresIn > 0
            ? Date.now() + data.expiresIn * 1000
            : null;
        this.setAuth({
          accessToken: data.accessToken,
          refreshToken: data.refreshToken ?? refreshToken,
          expiresAtMs,
          user: currentUser,
        });
        return data.accessToken;
      } finally {
        this.githubRefreshPromise = null;
      }
    })();

    return this.githubRefreshPromise;
  }

  async ensureValidHubSession(forceRefresh = false): Promise<HubSessionState> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.hubSession &&
      this.hubSession.expiresAtMs - now > 60_000
    ) {
      return this.hubSession;
    }

    if (this.hubExchangePromise) {
      return this.hubExchangePromise;
    }

    this.hubExchangePromise = (async () => {
      try {
        let githubAccessToken = await this.ensureValidGithubToken(false);
        let res = await this.fetchImpl(`${this.hubUrl}/api/auth/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ githubAccessToken }),
        });

        if (res.status === 401 && this.auth?.refreshToken) {
          githubAccessToken = await this.ensureValidGithubToken(true);
          res = await this.fetchImpl(`${this.hubUrl}/api/auth/exchange`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ githubAccessToken }),
          });
        }

        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(
            text || `실시간 허브 인증에 실패했습니다. (HTTP ${res.status})`,
          );
        }

        const payload = (await res.json()) as {
          sessionToken: string;
          expiresAt: string;
          installationIds?: number[];
        };
        const expiresAtMs = Date.parse(payload.expiresAt);
        const session: HubSessionState = {
          sessionToken: payload.sessionToken,
          expiresAtMs: Number.isFinite(expiresAtMs)
            ? expiresAtMs
            : Date.now() + 14 * 60 * 1000,
          installationIds: Array.isArray(payload.installationIds)
            ? payload.installationIds
            : [],
        };
        this.hubSession = session;
        return session;
      } finally {
        this.hubExchangePromise = null;
      }
    })();

    return this.hubExchangePromise;
  }

  async hubFetch(path: string, init: RequestInit = {}): Promise<Response> {
    let session = await this.ensureValidHubSession(false);
    const run = (token: string) => {
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${token}`);
      return this.fetchImpl(`${this.hubUrl}${path}`, { ...init, headers });
    };
    let response = await run(session.sessionToken);
    if (response.status === 401) {
      session = await this.ensureValidHubSession(true);
      response = await run(session.sessionToken);
    }
    return response;
  }

  async githubRestFetch(pathOrUrl: string, init: RequestInit = {}): Promise<Response> {
    const url = pathOrUrl.startsWith("http")
      ? pathOrUrl
      : `https://api.github.com${pathOrUrl}`;
    const run = async (forceRefresh: boolean) => {
      const token = await this.ensureValidGithubToken(forceRefresh);
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${token}`);
      headers.set("Accept", headers.get("Accept") ?? "application/vnd.github+json");
      headers.set("X-GitHub-Api-Version", "2022-11-28");
      return this.fetchImpl(url, { ...init, headers });
    };
    let response = await run(false);
    if (response.status === 401 && this.auth?.refreshToken) {
      response = await run(true);
    }
    return response;
  }

  async githubGraphql<T>(
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<T> {
    const response = await this.githubRestFetch("/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (!response.ok) {
      throw new Error(`GitHub GraphQL 요청에 실패했습니다. (HTTP ${response.status})`);
    }
    const payload = (await response.json()) as {
      data?: T;
      errors?: Array<{ message?: string }>;
    };
    if (payload.errors && payload.errors.length > 0 && !payload.data) {
      throw new Error(
        payload.errors[0]?.message ?? "GitHub GraphQL 응답 오류가 발생했습니다.",
      );
    }
    if (!payload.data) {
      throw new Error("GitHub GraphQL 응답 데이터가 비어 있습니다.");
    }
    return payload.data;
  }
}
