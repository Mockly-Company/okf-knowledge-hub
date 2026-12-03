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
import type { WebSessionStore } from "./WebSessionStore";

type WsServerFrame =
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

const HEARTBEAT_MS = 25_000;
const BASE_RECONNECT_MS = 2_000;
const MAX_RECONNECT_MS = 30_000;
const MAX_CACHED_MESSAGES = 200;
const MAX_IMAGE_URL_CACHE = 50;

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toWebSocketBase(hubUrl: string): string {
  const parsed = new URL(hubUrl);
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  return parsed.origin + parsed.pathname.replace(/\/+$/g, "");
}

function mergeMessages(
  existing: ChatMessageRecord[],
  incoming: ChatMessageRecord[],
): ChatMessageRecord[] {
  const byId = new Map<string, ChatMessageRecord>();
  for (const msg of existing) {
    byId.set(msg.id, msg);
  }
  for (const msg of incoming) {
    byId.set(msg.id, msg);
  }
  return Array.from(byId.values())
    .sort((a, b) => {
      const cmp = a.createdAt.localeCompare(b.createdAt);
      return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
    })
    .slice(-MAX_CACHED_MESSAGES);
}

export class WebRealtimeHubGateway implements RealtimeHubGateway {
  private status: RealtimeStatus;
  private sockets = new Map<number, WebSocket>();
  private presenceByInstallation = new Map<number, PresenceUser[]>();
  private chatCache = new Map<string, ChatMessageRecord[]>();
  private imageUrlCache = new Map<string, string>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private connecting = false;
  private manualDisconnect = false;

  private statusListeners = new Set<(status: RealtimeStatus) => void>();
  private prListeners = new Set<(notification: PrNotificationEvent) => void>();
  private chatListeners = new Set<(message: ChatMessageRecord) => void>();
  private chatUpdatedListeners = new Set<(message: ChatMessageRecord) => void>();
  private chatDeletedListeners = new Set<
    (event: ChatMessageDeletedEvent) => void
  >();
  private presenceListeners = new Set<(users: PresenceUser[]) => void>();
  private typingListeners = new Set<(event: ChatTypingEvent) => void>();

  constructor(
    private readonly session: WebSessionStore,
    private readonly WebSocketImpl: typeof WebSocket | undefined = typeof WebSocket !==
    "undefined"
      ? WebSocket
      : undefined,
  ) {
    this.status = {
      state: this.session.getAuth() ? "disconnected" : "disconnected",
      hubUrl: this.session.getHubUrl(),
      installationIds: [],
      lastError: null,
    };

    this.session.subscribe(() => {
      if (!this.session.getAuth()) {
        this.disconnectSockets();
        this.chatCache.clear();
        this.clearImageUrlCache();
        this.updateStatus({
          state: "disconnected",
          hubUrl: this.session.getHubUrl(),
          installationIds: [],
          lastError: null,
        });
      }
    });

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (
          document.visibilityState === "visible" &&
          this.session.getAuth() &&
          !this.manualDisconnect &&
          this.sockets.size === 0
        ) {
          void this.reconnect();
        }
      });
    }
    if (typeof window !== "undefined") {
      window.addEventListener("online", () => {
        if (this.session.getAuth() && !this.manualDisconnect && this.sockets.size === 0) {
          void this.reconnect();
        }
      });
    }
  }

  private updateStatus(next: RealtimeStatus): void {
    this.status = next;
    for (const listener of Array.from(this.statusListeners)) {
      listener(next);
    }
  }

  private emitMergedPresence(): void {
    const merged = new Map<number, PresenceUser>();
    for (const users of this.presenceByInstallation.values()) {
      for (const user of users) {
        if (!merged.has(user.userId)) {
          merged.set(user.userId, user);
        }
      }
    }
    const sorted = Array.from(merged.values()).sort((a, b) =>
      a.login.localeCompare(b.login),
    );
    for (const listener of Array.from(this.presenceListeners)) {
      listener(sorted);
    }
  }

  private disconnectSockets(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const ws of this.sockets.values()) {
      try {
        ws.close(1000, "client disconnect");
      } catch {
        // ignore close errors
      }
    }
    this.sockets.clear();
    this.presenceByInstallation.clear();
  }

  private scheduleReconnect(): void {
    if (this.manualDisconnect || !this.session.getAuth() || this.reconnectTimer !== null) {
      return;
    }
    const delay = Math.min(
      BASE_RECONNECT_MS * 2 ** this.reconnectAttempt,
      MAX_RECONNECT_MS,
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.reconnect();
    }, delay);
  }

  private handleWsFrame(frame: WsServerFrame): void {
    switch (frame.type) {
      case "presence":
        this.presenceByInstallation.set(frame.installationId, frame.onlineUsers);
        this.emitMergedPresence();
        break;
      case "typing":
        for (const listener of Array.from(this.typingListeners)) {
          listener({
            workspaceId: frame.workspaceId,
            userId: frame.userId,
            login: frame.login,
            isTyping: frame.isTyping,
          });
        }
        break;
      case "pr_notification":
        for (const listener of Array.from(this.prListeners)) {
          listener(frame.notification);
        }
        break;
      case "chat_message": {
        const cached = this.chatCache.get(frame.message.workspaceId) ?? [];
        this.chatCache.set(
          frame.message.workspaceId,
          mergeMessages(cached, [frame.message]),
        );
        for (const listener of Array.from(this.chatListeners)) {
          listener(frame.message);
        }
        break;
      }
      case "chat_message_updated": {
        const cached = this.chatCache.get(frame.message.workspaceId);
        if (cached) {
          this.chatCache.set(
            frame.message.workspaceId,
            cached.map((item) =>
              item.id === frame.message.id ? frame.message : item,
            ),
          );
        }
        for (const listener of Array.from(this.chatUpdatedListeners)) {
          listener(frame.message);
        }
        break;
      }
      case "chat_message_deleted": {
        const cached = this.chatCache.get(frame.workspaceId);
        if (cached) {
          this.chatCache.set(
            frame.workspaceId,
            cached.map((item) =>
              item.id === frame.messageId
                ? {
                    ...item,
                    body: "",
                    deletedAt: frame.deletedAt,
                    mentions: [],
                    attachments: [],
                  }
                : item,
            ),
          );
        }
        for (const listener of Array.from(this.chatDeletedListeners)) {
          listener({
            id: frame.messageId,
            workspaceId: frame.workspaceId,
            deletedAt: frame.deletedAt,
          });
        }
        break;
      }
      default:
        break;
    }
  }

  private async resolveInstallationId(workspaceId: string): Promise<number> {
    const known = this.session.findInstallationIdForWorkspace(workspaceId);
    if (known) {
      return known;
    }
    const workspaces = await this.listSharedWorkspaces();
    const matched = workspaces.find((item) => item.workspaceId === workspaceId);
    if (matched) {
      return matched.installationId;
    }
    const hubSession = await this.session.ensureValidHubSession();
    const fallback = hubSession.installationIds[0];
    if (!fallback) {
      throw new Error("연결된 GitHub App 설치 정보를 찾을 수 없습니다.");
    }
    return fallback;
  }

  async getStatus(): Promise<RealtimeStatus> {
    return this.status;
  }

  async setHubUrl(url: string | null): Promise<RealtimeStatus> {
    this.session.setHubUrl(url);
    return this.reconnect();
  }

  async reconnect(): Promise<RealtimeStatus> {
    if (this.connecting) {
      return this.status;
    }
    this.manualDisconnect = false;
    this.disconnectSockets();

    const hubUrl = this.session.getHubUrl();
    if (!this.session.getAuth()) {
      this.clearImageUrlCache();
      const next: RealtimeStatus = {
        state: "disconnected",
        hubUrl,
        installationIds: [],
        lastError: null,
      };
      this.updateStatus(next);
      return next;
    }

    this.connecting = true;
    this.updateStatus({
      state: "connecting",
      hubUrl,
      installationIds: this.status.installationIds,
      lastError: null,
    });

    try {
      const hubSession = await this.session.ensureValidHubSession(true);
      const installationIds = hubSession.installationIds;

      // Refresh shared workspace registry immediately so workspace switcher & chat have IDs.
      void this.listSharedWorkspaces().catch(() => undefined);

      if (installationIds.length > 0 && this.WebSocketImpl) {
        const ticketRes = await this.session.hubFetch("/api/realtime/ws-ticket", {
          method: "POST",
        });
        if (!ticketRes.ok) {
          throw new Error(`실시간 인증 티켓 발급 실패 (HTTP ${ticketRes.status})`);
        }
        const { ticket } = (await ticketRes.json()) as { ticket?: string };
        if (!ticket) {
          throw new Error("실시간 인증 티켓이 비어 있습니다.");
        }
        const wsBase = toWebSocketBase(hubUrl);
        for (const installationId of installationIds) {
          const wsUrl = `${wsBase}/api/realtime/ws?installationId=${installationId}&ticket=${encodeURIComponent(ticket)}`;
          const ws = new this.WebSocketImpl(wsUrl);
          this.sockets.set(installationId, ws);

          ws.onmessage = (event) => {
            if (typeof event.data !== "string" || event.data === "pong") {
              return;
            }
            try {
              const frame = JSON.parse(event.data) as WsServerFrame;
              this.handleWsFrame(frame);
            } catch {
              // ignore malformed frames
            }
          };

          ws.onclose = () => {
            if (this.sockets.get(installationId) === ws) {
              this.sockets.delete(installationId);
            }
            if (this.sockets.size === 0 && !this.manualDisconnect && this.session.getAuth()) {
              this.updateStatus({
                state: "disconnected",
                hubUrl: this.session.getHubUrl(),
                installationIds,
                lastError: null,
              });
              this.scheduleReconnect();
            }
          };

          ws.onerror = () => {
            // onclose handles reconnect backoff
          };
        }

        this.heartbeatTimer = setInterval(() => {
          for (const ws of this.sockets.values()) {
            if (ws.readyState === ws.OPEN) {
              try {
                ws.send(JSON.stringify({ type: "ping" }));
              } catch {
                // ignore
              }
            }
          }
        }, HEARTBEAT_MS);
      }

      this.reconnectAttempt = 0;
      const connected: RealtimeStatus = {
        state: "connected",
        hubUrl,
        installationIds,
        lastError: null,
      };
      this.updateStatus(connected);
      return connected;
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "실시간 허브 연결에 실패했습니다.";
      const failed: RealtimeStatus = {
        state: "error",
        hubUrl,
        installationIds: [],
        lastError: message,
      };
      this.updateStatus(failed);
      this.scheduleReconnect();
      return failed;
    } finally {
      this.connecting = false;
    }
  }

  async listSharedWorkspaces(): Promise<SharedWorkspaceRecord[]> {
    if (!this.session.getAuth()) {
      return [];
    }
    const res = await this.session.hubFetch("/api/workspaces");
    if (!res.ok) {
      throw new Error(`공유 워크스페이스 목록 조회 실패 (HTTP ${res.status})`);
    }
    const data = (await res.json()) as { workspaces?: SharedWorkspaceRecord[] };
    const list = Array.isArray(data.workspaces) ? data.workspaces : [];
    this.session.setSharedWorkspaces(list);
    return list;
  }

  async publishSharedWorkspace(
    input: PublishSharedWorkspaceInput,
  ): Promise<SharedWorkspaceRecord> {
    const installationId = await this.resolveInstallationId(input.workspaceId);
    const res = await this.session.hubFetch(
      `/api/workspaces/${encodeURIComponent(input.workspaceId)}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...input, installationId }),
      },
    );
    if (!res.ok) {
      throw new Error(`워크스페이스 공유 저장 실패 (HTTP ${res.status})`);
    }
    const data = (await res.json()) as { workspace: SharedWorkspaceRecord };
    const existing = this.session
      .getSharedWorkspaces()
      .filter((item) => item.workspaceId !== data.workspace.workspaceId);
    this.session.setSharedWorkspaces([data.workspace, ...existing]);
    return data.workspace;
  }

  async deleteSharedWorkspace(workspaceId: string): Promise<void> {
    const res = await this.session.hubFetch(
      `/api/workspaces/${encodeURIComponent(workspaceId)}`,
      { method: "DELETE" },
    );
    if (!res.ok) {
      throw new Error(`공유 워크스페이스 삭제 실패 (HTTP ${res.status})`);
    }
    this.session.setSharedWorkspaces(
      this.session
        .getSharedWorkspaces()
        .filter((item) => item.workspaceId !== workspaceId),
    );
  }

  async listNotifications(
    since?: string,
    limit?: number,
  ): Promise<PrNotificationEvent[]> {
    if (!this.session.getAuth()) {
      return [];
    }
    const params = new URLSearchParams();
    if (since) params.set("since", since);
    if (limit) params.set("limit", String(limit));
    const query = params.toString();
    const res = await this.session.hubFetch(
      `/api/notifications${query ? `?${query}` : ""}`,
    );
    if (!res.ok) {
      return [];
    }
    const data = (await res.json()) as { notifications?: PrNotificationEvent[] };
    return Array.isArray(data.notifications) ? data.notifications : [];
  }

  async listCachedChatMessages(workspaceId: string): Promise<ChatMessageRecord[]> {
    return this.chatCache.get(workspaceId) ?? [];
  }

  async syncChatMessages(workspaceId: string): Promise<ChatSyncResult> {
    const installationId = await this.resolveInstallationId(workspaceId);
    const cached = this.chatCache.get(workspaceId) ?? [];
    const last = cached[cached.length - 1];
    const params = new URLSearchParams({
      installationId: String(installationId),
      limit: "100",
    });
    if (last) {
      params.set("after", `${last.createdAt}|${last.id}`);
    }
    const res = await this.session.hubFetch(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/chat?${params.toString()}`,
    );
    if (!res.ok) {
      throw new Error(`채팅 동기화에 실패했습니다. (HTTP ${res.status})`);
    }
    const data = (await res.json()) as { messages?: ChatMessageRecord[] };
    const incoming = Array.isArray(data.messages) ? data.messages : [];
    const merged = mergeMessages(cached, incoming);
    this.chatCache.set(workspaceId, merged);
    return {
      messages: merged,
      appendedCount: incoming.length,
      fromCache: cached.length > 0,
    };
  }

  async listChatMessages(
    workspaceId: string,
    before?: string,
    limit = 100,
  ): Promise<ChatHistoryPage> {
    const installationId = await this.resolveInstallationId(workspaceId);
    const params = new URLSearchParams({
      installationId: String(installationId),
      limit: String(limit),
    });
    if (before) {
      params.set("before", before);
    }
    const res = await this.session.hubFetch(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/chat?${params.toString()}`,
    );
    if (!res.ok) {
      throw new Error(`채팅 목록 조회에 실패했습니다. (HTTP ${res.status})`);
    }
    const data = (await res.json()) as {
      messages?: ChatMessageRecord[];
      nextBefore?: string | null;
    };
    const messages = Array.isArray(data.messages) ? data.messages : [];
    if (!before) {
      const existing = this.chatCache.get(workspaceId) ?? [];
      this.chatCache.set(workspaceId, mergeMessages(existing, messages));
    }
    return {
      messages,
      nextBefore: data.nextBefore ?? null,
    };
  }

  async sendChatMessage(
    workspaceId: string,
    body: string,
    attachments: ChatAttachmentRecord[] = [],
  ): Promise<ChatMessageRecord> {
    const installationId = await this.resolveInstallationId(workspaceId);
    const res = await this.session.hubFetch(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/chat`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          installationId,
          body,
          attachments: attachments.length > 0 ? attachments : undefined,
        }),
      },
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(
        errText || `메시지 전송에 실패했습니다. (HTTP ${res.status})`,
      );
    }
    const data = (await res.json()) as { message: ChatMessageRecord };
    const existing = this.chatCache.get(workspaceId) ?? [];
    this.chatCache.set(workspaceId, mergeMessages(existing, [data.message]));
    return data.message;
  }

  async uploadChatImage(
    workspaceId: string,
    bytesBase64: string,
    width: number,
    height: number,
  ): Promise<ChatAttachmentRecord> {
    const installationId = await this.resolveInstallationId(workspaceId);
    const bytes = base64ToUint8Array(bytesBase64);
    const params = new URLSearchParams({
      installationId: String(installationId),
      width: String(Math.round(width)),
      height: String(Math.round(height)),
    });
    const res = await this.session.hubFetch(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/chat/attachments?${params.toString()}`,
      {
        method: "POST",
        headers: { "Content-Type": "image/webp" },
        body: bytes.buffer as ArrayBuffer,
      },
    );
    if (!res.ok) {
      throw new Error(`이미지 업로드에 실패했습니다. (HTTP ${res.status})`);
    }
    const data = (await res.json()) as { attachment: ChatAttachmentRecord };
    return data.attachment;
  }

  private revokeImageUrl(url: string): void {
    if (
      url.startsWith("blob:") &&
      typeof URL !== "undefined" &&
      typeof URL.revokeObjectURL === "function"
    ) {
      URL.revokeObjectURL(url);
    }
  }

  private clearImageUrlCache(): void {
    for (const url of this.imageUrlCache.values()) {
      this.revokeImageUrl(url);
    }
    this.imageUrlCache.clear();
  }

  async getChatImageDataUrl(
    workspaceId: string,
    attachmentId: string,
  ): Promise<string> {
    const cacheKey = `${workspaceId}:${attachmentId}`;
    const cached = this.imageUrlCache.get(cacheKey);
    if (cached) {
      // Refresh insertion order for LRU eviction.
      this.imageUrlCache.delete(cacheKey);
      this.imageUrlCache.set(cacheKey, cached);
      return cached;
    }
    const installationId = await this.resolveInstallationId(workspaceId);
    const res = await this.session.hubFetch(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/chat/attachments/${encodeURIComponent(attachmentId)}?installationId=${installationId}`,
    );
    if (!res.ok) {
      throw new Error(`이미지를 불러오지 못했습니다. (HTTP ${res.status})`);
    }
    const blob = await res.blob();
    const url =
      typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(blob)
        : await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(new Error("이미지 디코딩 실패"));
            reader.readAsDataURL(blob);
          });
    if (this.imageUrlCache.has(cacheKey)) {
      const previous = this.imageUrlCache.get(cacheKey);
      this.imageUrlCache.delete(cacheKey);
      if (previous) {
        this.revokeImageUrl(previous);
      }
    }
    while (this.imageUrlCache.size >= MAX_IMAGE_URL_CACHE) {
      const oldestKey = this.imageUrlCache.keys().next().value;
      if (!oldestKey) {
        break;
      }
      const oldestUrl = this.imageUrlCache.get(oldestKey);
      this.imageUrlCache.delete(oldestKey);
      if (oldestUrl) {
        this.revokeImageUrl(oldestUrl);
      }
    }
    this.imageUrlCache.set(cacheKey, url);
    return url;
  }

  async uploadChatFile(
    workspaceId: string,
    fileName: string,
    dataBase64: string,
  ): Promise<ChatAttachmentRecord> {
    const installationId = await this.resolveInstallationId(workspaceId);
    const bytes = base64ToUint8Array(dataBase64);
    const params = new URLSearchParams({
      installationId: String(installationId),
      fileName,
    });
    const res = await this.session.hubFetch(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/chat/attachments?${params.toString()}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: bytes.buffer as ArrayBuffer,
      },
    );
    if (!res.ok) {
      throw new Error(`파일 업로드에 실패했습니다. (HTTP ${res.status})`);
    }
    const data = (await res.json()) as { attachment: ChatAttachmentRecord };
    return data.attachment;
  }

  async saveChatFile(
    workspaceId: string,
    attachmentId: string,
    fileName: string,
  ): Promise<boolean> {
    const installationId = await this.resolveInstallationId(workspaceId);
    const res = await this.session.hubFetch(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/chat/attachments/${encodeURIComponent(attachmentId)}?installationId=${installationId}`,
    );
    if (!res.ok) {
      throw new Error(`파일을 내려받지 못했습니다. (HTTP ${res.status})`);
    }
    const blob = await res.blob();
    if (
      typeof document === "undefined" ||
      typeof URL === "undefined" ||
      typeof URL.createObjectURL !== "function"
    ) {
      return false;
    }
    const objectUrl = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = fileName;
      anchor.style.display = "none";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      return true;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  async listChatReactions(
    workspaceId: string,
    messageIds: string[],
  ): Promise<ChatReactionsByMessage> {
    if (messageIds.length === 0) {
      return {};
    }
    const installationId = await this.resolveInstallationId(workspaceId);
    const params = new URLSearchParams({
      installationId: String(installationId),
      messageIds: messageIds.join(","),
    });
    const res = await this.session.hubFetch(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/chat/reactions?${params.toString()}`,
    );
    if (!res.ok) {
      throw new Error(`반응 목록을 불러오지 못했습니다. (HTTP ${res.status})`);
    }
    const data = (await res.json()) as {
      reactionsByMessage?: ChatReactionsByMessage;
    };
    return data.reactionsByMessage ?? {};
  }

  async setChatReaction(
    workspaceId: string,
    messageId: string,
    emoji: string,
    active: boolean,
  ): Promise<ChatReaction[]> {
    const installationId = await this.resolveInstallationId(workspaceId);
    const res = await this.session.hubFetch(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/chat/reactions`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          installationId,
          messageId,
          emoji,
          active,
        }),
      },
    );
    if (!res.ok) {
      throw new Error(`반응을 저장하지 못했습니다. (HTTP ${res.status})`);
    }
    const data = (await res.json()) as { reactions?: ChatReaction[] };
    return Array.isArray(data.reactions) ? data.reactions : [];
  }

  async editChatMessage(
    workspaceId: string,
    messageId: string,
    body: string,
  ): Promise<ChatMessageRecord> {
    const res = await this.session.hubFetch(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/chat/${encodeURIComponent(messageId)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body }),
      },
    );
    if (!res.ok) {
      throw new Error(`메시지 수정에 실패했습니다. (HTTP ${res.status})`);
    }
    const data = (await res.json()) as { message: ChatMessageRecord };
    return data.message;
  }

  async deleteChatMessage(
    workspaceId: string,
    messageId: string,
  ): Promise<ChatMessageDeletedEvent> {
    const res = await this.session.hubFetch(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/chat/${encodeURIComponent(messageId)}`,
      { method: "DELETE" },
    );
    if (!res.ok) {
      throw new Error(`메시지 삭제에 실패했습니다. (HTTP ${res.status})`);
    }
    const data = (await res.json()) as {
      workspaceId: string;
      messageId: string;
      deletedAt: string;
    };
    return {
      id: data.messageId,
      workspaceId: data.workspaceId,
      deletedAt: data.deletedAt,
    };
  }

  async sendTypingIndicator(
    workspaceId: string,
    isTyping: boolean,
  ): Promise<void> {
    const installationId = this.session.findInstallationIdForWorkspace(workspaceId);
    const socket = installationId ? this.sockets.get(installationId) : undefined;
    if (socket && socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify({ type: "typing", workspaceId, isTyping }));
    }
  }

  async listPresence(): Promise<PresenceUser[]> {
    if (!this.session.getAuth()) {
      return [];
    }
    const res = await this.session.hubFetch("/api/realtime/presence");
    if (!res.ok) {
      return [];
    }
    const data = (await res.json()) as { onlineUsers?: PresenceUser[] };
    return Array.isArray(data.onlineUsers) ? data.onlineUsers : [];
  }

  async listChatParticipants(
    workspaceId: string,
  ): Promise<ChatParticipantRecord[]> {
    const installationId = await this.resolveInstallationId(workspaceId);
    const res = await this.session.hubFetch(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/chat/participants?installationId=${installationId}`,
    );
    if (!res.ok) {
      return [];
    }
    const data = (await res.json()) as {
      participants?: ChatParticipantRecord[];
    };
    return Array.isArray(data.participants) ? data.participants : [];
  }

  async openChatWindow(): Promise<void> {
    // Web PWA runs in a single window; chat is already open in the current tab.
  }

  async focusChatWindow(): Promise<boolean> {
    return false;
  }

  async setChatWindowAlwaysOnTop(): Promise<void> {
    // Desktop-only window flag; no-op on web.
  }

  async markChatRead(
    workspaceId: string,
    lastReadMessageId: string,
    lastReadAt?: string,
  ): Promise<void> {
    const installationId = await this.resolveInstallationId(workspaceId);
    await this.session.hubFetch(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/chat/read`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          installationId,
          lastReadMessageId,
          lastReadAt,
        }),
      },
    );
  }

  async listUnreadCounts(): Promise<Record<string, number>> {
    if (!this.session.getAuth()) {
      return {};
    }
    const res = await this.session.hubFetch("/api/chat/unread");
    if (!res.ok) {
      return {};
    }
    const data = (await res.json()) as {
      unreadCounts?: Record<string, number>;
    };
    return data.unreadCounts ?? {};
  }

  async onStatus(listener: (status: RealtimeStatus) => void): Promise<Unlisten> {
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
