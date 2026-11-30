import { describe, expect, it } from "vitest";
import { signSessionJwt } from "../crypto";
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
  readCursors = new Map<string, Record<string, unknown>>();

  prepare(sql: string) {
    return new InMemoryStatement(this, sql);
  }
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

    throw new Error(`Unhandled run SQL: ${q}`);
  }

  async first<T>() {
    const q = this.sql.replace(/\s+/g, " ").trim();
    if (q.startsWith("SELECT installation_id FROM workspace_registry")) {
      const row = this.db.workspaces.get(String(this.args[0]));
      return (row ? { installation_id: row.installation_id } : null) as T | null;
    }
    throw new Error(`Unhandled first SQL: ${q}`);
  }

  async all<T>() {
    const q = this.sql.replace(/\s+/g, " ").trim();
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

    if (q.includes("FROM chat_messages") && !q.includes("GROUP BY")) {
      const workspaceId = String(this.args[0]);
      const installationId = Number(this.args[1]);
      const limit = Number(this.args[this.args.length - 1]);
      let rows = this.db.chatMessages.filter(
        (m) =>
          m.workspace_id === workspaceId &&
          Number(m.installation_id) === installationId,
      );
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
          Number(m.author_id) === userId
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
  const env: Env = {
    DB: db as unknown as D1Database,
    REALTIME_HUB: {
      idFromName(name: string) {
        return name as unknown as DurableObjectId;
      },
      get(id: DurableObjectId) {
        return {
          async fetch(input: RequestInfo | URL, init?: RequestInit) {
            const req =
              input instanceof Request ? input : new Request(input, init);
            const url = new URL(req.url);
            if (url.pathname === "/broadcast") {
              const frame = (await req.json()) as RealtimeServerFrame;
              broadcasts.push({ installation: String(id), frame });
              return Response.json({ ok: true });
            }
            return Response.json({ ok: true, forwarded: url.pathname });
          },
        } as unknown as DurableObjectStub;
      },
    } as unknown as DurableObjectNamespace,
    GITHUB_WEBHOOK_SECRET: "whsec_test",
    SESSION_JWT_SECRET: "jwt_secret_test",
  };
  return { db, env, broadcasts };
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
});
