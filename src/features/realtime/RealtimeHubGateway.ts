import type {
  ChatAttachmentRecord,
  ChatHistoryPage,
  ChatMessageDeletedEvent,
  ChatMessageRecord,
  ChatParticipantRecord,
  ChatReaction,
  ChatReactionsByMessage,
  ChatSyncResult,
  ChatTypingEvent,
  PrNotificationEvent,
  PresenceUser,
  PublishSharedWorkspaceInput,
  RealtimeStatus,
  SharedWorkspaceRecord,
} from "./model";
import type { ChatDraftScope, DraftOperation } from "./chatWindowDraft";

export type Unlisten = () => void;

export interface RealtimeHubGateway {
  getStatus(): Promise<RealtimeStatus>;
  setHubUrl(url: string | null): Promise<RealtimeStatus>;
  reconnect(): Promise<RealtimeStatus>;
  listSharedWorkspaces(): Promise<SharedWorkspaceRecord[]>;
  publishSharedWorkspace(
    input: PublishSharedWorkspaceInput,
  ): Promise<SharedWorkspaceRecord>;
  deleteSharedWorkspace(workspaceId: string): Promise<void>;
  listNotifications(since?: string, limit?: number): Promise<PrNotificationEvent[]>;
  listCachedChatMessages(workspaceId: string): Promise<ChatMessageRecord[]>;
  syncChatMessages(workspaceId: string): Promise<ChatSyncResult>;
  listChatMessages(
    workspaceId: string,
    before?: string,
    limit?: number,
  ): Promise<ChatHistoryPage>;
  sendChatMessage(
    workspaceId: string,
    body: string,
    attachments?: ChatAttachmentRecord[],
  ): Promise<ChatMessageRecord>;
  uploadChatImage(
    workspaceId: string,
    bytesBase64: string,
    width: number,
    height: number,
  ): Promise<ChatAttachmentRecord>;
  getChatImageDataUrl(workspaceId: string, attachmentId: string): Promise<string>;
  uploadChatFile(
    workspaceId: string,
    fileName: string,
    dataBase64: string,
  ): Promise<ChatAttachmentRecord>;
  saveChatFile(
    workspaceId: string,
    attachmentId: string,
    fileName: string,
  ): Promise<boolean>;
  listChatReactions(
    workspaceId: string,
    messageIds: string[],
  ): Promise<ChatReactionsByMessage>;
  setChatReaction(
    workspaceId: string,
    messageId: string,
    emoji: string,
    active: boolean,
  ): Promise<ChatReaction[]>;
  editChatMessage(
    workspaceId: string,
    messageId: string,
    body: string,
  ): Promise<ChatMessageRecord>;
  deleteChatMessage(
    workspaceId: string,
    messageId: string,
  ): Promise<ChatMessageDeletedEvent>;
  sendTypingIndicator(workspaceId: string, isTyping: boolean): Promise<void>;
  listPresence(): Promise<PresenceUser[]>;
  listChatParticipants(workspaceId: string): Promise<ChatParticipantRecord[]>;
  openChatWindow(workspaceId: string, title?: string, transferId?: string): Promise<void>;
  focusChatWindow(workspaceId: string): Promise<boolean>;
  abortChatWindow?(workspaceId: string, transferId: string): Promise<void>;
  chatWindowDraft?<T>(scope: ChatDraftScope, operation: DraftOperation): Promise<T>;
  onChatWindowClose?(saveDraft: () => Promise<boolean>): Promise<Unlisten>;
  setChatWindowAlwaysOnTop(alwaysOnTop: boolean): Promise<void>;
  markChatRead(
    workspaceId: string,
    lastReadMessageId: string,
    lastReadAt?: string,
  ): Promise<void>;
  listUnreadCounts(): Promise<Record<string, number>>;
  onStatus(listener: (status: RealtimeStatus) => void): Promise<Unlisten>;
  onPrNotification(
    listener: (notification: PrNotificationEvent) => void,
  ): Promise<Unlisten>;
  onChatMessage(listener: (message: ChatMessageRecord) => void): Promise<Unlisten>;
  onPresence(listener: (users: PresenceUser[]) => void): Promise<Unlisten>;
  onTyping(listener: (event: ChatTypingEvent) => void): Promise<Unlisten>;
  onChatUpdated(listener: (message: ChatMessageRecord) => void): Promise<Unlisten>;
  onChatDeleted(
    listener: (event: ChatMessageDeletedEvent) => void,
  ): Promise<Unlisten>;
}
