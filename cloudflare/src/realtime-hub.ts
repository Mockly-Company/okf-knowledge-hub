import type { Env, RealtimeServerFrame } from "./types";

interface ClientSocketAttachment {
  userId: number;
  installationId: number;
}

export class WorkspaceRealtimeHub implements DurableObject {
  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
  ) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/connect") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }
      const installationId = Number(url.searchParams.get("installationId") ?? "0");
      const userId = Number(url.searchParams.get("userId") ?? "0");

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];

      const attachment: ClientSocketAttachment = { userId, installationId };
      this.state.acceptWebSocket(server);
      server.serializeAttachment(attachment);

      const connectedFrame: RealtimeServerFrame = {
        type: "connected",
        installationId,
      };
      server.send(JSON.stringify(connectedFrame));

      return new Response(null, { status: 101, webSocket: client });
    }

    if (request.method === "POST" && url.pathname === "/broadcast") {
      const frame = (await request.json()) as RealtimeServerFrame;
      const serialized = JSON.stringify(frame);
      for (const socket of this.state.getWebSockets()) {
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
      return Response.json({ ok: true });
    }

    return new Response("Not found", { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") {
      return;
    }
    try {
      const parsed = JSON.parse(message) as { type?: string };
      if (parsed.type === "ping") {
        const pong: RealtimeServerFrame = { type: "pong", ts: Date.now() };
        ws.send(JSON.stringify(pong));
      }
    } catch {
      // Ignore malformed client keepalive frames
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // ignore
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // ignore
    }
  }
}
