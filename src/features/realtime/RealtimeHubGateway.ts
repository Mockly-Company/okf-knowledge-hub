import type {
  ChatHistoryPage,
  ChatMessageRecord,
  PrNotificationEvent,
  PublishSharedWorkspaceInput,
  RealtimeStatus,
  SharedWorkspaceRecord,
} from "./model";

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
  listChatMessages(
    workspaceId: string,
    before?: string,
    limit?: number,
  ): Promise<ChatHistoryPage>;
  sendChatMessage(workspaceId: string, body: string): Promise<ChatMessageRecord>;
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
}
