export interface Env {
  DB: D1Database;
  REALTIME_HUB: DurableObjectNamespace;
  GITHUB_WEBHOOK_SECRET: string;
  SESSION_JWT_SECRET: string;
  GITHUB_API_BASE_URL?: string;
}

export interface GithubUser {
  id: number;
  login: string;
  avatarUrl: string;
}

export interface SessionClaims {
  sub: number;
  login: string;
  avatarUrl: string;
  installationIds: number[];
  iat: number;
  exp: number;
}

export interface SharedWorkspaceRecord {
  workspaceId: string;
  installationId: number;
  baseRepositoryId: string;
  baseRepositoryFullName: string;
  name: string;
  docsRepositoryId: string | null;
  docsRepositoryFullName: string | null;
  projectId: string | null;
  projectOwner: string | null;
  projectNumber: number | null;
  projectTitle: string | null;
  projectScope: "organization" | "user" | null;
  updatedByLogin: string;
  updatedAt: string;
}

export interface PrNotificationEvent {
  id: string;
  deliveryId: string;
  installationId: number;
  repositoryId: string;
  repositoryFullName: string;
  prNumber: number;
  action: string;
  title: string;
  url: string;
  authorLogin: string;
  authorAvatarUrl: string;
  isDraft: boolean;
  createdAt: string;
}

export interface ChatMessageRecord {
  id: string;
  workspaceId: string;
  installationId: number;
  authorId: number;
  authorLogin: string;
  authorAvatarUrl: string;
  body: string;
  createdAt: string;
}

export type RealtimeServerFrame =
  | { type: "connected"; installationId: number }
  | { type: "pr_notification"; notification: PrNotificationEvent }
  | { type: "chat_message"; message: ChatMessageRecord }
  | { type: "pong"; ts: number };
