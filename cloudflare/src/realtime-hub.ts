import type {
  ChatMessageRecord,
  Env,
  PresenceUser,
  RealtimeServerFrame,
} from "./types";

const MAX_DO_RING_MESSAGES = 100;

interface ClientSocketAttachment {
  userId: number;
  login: string;
  avatarUrl: string;
  installationId: number;
}

interface WorkspaceChatCache {
  messages: ChatMessageRecord[];
  hasMoreOlder: boolean;
}

function compareChatOrder(a: ChatMessageRecord, b: ChatMessageRecord): number {
  const cmp = a.createdAt.localeCompare(b.createdAt);
  return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
}

function parseCursor(cursor: string): { createdAt: string; id: string | null } {
  const sep = cursor.indexOf("|");
  if (sep === -1) {
    return { createdAt: cursor, id: null };
  }
  return {
    createdAt: cursor.slice(0, sep),
    id: cursor.slice(sep + 1),
  };
}

function isAfterCursor(msg: ChatMessageRecord, cursor: string): boolean {
  const { createdAt, id } = parseCursor(cursor);
  if (msg.createdAt > createdAt) {
    return true;
  }
  if (msg.createdAt === createdAt && id !== null) {
    return msg.id > id;
  }
  return false;
}

function isBeforeOrAtCursor(msg: ChatMessageRecord, cursor: string): boolean {
  return !isAfterCursor(msg, cursor);
}

export class WorkspaceRealtimeHub implements DurableObject {
  private readonly chatCache = new Map<string, WorkspaceChatCache>();

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
  ) {
    if (
      typeof this.state.setWebSocketAutoResponse === "function" &&
      typeof WebSocketRequestResponsePair !== "undefined"
    ) {
      this.state.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair("ping", "pong"),
      );
    }
  }

  private collectPresence(
    installationId?: number,
    excludeWs?: WebSocket,
  ): { installationId: number; onlineUsers: PresenceUser[] } {
    const users = new Map<number, PresenceUser>();
    let resolvedInstallationId = installationId ?? 0;

    for (const socket of this.state.getWebSockets()) {
      if (excludeWs && socket === excludeWs) {
        continue;
      }
      const attachment = socket.deserializeAttachment() as
        | ClientSocketAttachment
        | null
        | undefined;
      if (!attachment || !attachment.userId || !attachment.login) {
        continue;
      }
      if (!resolvedInstallationId && attachment.installationId) {
        resolvedInstallationId = attachment.installationId;
      }
      if (
        installationId &&
        attachment.installationId &&
        attachment.installationId !== installationId
      ) {
        continue;
      }
      if (!users.has(attachment.userId)) {
        users.set(attachment.userId, {
          userId: attachment.userId,
          login: attachment.login,
          avatarUrl: attachment.avatarUrl ?? "",
        });
      }
    }

    const onlineUsers = Array.from(users.values()).sort((a, b) =>
      a.login.localeCompare(b.login),
    );
    return { installationId: resolvedInstallationId, onlineUsers };
  }

  private broadcastFrame(frame: RealtimeServerFrame, excludeWs?: WebSocket): void {
    const serialized = JSON.stringify(frame);
    for (const socket of this.state.getWebSockets()) {
      if (excludeWs && socket === excludeWs) {
        continue;
      }
      try {
        socket.send(serialized);
      } catch {
        try {
          socket.close(1011, "send failed");
        } catch {
          // ignore already-closed socket
        }
      }
    }
  }

  private broadcastPresence(installationId?: number, excludeWs?: WebSocket): void {
    const presence = this.collectPresence(installationId, excludeWs);
    if (!presence.installationId) {
      return;
    }
    this.broadcastFrame(
      {
        type: "presence",
        installationId: presence.installationId,
        onlineUsers: presence.onlineUsers,
      },
      excludeWs,
    );
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/connect") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }
      const installationId = Number(url.searchParams.get("installationId") ?? "0");
      const userId = Number(url.searchParams.get("userId") ?? "0");
      const login = url.searchParams.get("login")?.trim() ?? "";
      const avatarUrl = url.searchParams.get("avatarUrl")?.trim() ?? "";

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];

      const attachment: ClientSocketAttachment = {
        userId,
        login,
        avatarUrl,
        installationId,
      };
      this.state.acceptWebSocket(server);
      server.serializeAttachment(attachment);

      const connectedFrame: RealtimeServerFrame = {
        type: "connected",
        installationId,
      };
      server.send(JSON.stringify(connectedFrame));
      this.broadcastPresence(installationId);

      return new Response(null, { status: 101, webSocket: client });
    }

    if (request.method === "POST" && url.pathname === "/broadcast") {
      const frame = (await request.json()) as RealtimeServerFrame;
      this.broadcastFrame(frame);
      return Response.json({ ok: true });
    }

    if (request.method === "GET" && url.pathname === "/presence") {
      const installationId = Number(url.searchParams.get("installationId") ?? "0");
      const presence = this.collectPresence(installationId || undefined);
      return Response.json({ onlineUsers: presence.onlineUsers });
    }

    if (request.method === "GET" && url.pathname === "/cache/recent") {
      const workspaceId = url.searchParams.get("workspaceId")?.trim() ?? "";
      const after = url.searchParams.get("after")?.trim() ?? "";
      const limit = Math.min(
        Math.max(Number(url.searchParams.get("limit") ?? MAX_DO_RING_MESSAGES) || MAX_DO_RING_MESSAGES, 1),
        MAX_DO_RING_MESSAGES,
      );
      const cached = this.chatCache.get(workspaceId);
      if (!cached) {
        return Response.json({ warmed: false, hit: false });
      }

      if (!after) {
        const sliced = cached.messages.slice(-limit);
        const truncatedInBuffer = cached.messages.length > limit;
        const nextBefore =
          (cached.hasMoreOlder || truncatedInBuffer) && sliced.length > 0
            ? `${sliced[0].createdAt}|${sliced[0].id}`
            : null;
        return Response.json({
          warmed: true,
          hit: true,
          messages: sliced,
          nextBefore,
        });
      }

      // If DO holds the full history or its oldest entry predates/equals the cursor, serve in-memory.
      const canServeFromBuffer =
        !cached.hasMoreOlder ||
        (cached.messages.length > 0 && isBeforeOrAtCursor(cached.messages[0], after));
      if (!canServeFromBuffer) {
        return Response.json({ warmed: true, hit: false });
      }

      const delta = cached.messages
        .filter((msg) => isAfterCursor(msg, after))
        .slice(0, limit);
      return Response.json({
        warmed: true,
        hit: true,
        messages: delta,
        nextBefore: null,
      });
    }

    if (request.method === "POST" && url.pathname === "/cache/warm") {
      const payload = (await request.json()) as {
        workspaceId: string;
        messages: ChatMessageRecord[];
        hasMoreOlder: boolean;
      };
      const sorted = [...payload.messages].sort(compareChatOrder);
      this.chatCache.set(payload.workspaceId, {
        messages: sorted.slice(-MAX_DO_RING_MESSAGES),
        hasMoreOlder:
          Boolean(payload.hasMoreOlder) || sorted.length > MAX_DO_RING_MESSAGES,
      });
      return Response.json({ ok: true });
    }

    if (request.method === "POST" && url.pathname === "/cache/append") {
      const payload = (await request.json()) as {
        workspaceId: string;
        message: ChatMessageRecord;
      };
      const existing = this.chatCache.get(payload.workspaceId);
      if (existing) {
        const deduped = existing.messages.filter((m) => m.id !== payload.message.id);
        deduped.push(payload.message);
        deduped.sort(compareChatOrder);
        if (deduped.length > MAX_DO_RING_MESSAGES) {
          existing.hasMoreOlder = true;
        }
        existing.messages = deduped.slice(-MAX_DO_RING_MESSAGES);
      }
      return Response.json({ ok: true });
    }

    if (request.method === "POST" && url.pathname === "/cache/update") {
      const payload = (await request.json()) as {
        workspaceId: string;
        message: ChatMessageRecord;
      };
      const existing = this.chatCache.get(payload.workspaceId);
      if (existing) {
        existing.messages = existing.messages.map((m) =>
          m.id === payload.message.id ? payload.message : m,
        );
      }
      return Response.json({ ok: true });
    }

    if (request.method === "POST" && url.pathname === "/cache/delete") {
      const payload = (await request.json()) as {
        workspaceId: string;
        messageId: string;
        deletedAt: string;
      };
      const existing = this.chatCache.get(payload.workspaceId);
      if (existing) {
        existing.messages = existing.messages.map((m) =>
          m.id === payload.messageId
            ? {
                ...m,
                body: "",
                deletedAt: payload.deletedAt,
                mentions: [],
                attachments: [],
              }
            : m,
        );
      }
      return Response.json({ ok: true });
    }

    return new Response("Not found", { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") {
      return;
    }
    if (message === "ping") {
      ws.send("pong");
      return;
    }
    try {
      const parsed = JSON.parse(message) as {
        type?: string;
        workspaceId?: unknown;
        isTyping?: unknown;
      };
      if (parsed.type === "ping") {
        const pong: RealtimeServerFrame = { type: "pong", ts: Date.now() };
        ws.send(JSON.stringify(pong));
        return;
      }
      if (
        parsed.type === "typing" &&
        typeof parsed.workspaceId === "string" &&
        parsed.workspaceId.trim()
      ) {
        const attachment = ws.deserializeAttachment() as
          | ClientSocketAttachment
          | null
          | undefined;
        if (attachment && attachment.userId && attachment.login) {
          this.broadcastFrame(
            {
              type: "typing",
              workspaceId: parsed.workspaceId.trim(),
              userId: attachment.userId,
              login: attachment.login,
              isTyping: parsed.isTyping !== false,
            },
            ws,
          );
        }
      }
    } catch {
      // Ignore malformed client frames
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const attachment = ws.deserializeAttachment() as
      | ClientSocketAttachment
      | null
      | undefined;
    try {
      ws.close(code, reason);
    } catch {
      // ignore
    }
    this.broadcastPresence(attachment?.installationId, ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const attachment = ws.deserializeAttachment() as
      | ClientSocketAttachment
      | null
      | undefined;
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // ignore
    }
    this.broadcastPresence(attachment?.installationId, ws);
  }
}
