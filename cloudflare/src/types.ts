export interface Env {
  DB: D1Database;
  REALTIME_HUB: DurableObjectNamespace;
  CHAT_MEDIA?: R2Bucket;
  ASSETS?: Fetcher;
  GITHUB_WEBHOOK_SECRET: string;
  SESSION_JWT_SECRET: string;
  GITHUB_API_BASE_URL?: string;
  GITHUB_OAUTH_BASE_URL?: string;
  GITHUB_CLIENT_ID?: string;
  ALLOWED_ORIGINS?: string;
}

interface AttachmentMetadata {
  id: string;
  sizeBytes: number;
}

export type ChatAttachmentRecord = AttachmentMetadata & (
  | { mimeType: "image/webp"; width: number; height: number }
  | { mimeType: "application/octet-stream"; fileName: string; width: 0; height: 0 }
);

export interface ChatReactionRecord {
  emoji: string;
  count: number;
  reactedByMe: boolean;
}

export interface GithubUser {
  id: number;
  login: string;
  avatarUrl: string;
}

export interface PresenceUser {
  userId: number;
  login: string;
  avatarUrl: string;
}

export interface ChatParticipantRecord {
  userId: number;
  login: string;
  avatarUrl: string;
  lastMessageAt: string;
}

export type SessionTokenPurpose = "session" | "ws";

export interface SessionClaims {
  sub: number;
  login: string;
  avatarUrl: string;
  installationIds: number[];
  purpose?: SessionTokenPurpose;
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
  editedAt: string | null;
  deletedAt: string | null;
  mentions: string[];
  attachments: ChatAttachmentRecord[];
}

export type RealtimeServerFrame =
  | { type: "connected"; installationId: number }
  | { type: "presence"; installationId: number; onlineUsers: PresenceUser[] }
  | {
      type: "typing";
      workspaceId: string;
      userId: number;
      login: string;
      isTyping: boolean;
    }
  | { type: "pr_notification"; notification: PrNotificationEvent }
  | { type: "chat_message"; message: ChatMessageRecord }
  | { type: "chat_message_updated"; message: ChatMessageRecord }
  | {
      type: "chat_message_deleted";
      workspaceId: string;
      messageId: string;
      deletedAt: string;
    }
  | { type: "pong"; ts: number };
