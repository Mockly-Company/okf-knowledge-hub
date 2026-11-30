import type {
  RealtimeHubGateway,
  Unlisten,
} from "@/features/realtime/RealtimeHubGateway";
import type {
  ChatHistoryPage,
  ChatMessageRecord,
  PrNotificationEvent,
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
  unreadCounts: Record<string, number> = {};
  calls: Array<{ method: string; args?: unknown }> = [];

  private statusListeners = new Set<(status: RealtimeStatus) => void>();
  private prListeners = new Set<(notification: PrNotificationEvent) => void>();
  private chatListeners = new Set<(message: ChatMessageRecord) => void>();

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
    for (const listener of this.chatListeners) {
      listener(message);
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

  async sendChatMessage(
    workspaceId: string,
    body: string,
  ): Promise<ChatMessageRecord> {
    this.calls.push({ method: "sendChatMessage", args: { workspaceId, body } });
    const message: ChatMessageRecord = {
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      workspaceId,
      installationId: this.status.installationIds[0] ?? 1001,
      authorId: 7,
      authorLogin: "hyeeun",
      authorAvatarUrl: "https://example.test/avatar.png",
      body: body.trim(),
      createdAt: new Date().toISOString(),
    };
    this.emitChatMessage(message);
    return message;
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
}
