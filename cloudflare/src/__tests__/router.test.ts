import { describe, expect, it } from "vitest";
import { signSessionJwt } from "../crypto";
import { WorkspaceRealtimeHub } from "../realtime-hub";
import { handleRequest } from "../router";
import type { Env, RealtimeServerFrame } from "../types";

async function signWebhook(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(body),
  );
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
}

class InMemoryD1 {
  workspaces = new Map<string, Record<string, unknown>>();
  notifications = new Map<string, Record<string, unknown>>();
  chatMessages: Array<Record<string, unknown>> = [];
  chatReactions: Array<{ messageId: unknown; emoji: unknown; userId: unknown }> = [];
  fileLinks = new Map<string, string>();
  readCursors = new Map<string, Record<string, unknown>>();

  prepare(sql: string) {
    return new InMemoryStatement(this, sql);
  }

  async batch(statements: InMemoryStatement[]) {
    const messages = [...this.chatMessages];
    const fileLinks = new Map(this.fileLinks);
    const readCursors = new Map(this.readCursors);
    try {
      for (const statement of statements) await statement.run();
    } catch (error) {
      this.chatMessages = messages;
      this.fileLinks = fileLinks;
      this.readCursors = readCursors;
      throw error;
    }
  }
}

function chatFileLinkKey(installationId: unknown, workspaceId: unknown, fileId: unknown) {
  return JSON.stringify([installationId, workspaceId, fileId]);
}

class InMemoryStatement {
  private args: unknown[] = [];

  constructor(
    private readonly db: InMemoryD1,
    private readonly sql: string,
  ) {}

  bind(...args: unknown[]) {
    this.args = args;
    return this;
  }

  async run() {
    const q = this.sql.replace(/\s+/g, " ").trim();
    if (q.startsWith("INSERT INTO pr_notifications")) {
      const [
        id,
        delivery_id,
        installation_id,
        repository_id,
        repository_full_name,
        pr_number,
        action,
        title,
        url,
        author_login,
        author_avatar_url,
        is_draft,
        created_at,
      ] = this.args;
      if (this.db.notifications.has(String(delivery_id))) {
        return { success: true, meta: { changes: 0 } };
      }
      this.db.notifications.set(String(delivery_id), {
        id,
        delivery_id,
        installation_id,
        repository_id,
        repository_full_name,
        pr_number,
        action,
        title,
        url,
        author_login,
        author_avatar_url,
        is_draft,
        created_at,
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (q.startsWith("INSERT INTO workspace_registry")) {
      const [
        workspace_id,
        installation_id,
        base_repository_id,
        base_repository_full_name,
        name,
        docs_repository_id,
        docs_repository_full_name,
        project_id,
        project_owner,
        project_number,
        project_title,
        project_scope,
        updated_by_login,
        updated_at,
      ] = this.args;
      this.db.workspaces.set(String(workspace_id), {
        workspace_id,
        installation_id,
        base_repository_id,
        base_repository_full_name,
        name,
        docs_repository_id,
        docs_repository_full_name,
        project_id,
        project_owner,
        project_number,
        project_title,
        project_scope,
        updated_by_login,
        updated_at,
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (q.startsWith("DELETE FROM workspace_registry")) {
      const deleted = this.db.workspaces.delete(String(this.args[0]));
      return { success: true, meta: { changes: deleted ? 1 : 0 } };
    }

    if (q.startsWith("INSERT INTO chat_messages")) {
      const [
        id,
        workspace_id,
        installation_id,
        author_id,
        author_login,
        author_avatar_url,
        body,
        created_at,
        attachments_json,
      ] = this.args;
      this.db.chatMessages.push({
        id,
        workspace_id,
        installation_id,
        author_id,
        author_login,
        author_avatar_url,
        body,
        created_at,
        attachments_json: attachments_json ?? null,
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (q.startsWith("INSERT INTO chat_read_cursors")) {
      const [workspace_id, user_id, last_read_message_id, last_read_at] =
        this.args;
      this.db.readCursors.set(`${workspace_id}::${user_id}`, {
        workspace_id,
        user_id,
        last_read_message_id,
        last_read_at,
      });
      return { success: true, meta: { changes: 1 } };
    }
    if (q.startsWith("INSERT INTO chat_file_links")) {
      const [installationId, workspaceId, attachmentId, messageId] = this.args;
      const key = chatFileLinkKey(installationId, workspaceId, attachmentId);
      if (this.db.fileLinks.has(key)) throw new Error("Duplicate chat file link");
      this.db.fileLinks.set(key, String(messageId));
      return { success: true, meta: { changes: 1 } };
    }

    if (q.startsWith("INSERT INTO chat_reactions")) {
      const [emoji, userId, messageId, workspaceId, installationId] = this.args;
      if (this.db.chatMessages.some((message) => message.id === messageId &&
          message.workspace_id === workspaceId && message.installation_id === installationId &&
          !message.deleted_at) &&
          !this.db.chatReactions.some((reaction) => reaction.emoji === emoji &&
            reaction.userId === userId && reaction.messageId === messageId)) {
        this.db.chatReactions.push({ emoji, userId, messageId });
      }
      return { success: true };
    }

    if (q.startsWith("DELETE FROM chat_reactions")) {
      const [messageId, emoji, userId] = this.args;
      this.db.chatReactions = this.db.chatReactions.filter((reaction) =>
        reaction.messageId !== messageId || reaction.emoji !== emoji || reaction.userId !== userId);
      return { success: true };
    }

    if (q.startsWith("UPDATE chat_messages SET body = ?, edited_at = ?")) {
      const [body, edited_at, workspace_id, id] = this.args;
      const target = this.db.chatMessages.find(
        (m) => m.workspace_id === workspace_id && m.id === id,
      );
      if (target) {
        target.body = body;
        target.edited_at = edited_at;
      }
      return { success: true, meta: { changes: target ? 1 : 0 } };
    }

    if (
      q.startsWith(
        "UPDATE chat_messages SET body = '', deleted_at = ?, attachments_json = NULL",
      ) ||
      q.startsWith("UPDATE chat_messages SET body = '', deleted_at = ?")
    ) {
      const [deleted_at, workspace_id, id] = this.args;
      const target = this.db.chatMessages.find(
        (m) => m.workspace_id === workspace_id && m.id === id,
      );
      if (target) {
        target.body = "";
        target.deleted_at = deleted_at;
        target.attachments_json = null;
      }
      return { success: true, meta: { changes: target ? 1 : 0 } };
    }

    throw new Error(`Unhandled run SQL: ${q}`);
  }

  async first<T>() {
    const q = this.sql.replace(/\s+/g, " ").trim();
    if (q.startsWith("SELECT installation_id FROM workspace_registry")) {
      const row = this.db.workspaces.get(String(this.args[0]));
      return (row ? { installation_id: row.installation_id } : null) as T | null;
    }
    if (q.includes("FROM chat_messages WHERE workspace_id = ? AND id = ?")) {
      const [workspace_id, id] = this.args;
      const row = this.db.chatMessages.find(
        (m) => m.workspace_id === workspace_id && m.id === id,
      );
      return (row ?? null) as T | null;
    }
    if (q.startsWith("SELECT id FROM chat_messages WHERE id = ? AND workspace_id = ?")) {
      const [id, workspaceId, installationId] = this.args;
      const found = this.db.chatMessages.some((message) => message.id === id &&
        message.workspace_id === workspaceId && message.installation_id === installationId &&
        !message.deleted_at);
      return (found ? { id } : null) as T | null;
    }
    throw new Error(`Unhandled first SQL: ${q}`);
  }

  async all<T>() {
    const q = this.sql.replace(/\s+/g, " ").trim();
    if (q.includes("FROM chat_file_links l")) {
      const [workspaceId, installationId, ...attachmentIds] = this.args;
      const messageIds = new Set(attachmentIds.map((id) =>
        this.db.fileLinks.get(chatFileLinkKey(installationId, workspaceId, id))));
      const results = this.db.chatMessages.filter((message) =>
        messageIds.has(String(message.id)) && message.workspace_id === workspaceId &&
        message.installation_id === installationId);
      return { results: results as T[] };
    }
    if (q.includes("FROM chat_reactions r")) {
      const [userId, workspaceId, installationId, ...ids] = this.args;
      const result = new Map<string, { message_id: unknown; emoji: unknown; reaction_count: number; reacted_by_me: number }>();
      for (const reaction of this.db.chatReactions) {
        if (!ids.includes(reaction.messageId) ||
            !this.db.chatMessages.some((message) => message.id === reaction.messageId &&
              message.workspace_id === workspaceId && message.installation_id === installationId &&
              !message.deleted_at)) continue;
        const key = JSON.stringify([reaction.messageId, reaction.emoji]);
        const row = result.get(key) ?? {
          message_id: reaction.messageId, emoji: reaction.emoji, reaction_count: 0, reacted_by_me: 0,
        };
        row.reaction_count++;
        if (reaction.userId === userId) row.reacted_by_me = 1;
        result.set(key, row);
      }
      return { results: Array.from(result.values()) as T[] };
    }
    if (q.includes("FROM workspace_registry")) {
      const allowed = new Set(this.args.map(Number));
      const results = Array.from(this.db.workspaces.values())
        .filter((r) => allowed.has(Number(r.installation_id)))
        .sort((a, b) =>
          String(b.updated_at).localeCompare(String(a.updated_at)),
        );
      return { results: results as T[] };
    }

    if (q.includes("FROM pr_notifications")) {
      const hasSince = q.includes("created_at > ?");
      const limit = Number(this.args[this.args.length - 1]);
      const since = hasSince ? String(this.args[this.args.length - 2]) : "";
      const instArgs = hasSince
        ? this.args.slice(0, -2)
        : this.args.slice(0, -1);
      const allowed = new Set(instArgs.map(Number));
      const results = Array.from(this.db.notifications.values())
        .filter(
          (r) =>
            allowed.has(Number(r.installation_id)) &&
            (!since || String(r.created_at) > since),
        )
        .sort((a, b) =>
          String(b.created_at).localeCompare(String(a.created_at)),
        )
        .slice(0, limit);
      return { results: results as T[] };
    }

    if (
      q.includes("FROM chat_messages") &&
      (q.includes("GROUP BY author_id") ||
        q.includes("PARTITION BY author_id"))
    ) {
      const workspaceId = String(this.args[0]);
      const installationId = Number(this.args[1]);
      const byAuthor = new Map<number, Record<string, unknown>>();
      for (const m of this.db.chatMessages) {
        if (
          m.workspace_id !== workspaceId ||
          Number(m.installation_id) !== installationId
        ) {
          continue;
        }
        const authorId = Number(m.author_id);
        const existing = byAuthor.get(authorId);
        if (
          !existing ||
          String(m.created_at) > String(existing.last_message_at)
        ) {
          byAuthor.set(authorId, {
            author_id: authorId,
            author_login: m.author_login,
            author_avatar_url: m.author_avatar_url,
            last_message_at: m.created_at,
          });
        }
      }
      const results = Array.from(byAuthor.values()).sort((a, b) =>
        String(b.last_message_at).localeCompare(String(a.last_message_at)),
      );
      return { results: results as T[] };
    }

    if (q.includes("FROM chat_messages") && !q.includes("GROUP BY")) {
      const workspaceId = String(this.args[0]);
      const installationId = Number(this.args[1]);
      const limit = Number(this.args[this.args.length - 1]);
      let rows = this.db.chatMessages.filter(
        (m) =>
          m.workspace_id === workspaceId &&
          Number(m.installation_id) === installationId,
      );
      if (q.includes("created_at > ? OR (created_at = ? AND id > ?)")) {
        const createdAt = String(this.args[2]);
        const id = String(this.args[4]);
        rows = rows.filter(
          (m) =>
            String(m.created_at) > createdAt ||
            (String(m.created_at) === createdAt && String(m.id) > id),
        );
        rows.sort((a, b) => {
          const cmp = String(a.created_at).localeCompare(String(b.created_at));
          return cmp !== 0 ? cmp : String(a.id).localeCompare(String(b.id));
        });
        return { results: rows.slice(0, limit) as T[] };
      }
      if (q.includes("created_at < ? OR (created_at = ? AND id < ?)")) {
        const createdAt = String(this.args[2]);
        const id = String(this.args[4]);
        rows = rows.filter(
          (m) =>
            String(m.created_at) < createdAt ||
            (String(m.created_at) === createdAt && String(m.id) < id),
        );
      } else if (q.includes("AND created_at < ?")) {
        const createdAt = String(this.args[2]);
        rows = rows.filter((m) => String(m.created_at) < createdAt);
      }
      rows.sort((a, b) => {
        const cmp = String(b.created_at).localeCompare(String(a.created_at));
        return cmp !== 0 ? cmp : String(b.id).localeCompare(String(a.id));
      });
      return { results: rows.slice(0, limit) as T[] };
    }

    if (q.includes("COUNT(*) AS unread_count")) {
      const userId = Number(this.args[0]);
      const allowed = new Set(this.args.slice(1, -1).map(Number));
      const counts = new Map<string, number>();
      for (const m of this.db.chatMessages) {
        if (
          !allowed.has(Number(m.installation_id)) ||
          Number(m.author_id) === userId ||
          m.deleted_at
        ) {
          continue;
        }
        const cursor = this.db.readCursors.get(`${m.workspace_id}::${userId}`);
        const isUnread =
          !cursor ||
          String(m.created_at) > String(cursor.last_read_at) ||
          (String(m.created_at) === String(cursor.last_read_at) &&
            String(m.id) > String(cursor.last_read_message_id));
        if (isUnread) {
          const ws = String(m.workspace_id);
          counts.set(ws, (counts.get(ws) ?? 0) + 1);
        }
      }
      const results = Array.from(counts.entries()).map(
        ([workspace_id, unread_count]) => ({ workspace_id, unread_count }),
      );
      return { results: results as T[] };
    }

    throw new Error(`Unhandled all SQL: ${q}`);
  }
}

function createTestEnv() {
  const db = new InMemoryD1();
  const broadcasts: Array<{ installation: string; frame: RealtimeServerFrame }> =
    [];
  const hubSockets: Array<{
    attachment: unknown;
    deserializeAttachment(): unknown;
    send(): void;
    close(): void;
  }> = [];
  const fakeDoState = {
    getWebSockets: () => hubSockets,
    acceptWebSocket: () => undefined,
  } as unknown as DurableObjectState;
  const hubs = new Map<string, WorkspaceRealtimeHub>();
  const env: Env = {
    DB: db as unknown as D1Database,
    REALTIME_HUB: {
      idFromName(name: string) {
        return name as unknown as DurableObjectId;
      },
      get(id: DurableObjectId) {
        const key = String(id);
        let hub = hubs.get(key);
        if (!hub) {
          hub = new WorkspaceRealtimeHub(fakeDoState, {} as Env);
          hubs.set(key, hub);
        }
        return {
          async fetch(input: RequestInfo | URL, init?: RequestInit) {
            const req =
              input instanceof Request ? input : new Request(input, init);
            const url = new URL(req.url);
            if (url.pathname === "/broadcast") {
              const frame = (await req.clone().json()) as RealtimeServerFrame;
              broadcasts.push({ installation: key, frame });
            }
            return hub!.fetch(req);
          },
        } as unknown as DurableObjectStub;
      },
    } as unknown as DurableObjectNamespace,
    GITHUB_WEBHOOK_SECRET: "whsec_test",
    SESSION_JWT_SECRET: "jwt_secret_test",
  };
  return { db, env, broadcasts, hubSockets };
}

describe("Cloudflare Realtime Hub router", () => {
  it("exchanges GitHub token for scoped session JWT", async () => {
    const { env } = createTestEnv();
    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/user")) {
        return Response.json({
          id: 7,
          login: "hyeeun",
          avatar_url: "https://avatars.example/7",
        });
      }
      if (url.includes("/user/installations")) {
        return Response.json({
          total_count: 2,
          installations: [{ id: 1001 }, { id: 1002 }],
        });
      }
      return new Response("not found", { status: 404 });
    };

    const res = await handleRequest(
      new Request("https://hub.example/api/auth/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ githubAccessToken: "ghu_valid" }),
      }),
      env,
      fakeFetch,
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      sessionToken: string;
      user: { id: number; login: string };
      installationIds: number[];
    };
    expect(json.user).toEqual({
      id: 7,
      login: "hyeeun",
      avatarUrl: "https://avatars.example/7",
    });
    expect(json.installationIds).toEqual([1001, 1002]);
    expect(json.sessionToken.split(".")).toHaveLength(3);
  });

  it("verifies webhook signatures, enforces idempotency, and broadcasts PR notifications", async () => {
    const { env, broadcasts } = createTestEnv();
    const payload = JSON.stringify({
      action: "opened",
      installation: { id: 1001 },
      repository: { id: 99, full_name: "Mockly-Company/alpha-docs" },
      pull_request: {
        number: 18,
        title: "docs: 실시간 허브 기획서 추가",
        html_url: "https://github.com/Mockly-Company/alpha-docs/pull/18",
        draft: false,
        user: { login: "donggeun", avatar_url: "https://avatars.example/1" },
      },
    });
    const sig = await signWebhook(env.GITHUB_WEBHOOK_SECRET, payload);

    // Bad signature rejected
    const badRes = await handleRequest(
      new Request("https://hub.example/webhooks/github", {
        method: "POST",
        headers: {
          "X-GitHub-Event": "pull_request",
          "X-GitHub-Delivery": "deliv-1",
          "X-Hub-Signature-256": "sha256=" + "f".repeat(64),
        },
        body: payload,
      }),
      env,
    );
    expect(badRes.status).toBe(401);

    // First delivery stored and broadcast
    const okRes = await handleRequest(
      new Request("https://hub.example/webhooks/github", {
        method: "POST",
        headers: {
          "X-GitHub-Event": "pull_request",
          "X-GitHub-Delivery": "deliv-1",
          "X-Hub-Signature-256": sig,
        },
        body: payload,
      }),
      env,
    );
    expect(okRes.status).toBe(201);
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0].installation).toBe("installation:1001");
    expect(broadcasts[0].frame.type).toBe("pr_notification");

    // Duplicate delivery ignored cleanly
    const dupRes = await handleRequest(
      new Request("https://hub.example/webhooks/github", {
        method: "POST",
        headers: {
          "X-GitHub-Event": "pull_request",
          "X-GitHub-Delivery": "deliv-1",
          "X-Hub-Signature-256": sig,
        },
        body: payload,
      }),
      env,
    );
    expect(dupRes.status).toBe(200);
    expect(broadcasts).toHaveLength(1);
  });

  it("isolates installations for shared workspaces and supports team chat + unread cursors", async () => {
    const { env, broadcasts } = createTestEnv();
    const userAToken = await signSessionJwt(
      {
        sub: 1,
        login: "alice",
        avatarUrl: "",
        installationIds: [1001],
      },
      env.SESSION_JWT_SECRET,
    );
    const userBToken = await signSessionJwt(
      {
        sub: 2,
        login: "bob",
        avatarUrl: "",
        installationIds: [1001],
      },
      env.SESSION_JWT_SECRET,
    );
    const outsiderToken = await signSessionJwt(
      {
        sub: 3,
        login: "mallory",
        avatarUrl: "",
        installationIds: [9999],
      },
      env.SESSION_JWT_SECRET,
    );

    // Alice publishes a workspace combo with custom alias under installation 1001
    const putRes = await handleRequest(
      new Request("https://hub.example/api/workspaces/ws-alpha", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${userAToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          installationId: 1001,
          baseRepositoryId: "repo-1",
          baseRepositoryFullName: "Mockly-Company/alpha-docs",
          name: "OkHub 정식 기획 조합",
          docsRepositoryId: "repo-1",
          docsRepositoryFullName: "Mockly-Company/alpha-docs",
          projectId: "PVT_123",
          projectOwner: "Mockly-Company",
          projectNumber: 3,
          projectTitle: "Alpha Board",
          projectScope: "organization",
        }),
      }),
      env,
    );
    expect(putRes.status).toBe(200);

    // Bob sees the full Project+Repo preset with custom alias, Mallory does not
    const bobList = await handleRequest(
      new Request("https://hub.example/api/workspaces", {
        headers: { Authorization: `Bearer ${userBToken}` },
      }),
      env,
    );
    const bobWorkspaces = (
      (await bobList.json()) as {
        workspaces: Array<{
          name: string;
          docsRepositoryId: string | null;
          docsRepositoryFullName: string | null;
          projectId: string | null;
          projectOwner: string | null;
          projectNumber: number | null;
          projectTitle: string | null;
          projectScope: string | null;
        }>;
      }
    ).workspaces;
    expect(bobWorkspaces).toHaveLength(1);
    expect(bobWorkspaces[0]).toMatchObject({
      name: "OkHub 정식 기획 조합",
      docsRepositoryId: "repo-1",
      docsRepositoryFullName: "Mockly-Company/alpha-docs",
      projectId: "PVT_123",
      projectOwner: "Mockly-Company",
      projectNumber: 3,
      projectTitle: "Alpha Board",
      projectScope: "organization",
    });

    const malloryList = await handleRequest(
      new Request("https://hub.example/api/workspaces", {
        headers: { Authorization: `Bearer ${outsiderToken}` },
      }),
      env,
    );
    expect(((await malloryList.json()) as { workspaces: unknown[] }).workspaces).toHaveLength(0);

    // Mallory cannot post chat to installation 1001
    const forbiddenChat = await handleRequest(
      new Request("https://hub.example/api/workspaces/ws-alpha/chat", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${outsiderToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ installationId: 1001, body: "hello" }),
      }),
      env,
    );
    expect(forbiddenChat.status).toBe(403);

    // Alice sends a message -> Bob gets unread=1 and DO broadcast fires
    const postChat = await handleRequest(
      new Request("https://hub.example/api/workspaces/ws-alpha/chat", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userAToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          installationId: 1001,
          body: "PR #18 올렸습니다 확인 부탁드려요!",
        }),
      }),
      env,
    );
    expect(postChat.status).toBe(201);
    const created = (await postChat.json()) as {
      message: { id: string; createdAt: string; body: string };
    };
    expect(broadcasts.some((b) => b.frame.type === "chat_message")).toBe(true);

    const bobUnread1 = await handleRequest(
      new Request("https://hub.example/api/chat/unread", {
        headers: { Authorization: `Bearer ${userBToken}` },
      }),
      env,
    );
    expect((await bobUnread1.json()) as { unreadCounts: Record<string, number> }).toEqual({
      unreadCounts: { "ws-alpha": 1 },
    });

    // Bob marks as read -> unread clears
    const markRead = await handleRequest(
      new Request("https://hub.example/api/workspaces/ws-alpha/chat/read", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${userBToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          installationId: 1001,
          lastReadMessageId: created.message.id,
          lastReadAt: created.message.createdAt,
        }),
      }),
      env,
    );
    expect(markRead.status).toBe(200);

    const bobUnread2 = await handleRequest(
      new Request("https://hub.example/api/chat/unread", {
        headers: { Authorization: `Bearer ${userBToken}` },
      }),
      env,
    );
    expect((await bobUnread2.json()) as { unreadCounts: Record<string, number> }).toEqual({
      unreadCounts: {},
    });

    // Mallory cannot delete installation 1001 preset; Alice can delete it
    const forbiddenDel = await handleRequest(
      new Request("https://hub.example/api/workspaces/ws-alpha", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${outsiderToken}` },
      }),
      env,
    );
    expect(forbiddenDel.status).toBe(403);

    const aliceDel = await handleRequest(
      new Request("https://hub.example/api/workspaces/ws-alpha", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${userAToken}` },
      }),
      env,
    );
    expect(aliceDel.status).toBe(200);

    const bobListAfterDel = await handleRequest(
      new Request("https://hub.example/api/workspaces", {
        headers: { Authorization: `Bearer ${userBToken}` },
      }),
      env,
    );
    expect(((await bobListAfterDel.json()) as { workspaces: unknown[] }).workspaces).toHaveLength(0);
  });

  it("validates workspaceId format, metadata max length, and prevents cross-installation chat", async () => {
    const { env } = createTestEnv();
    const userAToken = await signSessionJwt(
      { sub: 1, login: "alice", avatarUrl: "", installationIds: [1001] },
      env.SESSION_JWT_SECRET,
    );
    const otherInstToken = await signSessionJwt(
      { sub: 2, login: "charlie", avatarUrl: "", installationIds: [2002] },
      env.SESSION_JWT_SECRET,
    );

    const invalidIdRes = await handleRequest(
      new Request("https://hub.example/api/workspaces/bad..id", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${userAToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          installationId: 1001,
          baseRepositoryId: "repo-1",
          baseRepositoryFullName: "Mockly-Company/alpha",
          name: "Valid Name",
        }),
      }),
      env,
    );
    expect(invalidIdRes.status).toBe(400);

    const longNameRes = await handleRequest(
      new Request("https://hub.example/api/workspaces/ws-valid-1", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${userAToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          installationId: 1001,
          baseRepositoryId: "repo-1",
          baseRepositoryFullName: "Mockly-Company/alpha",
          name: "x".repeat(201),
        }),
      }),
      env,
    );
    expect(longNameRes.status).toBe(400);

    const validPut = await handleRequest(
      new Request("https://hub.example/api/workspaces/ws-valid-1", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${userAToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          installationId: 1001,
          baseRepositoryId: "repo-1",
          baseRepositoryFullName: "Mockly-Company/alpha",
          name: "Valid Workspace",
        }),
      }),
      env,
    );
    expect(validPut.status).toBe(200);

    const crossInstChat = await handleRequest(
      new Request(
        "https://hub.example/api/workspaces/ws-valid-1/chat",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${otherInstToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ installationId: 2002, body: "hijack" }),
        },
      ),
      env,
    );
    expect(crossInstChat.status).toBe(403);
  });

  it("supports @mentions, after delta sync from DO ring buffer, edit/delete permissions, participants, and presence", async () => {
    const { env, broadcasts, hubSockets } = createTestEnv();
    hubSockets.push({
      attachment: { userId: 2, login: "bob", avatarUrl: "https://a/bob", installationId: 1001 },
      deserializeAttachment() {
        return this.attachment;
      },
      send() {},
      close() {},
    });

    const aliceToken = await signSessionJwt(
      { sub: 1, login: "alice", avatarUrl: "", installationIds: [1001] },
      env.SESSION_JWT_SECRET,
    );
    const bobToken = await signSessionJwt(
      { sub: 2, login: "bob", avatarUrl: "", installationIds: [1001] },
      env.SESSION_JWT_SECRET,
    );

    const m1Res = await handleRequest(
      new Request("https://hub.example/api/workspaces/ws-chat-v2/chat", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${aliceToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          installationId: 1001,
          body: "안녕하세요 @bob 확인 부탁드려요",
        }),
      }),
      env,
    );
    expect(m1Res.status).toBe(201);
    const m1 = (
      (await m1Res.json()) as {
        message: { id: string; createdAt: string; mentions: string[] };
      }
    ).message;
    expect(m1.mentions).toEqual(["bob"]);

    // Warm DO ring buffer with initial GET (limit default 100)
    const initialGet = await handleRequest(
      new Request(
        "https://hub.example/api/workspaces/ws-chat-v2/chat?installationId=1001",
        { headers: { Authorization: `Bearer ${bobToken}` } },
      ),
      env,
    );
    expect(initialGet.status).toBe(200);
    const initialPayload = (await initialGet.json()) as {
      messages: Array<{ id: string }>;
    };
    expect(initialPayload.messages.map((m) => m.id)).toEqual([m1.id]);

    // Second message arrives -> delta ?after= serves only new message from DO ring buffer
    const m2Res = await handleRequest(
      new Request("https://hub.example/api/workspaces/ws-chat-v2/chat", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bobToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          installationId: 1001,
          body: "@alice 네 바로 볼게요!",
        }),
      }),
      env,
    );
    const m2 = ((await m2Res.json()) as { message: { id: string } }).message;

    const deltaGet = await handleRequest(
      new Request(
        `https://hub.example/api/workspaces/ws-chat-v2/chat?installationId=1001&after=${encodeURIComponent(`${m1.createdAt}|${m1.id}`)}`,
        { headers: { Authorization: `Bearer ${aliceToken}` } },
      ),
      env,
    );
    expect(deltaGet.status).toBe(200);
    const deltaPayload = (await deltaGet.json()) as {
      messages: Array<{ id: string; mentions: string[] }>;
    };
    expect(deltaPayload.messages.map((m) => m.id)).toEqual([m2.id]);
    expect(deltaPayload.messages[0]?.mentions).toEqual(["alice"]);

    // Reject conflicting before+after cursors with 400
    const conflictRes = await handleRequest(
      new Request(
        `https://hub.example/api/workspaces/ws-chat-v2/chat?installationId=1001&before=${encodeURIComponent(m2.id)}&after=${encodeURIComponent(`${m1.createdAt}|${m1.id}`)}`,
        { headers: { Authorization: `Bearer ${bobToken}` } },
      ),
      env,
    );
    expect(conflictRes.status).toBe(400);

    // Bob cannot edit Alice's message; Alice can
    const forbiddenEdit = await handleRequest(
      new Request(
        `https://hub.example/api/workspaces/ws-chat-v2/chat/${m1.id}`,
        {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${bobToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ body: "hack" }),
        },
      ),
      env,
    );
    expect(forbiddenEdit.status).toBe(403);

    const aliceEdit = await handleRequest(
      new Request(
        `https://hub.example/api/workspaces/ws-chat-v2/chat/${m1.id}`,
        {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${aliceToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ body: "수정된 메시지 @bob" }),
        },
      ),
      env,
    );
    expect(aliceEdit.status).toBe(200);
    expect(
      broadcasts.some((b) => b.frame.type === "chat_message_updated"),
    ).toBe(true);

    // Alice deletes her message
    const aliceDelete = await handleRequest(
      new Request(
        `https://hub.example/api/workspaces/ws-chat-v2/chat/${m1.id}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${aliceToken}` },
        },
      ),
      env,
    );
    expect(aliceDelete.status).toBe(200);
    expect(
      broadcasts.some((b) => b.frame.type === "chat_message_deleted"),
    ).toBe(true);

    // Participants & presence endpoints
    const participantsRes = await handleRequest(
      new Request(
        "https://hub.example/api/workspaces/ws-chat-v2/chat/participants?installationId=1001",
        { headers: { Authorization: `Bearer ${aliceToken}` } },
      ),
      env,
    );
    expect(participantsRes.status).toBe(200);
    const participants = (
      (await participantsRes.json()) as {
        participants: Array<{ login: string }>;
      }
    ).participants;
    expect(participants.map((p) => p.login).sort()).toEqual(["alice", "bob"]);

    const presenceRes = await handleRequest(
      new Request("https://hub.example/api/realtime/presence", {
        headers: { Authorization: `Bearer ${aliceToken}` },
      }),
      env,
    );
    expect(presenceRes.status).toBe(200);
    const presence = (
      (await presenceRes.json()) as {
        onlineUsers: Array<{ login: string }>;
      }
    ).onlineUsers;
    expect(presence.map((u) => u.login)).toEqual(["bob"]);
  });

  function chatMediaFixture() {
    const r2Objects = new Map<
      string,
      { data: Uint8Array; contentType: string; customMetadata?: Record<string, string> }
    >();
    const fakeR2 = {
      async put(
        key: string,
        value: ArrayBuffer | ArrayBufferView | ReadableStream,
        opts?: {
          httpMetadata?: { contentType?: string };
          customMetadata?: Record<string, string>;
        },
      ) {
        const bytes =
          value instanceof Uint8Array
            ? new Uint8Array(value)
            : value instanceof ArrayBuffer
              ? new Uint8Array(value)
              : new Uint8Array();
        r2Objects.set(key, {
          data: bytes,
          contentType: opts?.httpMetadata?.contentType ?? "image/webp",
          customMetadata: opts?.customMetadata,
        });
        return null;
      },
      async head(key: string) {
        const found = r2Objects.get(key);
        if (!found) return null;
        return {
          size: found.data.byteLength,
          httpMetadata: { contentType: found.contentType },
          customMetadata: found.customMetadata,
        };
      },
      async get(key: string) {
        const found = r2Objects.get(key);
        if (!found) return null;
        return {
          ...(await this.head(key)),
          body: found.data,
        };
      },
      async delete(keys: string | string[]) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) {
          r2Objects.delete(k);
        }
      },
    };

    const db = new InMemoryD1();
    const env: Env = {
      DB: db as unknown as D1Database,
      REALTIME_HUB: {
        idFromName: (name: string) => name as unknown as DurableObjectId,
        get: () => ({
          async fetch() {
            return new Response("Not found", { status: 404 });
          },
        }),
      } as unknown as DurableObjectNamespace,
      CHAT_MEDIA: fakeR2 as unknown as R2Bucket,
      GITHUB_WEBHOOK_SECRET: "secret",
      SESSION_JWT_SECRET: "jwt-secret",
    };
    return { env, r2Objects };
  }

  it("validates WebP magic bytes, stores attachments in R2, serves with strict headers, and cleans up on delete", async () => {
    const { env, r2Objects } = chatMediaFixture();
    const aliceToken = await signSessionJwt(
      {
        sub: 10,
        login: "alice",
        avatarUrl: "",
        installationIds: [1001],
      },
      "jwt-secret",
    );

    // Reject disguised/invalid WebP bytes (e.g. HTML or SVG payload)
    const oversizedRes = await handleRequest(
      new Request(
        "https://hub.example/api/workspaces/ws-media/chat/attachments?installationId=1001&width=100&height=100",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${aliceToken}`,
            "Content-Type": "image/webp",
            "Content-Length": String(6 * 1024 * 1024),
          },
          body: new Uint8Array([0x52, 0x49]),
        },
      ),
      env,
    );
    expect(oversizedRes.status).toBe(413);

    const badRes = await handleRequest(
      new Request(
        "https://hub.example/api/workspaces/ws-media/chat/attachments?installationId=1001&width=100&height=100",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${aliceToken}`,
            "Content-Type": "image/webp",
          },
          body: new TextEncoder().encode("<svg><script>alert(1)</script></svg>"),
        },
      ),
      env,
    );
    expect(badRes.status).toBe(400);

    // Valid WebP magic bytes: RIFF....WEBP
    const webpBytes = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
      0x56, 0x50, 0x38, 0x20,
    ]);
    const uploadRes = await handleRequest(
      new Request(
        "https://hub.example/api/workspaces/ws-media/chat/attachments?installationId=1001&width=320&height=240",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${aliceToken}`,
            "Content-Type": "image/webp",
          },
          body: webpBytes,
        },
      ),
      env,
    );
    expect(uploadRes.status).toBe(201);
    const { attachment } = (await uploadRes.json()) as {
      attachment: {
        id: string;
        mimeType: string;
        width: number;
        height: number;
        sizeBytes: number;
      };
    };
    expect(attachment.mimeType).toBe("image/webp");
    expect(attachment.width).toBe(320);
    expect(attachment.height).toBe(240);
    expect(attachment.sizeBytes).toBe(webpBytes.byteLength);
    expect(r2Objects.size).toBe(1);

    // Download enforces auth & nosniff / sandbox CSP headers
    const getRes = await handleRequest(
      new Request(
        `https://hub.example/api/workspaces/ws-media/chat/attachments/${attachment.id}?installationId=1001`,
        { headers: { Authorization: `Bearer ${aliceToken}` } },
      ),
      env,
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Content-Type")).toBe("image/webp");
    expect(getRes.headers.get("Content-Disposition")).toBe("inline");
    expect(getRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(getRes.headers.get("Content-Security-Policy")).toContain("sandbox");

    // Image-only chat message (empty body) succeeds
    const postRes = await handleRequest(
      new Request("https://hub.example/api/workspaces/ws-media/chat", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${aliceToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          installationId: 1001,
          body: "",
          attachments: [attachment],
        }),
      }),
      env,
    );
    expect(postRes.status).toBe(201);
    const { message } = (await postRes.json()) as {
      message: { id: string; body: string; attachments: unknown[] };
    };
    expect(message.body).toBe("");
    expect(message.attachments).toHaveLength(1);

    // Deleting message cleans up R2 attachment
    const delRes = await handleRequest(
      new Request(
        `https://hub.example/api/workspaces/ws-media/chat/${message.id}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${aliceToken}` },
        },
      ),
      env,
    );
    expect(delRes.status).toBe(200);
    expect(r2Objects.size).toBe(0);
  });

  it("downloads a binary attachment and stores its R2 metadata, not the message's supplied metadata", async () => {
    const { env, r2Objects } = chatMediaFixture();
    const token = await signSessionJwt(
      { sub: 10, login: "alice", avatarUrl: "", installationIds: [1001, 1002] },
      "jwt-secret",
    );
    const bob = await signSessionJwt(
      { sub: 20, login: "bob", avatarUrl: "", installationIds: [1001] },
      "jwt-secret",
    );
    const auth = { Authorization: `Bearer ${token}` };
    const chat = "https://hub.example/api/workspaces/ws-file/chat";
    const bytes = new TextEncoder().encode("<script>danger</script>");
    const upload = await handleRequest(new Request(
      `${chat}/attachments?installationId=1001&fileName=${encodeURIComponent('설계 "자료".html')}`,
      { method: "POST", headers: { ...auth, "Content-Type": "application/octet-stream" }, body: bytes },
    ), env);
    expect(upload.status).toBe(201);
    const { attachment } = await upload.json<{ attachment: { id: string } }>();
    expect(attachment).toEqual({
      id: expect.any(String), mimeType: "application/octet-stream",
      fileName: '설계 "자료".html', sizeBytes: 23, width: 0, height: 0,
    });

    const download = await handleRequest(new Request(
      `${chat}/attachments/${attachment.id}?installationId=1001`,
      { headers: { Authorization: `Bearer ${bob}` } },
    ), env);
    expect(download.status).toBe(200);
    expect(download.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(download.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(download.headers.get("Content-Disposition")).toMatch(/^attachment; filename="[^"]+"; filename\*=UTF-8''/);
    expect(download.headers.get("Content-Disposition")).toContain(
      "filename*=UTF-8''%EC%84%A4%EA%B3%84%20%22%EC%9E%90%EB%A3%8C%22.html",
    );
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes);

    for (const url of [
      `${chat}/attachments/${attachment.id}?installationId=1002`,
      `${chat.replace("ws-file", "ws-other")}/attachments/${attachment.id}?installationId=1001`,
    ]) {
      const wrongScope = await handleRequest(new Request(url, { headers: auth }), env);
      expect(wrongScope.status).toBe(404);
    }

    const post = (workspace: string, installationId: number, session = token) => handleRequest(new Request(workspace, {
      method: "POST", headers: { Authorization: `Bearer ${session}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        installationId, body: "", attachments: [{ ...attachment, fileName: "fake.txt", sizeBytes: 2 }],
      }),
    }), env);
    expect((await post(chat, 1002)).status).toBe(400);
    expect((await post(chat.replace("ws-file", "ws-other"), 1001)).status).toBe(400);
    // A teammate may download but cannot bind someone else's upload to their own deletable message.
    expect((await post(chat, 1001, bob)).status).toBe(400);
    const posted = await post(chat, 1001);
    expect(posted.status).toBe(201);
    const { message } = await posted.json<{ message: { id: string; attachments: unknown[] } }>();
    expect(message.attachments).toEqual([attachment]);

    const removed = await handleRequest(new Request(
      `${chat}/${message.id}`, { method: "DELETE", headers: auth },
    ), env);
    expect(removed.status).toBe(200);
    expect(r2Objects.size).toBe(0);
  });

  it("rejects unsafe binary filenames and bodies over 10 MiB without storing them", async () => {
    const { env, r2Objects } = chatMediaFixture();
    const token = await signSessionJwt(
      { sub: 10, login: "alice", avatarUrl: "", installationIds: [1001] },
      "jwt-secret",
    );
    const upload = (fileName: string, body: Uint8Array) => handleRequest(new Request(
      `https://hub.example/api/workspaces/ws-file/chat/attachments?installationId=1001&fileName=${encodeURIComponent(fileName)}`,
      { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" }, body },
    ), env);
    for (const fileName of ["", ".", "..", "../file", "dir\\file", "a\r\n.txt", "a\u202Etxt", "가".repeat(61)]) {
      expect((await upload(fileName, new Uint8Array([1]))).status).toBe(400);
    }
    expect((await upload("file.txt", new Uint8Array())).status).toBe(400);
    expect((await upload("file.txt", new Uint8Array(10 * 1024 * 1024 + 1))).status).toBe(413);
    expect(r2Objects.size).toBe(0);
  });

  it("returns the original message on a lost-response retry and rejects reusing its upload in a different message", async () => {
    const { env } = chatMediaFixture();
    const token = await signSessionJwt(
      { sub: 10, login: "alice", avatarUrl: "", installationIds: [1001] },
      "jwt-secret",
    );
    const auth = { Authorization: `Bearer ${token}` };
    const chat = "https://hub.example/api/workspaces/ws-file-retry/chat";
    const upload = async (fileName: string) => {
      const response = await handleRequest(new Request(
        `${chat}/attachments?installationId=1001&fileName=${fileName}`,
        { method: "POST", headers: { ...auth, "Content-Type": "application/octet-stream" }, body: fileName },
      ), env);
      expect(response.status).toBe(201);
      return (await response.json<{ attachment: { id: string } }>()).attachment;
    };
    const send = (body: string, attachments: unknown[]) => handleRequest(new Request(chat, {
      method: "POST", headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ installationId: 1001, body, attachments }),
    }), env);
    const download = (id: string) => handleRequest(new Request(
      `${chat}/attachments/${id}?installationId=1001`, { headers: auth },
    ), env);

    const originalFile = await upload("first.txt");
    const responseLost = await send("original", [originalFile]);
    expect(responseLost.status).toBe(201);
    const retry = await send("original", [originalFile]);
    expect(retry.status).toBe(200);
    const persisted = await retry.json<{ message: { id: string } }>();
    expect(persisted).toEqual(await responseLost.json());

    const secondFile = await upload("second.txt");
    expect((await send("other", [secondFile, originalFile])).status).toBe(409);
    expect(await (await download(originalFile.id)).text()).toBe("first.txt");
    const sentSecond = await send("other", [secondFile]);
    expect(sentSecond.status).toBe(201);
    const second = await sentSecond.json<{ message: { id: string } }>();

    const listed = await handleRequest(new Request(`${chat}?installationId=1001`, { headers: auth }), env);
    const { messages } = await listed.json<{ messages: Array<{ id: string }> }>();
    expect(messages.map((message) => message.id).sort()).toEqual([persisted.message.id, second.message.id].sort());
    const removed = await handleRequest(new Request(`${chat}/${persisted.message.id}`, {
      method: "DELETE", headers: auth,
    }), env);
    expect(removed.status).toBe(200);
    expect((await download(originalFile.id)).status).toBe(404);
    expect(await (await download(secondFile.id)).text()).toBe("second.txt");
  });

  it("accepts ten attachments in one message and rejects eleven", async () => {
    const { env } = chatMediaFixture();
    const token = await signSessionJwt(
      { sub: 10, login: "alice", avatarUrl: "", installationIds: [1001] },
      "jwt-secret",
    );
    const auth = { Authorization: `Bearer ${token}` };
    const chat = "https://hub.example/api/workspaces/ws-attachment-limit/chat";
    const files = [];
    for (let index = 0; index < 11; index++) {
      const upload = await handleRequest(new Request(
        `${chat}/attachments?installationId=1001&fileName=file-${index}.txt`,
        { method: "POST", headers: { ...auth, "Content-Type": "application/octet-stream" }, body: "test" },
      ), env);
      expect(upload.status).toBe(201);
      files.push((await upload.json<{ attachment: { id: string } }>()).attachment);
    }
    const send = (attachments: unknown[]) => handleRequest(new Request(chat, {
      method: "POST", headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ installationId: 1001, body: "", attachments }),
    }), env);
    expect((await send(files)).status).toBe(400);
    const sent = await send(files.slice(0, 10));
    expect(sent.status).toBe(201);
    expect((await sent.json<{ message: { attachments: unknown[] } }>()).message.attachments).toHaveLength(10);
    const listed = await handleRequest(new Request(`${chat}?installationId=1001`, { headers: auth }), env);
    const { messages } = await listed.json<{ messages: Array<{ attachments: unknown[] }> }>();
    expect(messages).toHaveLength(1);
    expect(messages[0].attachments).toHaveLength(10);
  });

  it("sets reactions idempotently and includes the requesting member's own reaction", async () => {
    const { env } = chatMediaFixture();
    const alice = await signSessionJwt(
      { sub: 10, login: "alice", avatarUrl: "", installationIds: [1001, 1002] },
      "jwt-secret",
    );
    const bob = await signSessionJwt(
      { sub: 20, login: "bob", avatarUrl: "", installationIds: [1001] },
      "jwt-secret",
    );
    const chat = "https://hub.example/api/workspaces/ws-reactions/chat";
    const post = (url: string, token: string, body: object) => handleRequest(new Request(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }), env);
    const sent = await post(chat, alice, { installationId: 1001, body: "hello" });
    expect(sent.status).toBe(201);
    const { message } = await sent.json<{ message: { id: string } }>();
    const react = (token: string, active: boolean, extra: object = {}, url = chat) =>
      post(`${url}/reactions`, token, { installationId: 1001, messageId: message.id, emoji: "👍", active, ...extra });
    const get = (token: string, ids = message.id, installationId = 1001, url = chat) =>
      handleRequest(new Request(`${url}/reactions?installationId=${installationId}&messageIds=${ids}`, {
        headers: { Authorization: `Bearer ${token}` },
      }), env);
    const aliceReaction = await react(alice, true);
    expect(aliceReaction.status).toBe(200);
    const onlyAlice = { reactions: [{ emoji: "👍", count: 1, reactedByMe: true }] };
    expect(await aliceReaction.json()).toEqual(onlyAlice);
    expect(await (await react(alice, true)).json()).toEqual(onlyAlice);
    const bobView = await get(bob, `${message.id},absent-id`);
    expect(bobView.status).toBe(200);
    expect(await bobView.json()).toEqual({
      reactionsByMessage: { [message.id]: [{ emoji: "👍", count: 1, reactedByMe: false }] },
    });
    expect(await (await react(bob, true)).json()).toEqual({
      reactions: [{ emoji: "👍", count: 2, reactedByMe: true }],
    });
    const removed = { reactions: [{ emoji: "👍", count: 1, reactedByMe: false }] };
    expect(await (await react(alice, false)).json()).toEqual(removed);
    expect(await (await react(alice, false)).json()).toEqual(removed);
    expect((await react(alice, true, { emoji: "🐈" })).status).toBe(200);
    expect((await react(alice, true, { emoji: "👋🏽" })).status).toBe(200);
    expect((await react(alice, true, { emoji: "🐈👍" })).status).toBe(400);
    expect((await react(alice, true, { emoji: "고양이" })).status).toBe(400);
    expect((await react(alice, true, { active: "true" })).status).toBe(400);
    expect((await react(bob, true, { installationId: 1002 })).status).toBe(403);
    expect((await react(alice, true, { installationId: 1002 })).status).toBe(404);
    expect((await react(alice, true, {}, chat.replace("ws-reactions", "ws-other"))).status).toBe(404);
    expect(await (await get(alice, message.id, 1002)).json()).toEqual({ reactionsByMessage: {} });
    expect(await (await get(alice, message.id, 1001, chat.replace("ws-reactions", "ws-other"))).json()).toEqual({ reactionsByMessage: {} });
    expect((await get(alice, Array.from({ length: 81 }, (_, index) => `message-${index}`).join(","))).status).toBe(400);

    const deleted = await handleRequest(new Request(`${chat}/${message.id}`, {
      method: "DELETE", headers: { Authorization: `Bearer ${alice}` },
    }), env);
    expect(deleted.status).toBe(200);
    expect((await react(bob, true)).status).toBe(404);
    expect(await (await get(bob)).json()).toEqual({ reactionsByMessage: {} });
  });

  it("proxies GitHub Device Flow code, token poll, and refresh for browser PWA clients", async () => {
    const db = new InMemoryD1();
    const env: Env = {
      DB: db as unknown as D1Database,
      REALTIME_HUB: {
        idFromName: (name: string) => name as unknown as DurableObjectId,
        get: () =>
          ({
            fetch: async () => Response.json({ ok: true }),
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace,
      GITHUB_WEBHOOK_SECRET: "whsec",
      SESSION_JWT_SECRET: "jwtsec",
      GITHUB_CLIENT_ID: "Iv23testclient",
    };

    const requests: Array<{ url: string; body: string }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = typeof init?.body === "string" ? init.body : "";
      requests.push({ url, body });

      if (url.endsWith("/login/device/code")) {
        return Response.json({
          device_code: "dev_code_123",
          user_code: "ABCD-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        });
      }
      if (url.endsWith("/login/oauth/access_token")) {
        if (body.includes("grant_type=refresh_token")) {
          return Response.json({
            access_token: "ghu_refreshed",
            refresh_token: "ghr_next",
            expires_in: 28800,
          });
        }
        if (body.includes("device_code=pending_code")) {
          return Response.json({ error: "authorization_pending" });
        }
        return Response.json({
          access_token: "ghu_authorized",
          refresh_token: "ghr_initial",
          expires_in: 28800,
          refresh_token_expires_in: 15897600,
        });
      }
      return new Response("Not found", { status: 404 });
    };

    const codeRes = await handleRequest(
      new Request("https://hub.example/api/auth/github/device-code", {
        method: "POST",
      }),
      env,
      fakeFetch,
    );
    expect(codeRes.status).toBe(200);
    const codeJson = (await codeRes.json()) as {
      deviceCode: string;
      userCode: string;
      verificationUri: string;
    };
    expect(codeJson.deviceCode).toBe("dev_code_123");
    expect(codeJson.userCode).toBe("ABCD-1234");
    expect(requests[0]?.body).toContain("client_id=Iv23testclient");

    const pendingRes = await handleRequest(
      new Request("https://hub.example/api/auth/github/device-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceCode: "pending_code" }),
      }),
      env,
      fakeFetch,
    );
    expect(pendingRes.status).toBe(200);
    expect(await pendingRes.json()).toEqual({ status: "pending" });

    const authRes = await handleRequest(
      new Request("https://hub.example/api/auth/github/device-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceCode: "dev_code_123" }),
      }),
      env,
      fakeFetch,
    );
    expect(authRes.status).toBe(200);
    expect(await authRes.json()).toEqual({
      status: "authorized",
      accessToken: "ghu_authorized",
      refreshToken: "ghr_initial",
      expiresIn: 28800,
      refreshTokenExpiresIn: 15897600,
    });

    const refreshRes = await handleRequest(
      new Request("https://hub.example/api/auth/github/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: "ghr_initial" }),
      }),
      env,
      fakeFetch,
    );
    expect(refreshRes.status).toBe(200);
    expect(await refreshRes.json()).toEqual({
      accessToken: "ghu_refreshed",
      refreshToken: "ghr_next",
      expiresIn: 28800,
      refreshTokenExpiresIn: null,
    });
  });

  it("issues short-lived WS tickets accepted only on /api/realtime/ws, handles CORS, and falls back to ASSETS", async () => {
    const db = new InMemoryD1();
    const wsConnectCalls: string[] = [];
    const env: Env = {
      DB: db as unknown as D1Database,
      REALTIME_HUB: {
        idFromName: (name: string) => name as unknown as DurableObjectId,
        get: () =>
          ({
            fetch: async (req: Request | string) => {
              const url = typeof req === "string" ? req : req.url;
              wsConnectCalls.push(url);
              return new Response("connected-ok", { status: 200 });
            },
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace,
      ASSETS: {
        fetch: async (req: Request) =>
          new Response(`SPA:${new URL(req.url).pathname}`, {
            status: 200,
            headers: { "Content-Type": "text/html" },
          }),
      } as unknown as Fetcher,
      GITHUB_WEBHOOK_SECRET: "whsec",
      SESSION_JWT_SECRET: "jwtsec",
      ALLOWED_ORIGINS: "https://pwa.example",
    };

    const sessionToken = await signSessionJwt(
      {
        sub: 1,
        login: "alice",
        avatarUrl: "https://avatars/alice",
        installationIds: [1001],
        purpose: "session",
      },
      env.SESSION_JWT_SECRET,
      900,
    );

    const ticketRes = await handleRequest(
      new Request("https://hub.example/api/realtime/ws-ticket", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          Origin: "https://pwa.example",
        },
      }),
      env,
    );
    expect(ticketRes.status).toBe(200);
    expect(ticketRes.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://pwa.example",
    );
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    expect(ticket).toBeTruthy();

    // WS ticket must be rejected by normal REST endpoints
    const rejectedRest = await handleRequest(
      new Request("https://hub.example/api/workspaces", {
        headers: { Authorization: `Bearer ${ticket}` },
      }),
      env,
    );
    expect(rejectedRest.status).toBe(401);

    // WS ticket succeeds on /api/realtime/ws?ticket=...
    const wsRes = await handleRequest(
      new Request(
        `https://hub.example/api/realtime/ws?installationId=1001&ticket=${encodeURIComponent(ticket)}`,
      ),
      env,
    );
    expect(wsRes.status).toBe(200);
    expect(wsConnectCalls[0]).toContain("login=alice");

    // Non-API path falls back to Workers Static Assets
    const assetRes = await handleRequest(
      new Request("https://hub.example/manifest.webmanifest"),
      env,
    );
    expect(assetRes.status).toBe(200);
    expect(await assetRes.text()).toBe("SPA:/manifest.webmanifest");
  });
});

