export type RealtimeConnectionState =
  | "unconfigured"
  | "disconnected"
  | "connecting"
  | "connected"
  | "error";

export interface RealtimeStatus {
  state: RealtimeConnectionState;
  hubUrl: string | null;
  installationIds: number[];
  lastError: string | null;
}

export interface SharedWorkspaceRecord {
  workspaceId: string;
  installationId: number;
  baseRepositoryId: string;
  baseRepositoryFullName: string;
  name: string;
  docsRepositoryId?: string | null;
  docsRepositoryFullName: string | null;
  projectId?: string | null;
  projectOwner?: string | null;
  projectNumber?: number | null;
  projectTitle: string | null;
  projectScope?: "organization" | "user" | null;
  updatedByLogin: string;
  updatedAt: string;
}

export interface PublishSharedWorkspaceInput {
  workspaceId: string;
  baseRepositoryId: string;
  baseRepositoryFullName: string;
  name: string;
  docsRepositoryId?: string | null;
  docsRepositoryFullName: string | null;
  projectId?: string | null;
  projectOwner?: string | null;
  projectNumber?: number | null;
  projectTitle: string | null;
  projectScope?: "organization" | "user" | null;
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

export interface ChatAttachmentRecord {
  id: string;
  fileName?: string;
  mimeType: "image/webp" | string;
  width: number;
  height: number;
  sizeBytes: number;
}

export interface ChatReaction {
  emoji: string;
  count: number;
  reactedByMe: boolean;
}

export type ChatReactionsByMessage = Record<string, ChatReaction[]>;

export interface ChatMessageRecord {
  id: string;
  workspaceId: string;
  installationId: number;
  authorId: number;
  authorLogin: string;
  authorAvatarUrl: string;
  body: string;
  createdAt: string;
  editedAt?: string | null;
  deletedAt?: string | null;
  mentions?: string[];
  attachments?: ChatAttachmentRecord[];
}

export interface ChatHistoryPage {
  messages: ChatMessageRecord[];
  nextBefore: string | null;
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

export interface ChatTypingEvent {
  workspaceId: string;
  userId: number;
  login: string;
  isTyping: boolean;
}

export interface ChatMessageDeletedEvent {
  id: string;
  workspaceId: string;
  deletedAt: string;
}

export interface ChatSyncResult {
  messages: ChatMessageRecord[];
  appendedCount: number;
  fromCache: boolean;
}
