import type {
  RealtimeHubGateway,
  Unlisten,
} from "@/features/realtime/RealtimeHubGateway";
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
} from "@/features/realtime/model";

export class FakeRealtimeHubGateway implements RealtimeHubGateway {
  status: RealtimeStatus = {
    state: "unconfigured",
    hubUrl: null,
    installationIds: [],
    lastError: null,
  };
  sharedWorkspaces: SharedWorkspaceRecord[] = [];
  notifications: PrNotificationEvent[] = [];
  chatByWorkspace = new Map<string, ChatMessageRecord[]>();
  cachedChatByWorkspace = new Map<string, ChatMessageRecord[]>();
  chatReactionsByWorkspace = new Map<string, ChatReactionsByMessage>();
  mediaByAttachmentId = new Map<string, string>();
  onlineUsers: PresenceUser[] = [];
  participantsByWorkspace = new Map<string, ChatParticipantRecord[]>();
  unreadCounts: Record<string, number> = {};
  alwaysOnTop = false;
  calls: Array<{ method: string; args?: unknown }> = [];

  private statusListeners = new Set<(status: RealtimeStatus) => void>();
  private prListeners = new Set<(notification: PrNotificationEvent) => void>();
  private chatListeners = new Set<(message: ChatMessageRecord) => void>();
  private presenceListeners = new Set<(users: PresenceUser[]) => void>();
  private typingListeners = new Set<(event: ChatTypingEvent) => void>();
  private chatUpdatedListeners = new Set<(message: ChatMessageRecord) => void>();
  private chatDeletedListeners = new Set<(event: ChatMessageDeletedEvent) => void>();

  static connected(hubUrl = "https://hub.example.workers.dev"): FakeRealtimeHubGateway {
    const gw = new FakeRealtimeHubGateway();
    gw.status = {
      state: "connected",
      hubUrl,
      installationIds: [1001],
      lastError: null,
    };
    return gw;
  }

  emitStatus(next: RealtimeStatus): void {
    this.status = next;
    for (const listener of this.statusListeners) {
      listener(next);
    }
  }

  emitPrNotification(notification: PrNotificationEvent): void {
    this.notifications = [notification, ...this.notifications];
    for (const listener of this.prListeners) {
      listener(notification);
    }
  }

  emitChatMessage(message: ChatMessageRecord): void {
    const existing = this.chatByWorkspace.get(message.workspaceId) ?? [];
    this.chatByWorkspace.set(message.workspaceId, [...existing, message]);
    this.cachedChatByWorkspace.set(message.workspaceId, [...existing, message]);
    for (const listener of this.chatListeners) {
      listener(message);
    }
  }

  emitPresence(users: PresenceUser[]): void {
    this.onlineUsers = users;
    for (const listener of this.presenceListeners) {
      listener(users);
    }
  }

  emitTyping(event: ChatTypingEvent): void {
    for (const listener of this.typingListeners) {
      listener(event);
    }
  }

  emitChatUpdated(message: ChatMessageRecord): void {
    const existing = this.chatByWorkspace.get(message.workspaceId) ?? [];
    const next = existing.map((item) => (item.id === message.id ? message : item));
    this.chatByWorkspace.set(message.workspaceId, next);
    this.cachedChatByWorkspace.set(message.workspaceId, next);
    for (const listener of this.chatUpdatedListeners) {
      listener(message);
    }
  }

  emitChatDeleted(event: ChatMessageDeletedEvent): void {
    const existing = this.chatByWorkspace.get(event.workspaceId) ?? [];
    const next = existing.map((item) =>
      item.id === event.id
        ? {
            ...item,
            body: "삭제된 메시지입니다.",
            deletedAt: event.deletedAt,
            mentions: [],
            attachments: [],
          }
        : item,
    );
    this.chatByWorkspace.set(event.workspaceId, next);
    this.cachedChatByWorkspace.set(event.workspaceId, next);
    for (const listener of this.chatDeletedListeners) {
      listener(event);
    }
  }

  async getStatus(): Promise<RealtimeStatus> {
    this.calls.push({ method: "getStatus" });
    return this.status;
  }

  async setHubUrl(url: string | null): Promise<RealtimeStatus> {
    this.calls.push({ method: "setHubUrl", args: url });
    const trimmed = url?.trim() ?? "";
    if (!trimmed) {
      this.status = {
        state: "unconfigured",
        hubUrl: null,
        installationIds: [],
        lastError: null,
      };
    } else {
      this.status = {
        state: "connected",
        hubUrl: trimmed.replace(/\/+$/, ""),
        installationIds: [1001],
        lastError: null,
      };
    }
    this.emitStatus(this.status);
    return this.status;
  }

  async reconnect(): Promise<RealtimeStatus> {
    this.calls.push({ method: "reconnect" });
    if (!this.status.hubUrl) {
      this.status = {
        state: "unconfigured",
        hubUrl: null,
        installationIds: [],
        lastError: null,
      };
      return this.status;
    }
    this.status = {
      ...this.status,
      state: "connected",
      installationIds:
        this.status.installationIds.length > 0
          ? this.status.installationIds
          : [1001],
      lastError: null,
    };
    this.emitStatus(this.status);
    return this.status;
  }

  async listSharedWorkspaces(): Promise<SharedWorkspaceRecord[]> {
    this.calls.push({ method: "listSharedWorkspaces" });
    return [...this.sharedWorkspaces];
  }

  async publishSharedWorkspace(
    input: PublishSharedWorkspaceInput,
  ): Promise<SharedWorkspaceRecord> {
    this.calls.push({ method: "publishSharedWorkspace", args: input });
    const record: SharedWorkspaceRecord = {
      ...input,
      installationId: this.status.installationIds[0] ?? 1001,
      updatedByLogin: "hyeeun",
      updatedAt: new Date().toISOString(),
    };
    this.sharedWorkspaces = [
      record,
      ...this.sharedWorkspaces.filter(
        (item) => item.workspaceId !== record.workspaceId,
      ),
    ];
    return record;
  }

  async deleteSharedWorkspace(workspaceId: string): Promise<void> {
    this.calls.push({ method: "deleteSharedWorkspace", args: workspaceId });
    this.sharedWorkspaces = this.sharedWorkspaces.filter(
      (item) => item.workspaceId !== workspaceId,
    );
  }

  async listNotifications(
    _since?: string,
    limit = 50,
  ): Promise<PrNotificationEvent[]> {
    this.calls.push({ method: "listNotifications", args: { limit } });
    return this.notifications.slice(0, limit);
  }

  async listChatMessages(
    workspaceId: string,
    before?: string,
    limit = 50,
  ): Promise<ChatHistoryPage> {
    this.calls.push({
      method: "listChatMessages",
      args: { workspaceId, before, limit },
    });
    const all = this.chatByWorkspace.get(workspaceId) ?? [];
    let filtered = all;
    if (before) {
      const [createdAt] = before.split("|");
      filtered = all.filter((m) => m.createdAt < createdAt);
    }
    const hasMore = filtered.length > limit;
    const messages = hasMore ? filtered.slice(filtered.length - limit) : filtered;
    const nextBefore =
      hasMore && messages.length > 0
        ? `${messages[0].createdAt}|${messages[0].id}`
        : null;
    return { messages, nextBefore };
  }

  async listCachedChatMessages(workspaceId: string): Promise<ChatMessageRecord[]> {
    this.calls.push({ method: "listCachedChatMessages", args: { workspaceId } });
    return [...(this.cachedChatByWorkspace.get(workspaceId) ?? [])];
  }

  async syncChatMessages(workspaceId: string): Promise<ChatSyncResult> {
    this.calls.push({ method: "syncChatMessages", args: { workspaceId } });
    const cached = this.cachedChatByWorkspace.get(workspaceId) ?? [];
    const server = this.chatByWorkspace.get(workspaceId) ?? [];
    const byId = new Map<string, ChatMessageRecord>();
    for (const msg of cached) byId.set(msg.id, msg);
    let appendedCount = 0;
    for (const msg of server) {
      if (!byId.has(msg.id)) appendedCount += 1;
      byId.set(msg.id, msg);
    }
    const merged = Array.from(byId.values()).sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
    this.cachedChatByWorkspace.set(workspaceId, merged);
    return {
      messages: merged,
      appendedCount,
      fromCache: cached.length > 0,
    };
  }

  async sendChatMessage(
    workspaceId: string,
    body: string,
    attachments: ChatAttachmentRecord[] = [],
  ): Promise<ChatMessageRecord> {
    this.calls.push({
      method: "sendChatMessage",
      args: { workspaceId, body, attachments },
    });
    const trimmed = body.trim();
    const mentions = Array.from(
      new Set(
        Array.from(trimmed.matchAll(/@([a-zA-Z0-9-]+)/g)).map((m) =>
          m[1].toLowerCase(),
        ),
      ),
    );
    const message: ChatMessageRecord = {
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      workspaceId,
      installationId: this.status.installationIds[0] ?? 1001,
      authorId: 7,
      authorLogin: "hyeeun",
      authorAvatarUrl: "https://example.test/avatar.png",
      body: trimmed,
      createdAt: new Date().toISOString(),
      editedAt: null,
      deletedAt: null,
      mentions,
      attachments,
    };
    this.emitChatMessage(message);
    return message;
  }

  async uploadChatImage(
    workspaceId: string,
    bytesBase64: string,
    width: number,
    height: number,
  ): Promise<ChatAttachmentRecord> {
    this.calls.push({
      method: "uploadChatImage",
      args: { workspaceId, width, height },
    });
    const id = `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    this.mediaByAttachmentId.set(id, `data:image/webp;base64,${bytesBase64}`);
    return {
      id,
      mimeType: "image/webp",
      width,
      height,
      sizeBytes: Math.max(12, Math.floor((bytesBase64.length * 3) / 4)),
    };
  }

  async getChatImageDataUrl(
    workspaceId: string,
    attachmentId: string,
  ): Promise<string> {
    this.calls.push({
      method: "getChatImageDataUrl",
      args: { workspaceId, attachmentId },
    });
    return (
      this.mediaByAttachmentId.get(attachmentId) ??
      "data:image/webp;base64,UklGRhIAAABXRUJQVlA4TAYAAAAvAAAAAAfQ//73v/+BiOh/AAA="
    );
  }

  async uploadChatFile(
    workspaceId: string,
    fileName: string,
    dataBase64: string,
  ): Promise<ChatAttachmentRecord> {
    this.calls.push({ method: "uploadChatFile", args: { workspaceId, fileName } });
    return {
      id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      fileName,
      mimeType: "application/octet-stream",
      width: 0,
      height: 0,
      sizeBytes: Math.floor((dataBase64.replace(/=+$/, "").length * 3) / 4),
    };
  }

  async saveChatFile(
    workspaceId: string,
    attachmentId: string,
    fileName: string,
  ): Promise<boolean> {
    this.calls.push({
      method: "saveChatFile",
      args: { workspaceId, attachmentId, fileName },
    });
    return true;
  }

  async listChatReactions(
    workspaceId: string,
    messageIds: string[],
  ): Promise<ChatReactionsByMessage> {
    this.calls.push({
      method: "listChatReactions",
      args: { workspaceId, messageIds },
    });
    const workspace = this.chatReactionsByWorkspace.get(workspaceId) ?? {};
    return Object.fromEntries(
      messageIds
        .filter((id) => Object.hasOwn(workspace, id) && workspace[id].length > 0)
        .map((id) => [id, workspace[id].map((reaction) => ({ ...reaction }))]),
    );
  }

  async setChatReaction(
    workspaceId: string,
    messageId: string,
    emoji: string,
    active: boolean,
  ): Promise<ChatReaction[]> {
    this.calls.push({
      method: "setChatReaction",
      args: { workspaceId, messageId, emoji, active },
    });
    const workspace = this.chatReactionsByWorkspace.get(workspaceId) ?? {};
    const current = Object.hasOwn(workspace, messageId) ? workspace[messageId] : [];
    const index = current.findIndex((reaction) => reaction.emoji === emoji);
    const existing = current[index];
    const next = [...current];
    if (active !== (existing?.reactedByMe ?? false)) {
      const count = (existing?.count ?? 0) + (active ? 1 : -1);
      if (count === 0) {
        next.splice(index, 1);
      } else if (index === -1) {
        next.push({ emoji, count, reactedByMe: active });
      } else {
        next[index] = { emoji, count, reactedByMe: active };
      }
      this.chatReactionsByWorkspace.set(workspaceId, { ...workspace, [messageId]: next });
    }
    return next.map((reaction) => ({ ...reaction }));
  }

  async editChatMessage(
    workspaceId: string,
    messageId: string,
    body: string,
  ): Promise<ChatMessageRecord> {
    this.calls.push({
      method: "editChatMessage",
      args: { workspaceId, messageId, body },
    });
    const list = this.chatByWorkspace.get(workspaceId) ?? [];
    const found = list.find((item) => item.id === messageId);
    if (!found) {
      throw new Error("Message not found");
    }
    const updated: ChatMessageRecord = {
      ...found,
      body: body.trim(),
      editedAt: new Date().toISOString(),
    };
    this.emitChatUpdated(updated);
    return updated;
  }

  async deleteChatMessage(
    workspaceId: string,
    messageId: string,
  ): Promise<ChatMessageDeletedEvent> {
    this.calls.push({
      method: "deleteChatMessage",
      args: { workspaceId, messageId },
    });
    const event: ChatMessageDeletedEvent = {
      id: messageId,
      workspaceId,
      deletedAt: new Date().toISOString(),
    };
    this.emitChatDeleted(event);
    return event;
  }

  async sendTypingIndicator(
    workspaceId: string,
    isTyping: boolean,
  ): Promise<void> {
    this.calls.push({
      method: "sendTypingIndicator",
      args: { workspaceId, isTyping },
    });
  }

  async listPresence(): Promise<PresenceUser[]> {
    this.calls.push({ method: "listPresence" });
    return [...this.onlineUsers];
  }

  async listChatParticipants(
    workspaceId: string,
  ): Promise<ChatParticipantRecord[]> {
    this.calls.push({ method: "listChatParticipants", args: { workspaceId } });
    const explicit = this.participantsByWorkspace.get(workspaceId);
    if (explicit) {
      return [...explicit];
    }
    const map = new Map<number, ChatParticipantRecord>();
    for (const msg of this.chatByWorkspace.get(workspaceId) ?? []) {
      map.set(msg.authorId, {
        userId: msg.authorId,
        login: msg.authorLogin,
        avatarUrl: msg.authorAvatarUrl,
        lastMessageAt: msg.createdAt,
      });
    }
    return Array.from(map.values());
  }

  openChatWindows = new Set<string>();

  async openChatWindow(workspaceId: string, title?: string, transferId?: string): Promise<void> {
    this.calls.push({
      method: "openChatWindow",
      args: { workspaceId, title, ...(transferId === undefined ? {} : { transferId }) },
    });
    this.openChatWindows.add(workspaceId);
  }

  async focusChatWindow(workspaceId: string): Promise<boolean> {
    this.calls.push({ method: "focusChatWindow", args: { workspaceId } });
    return this.openChatWindows.has(workspaceId);
  }

  async setChatWindowAlwaysOnTop(alwaysOnTop: boolean): Promise<void> {
    this.calls.push({
      method: "setChatWindowAlwaysOnTop",
      args: { alwaysOnTop },
    });
    this.alwaysOnTop = alwaysOnTop;
  }

  async markChatRead(
    workspaceId: string,
    lastReadMessageId: string,
    lastReadAt?: string,
  ): Promise<void> {
    this.calls.push({
      method: "markChatRead",
      args: { workspaceId, lastReadMessageId, lastReadAt },
    });
    delete this.unreadCounts[workspaceId];
  }

  async listUnreadCounts(): Promise<Record<string, number>> {
    this.calls.push({ method: "listUnreadCounts" });
    return { ...this.unreadCounts };
  }

  async onStatus(
    listener: (status: RealtimeStatus) => void,
  ): Promise<Unlisten> {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  async onPrNotification(
    listener: (notification: PrNotificationEvent) => void,
  ): Promise<Unlisten> {
    this.prListeners.add(listener);
    return () => {
      this.prListeners.delete(listener);
    };
  }

  async onChatMessage(
    listener: (message: ChatMessageRecord) => void,
  ): Promise<Unlisten> {
    this.chatListeners.add(listener);
    return () => {
      this.chatListeners.delete(listener);
    };
  }

  async onPresence(
    listener: (users: PresenceUser[]) => void,
  ): Promise<Unlisten> {
    this.presenceListeners.add(listener);
    return () => {
      this.presenceListeners.delete(listener);
    };
  }

  async onTyping(
    listener: (event: ChatTypingEvent) => void,
  ): Promise<Unlisten> {
    this.typingListeners.add(listener);
    return () => {
      this.typingListeners.delete(listener);
    };
  }

  async onChatUpdated(
    listener: (message: ChatMessageRecord) => void,
  ): Promise<Unlisten> {
    this.chatUpdatedListeners.add(listener);
    return () => {
      this.chatUpdatedListeners.delete(listener);
    };
  }

  async onChatDeleted(
    listener: (event: ChatMessageDeletedEvent) => void,
  ): Promise<Unlisten> {
    this.chatDeletedListeners.add(listener);
    return () => {
      this.chatDeletedListeners.delete(listener);
    };
  }
}
