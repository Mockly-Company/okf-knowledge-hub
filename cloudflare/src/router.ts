import { signSessionJwt, verifySessionJwt } from "./crypto";
import { GithubAuthError, verifyGithubUserAndInstallations } from "./github";
import type {
  ChatMessageRecord,
  Env,
  PrNotificationEvent,
  SessionClaims,
  SharedWorkspaceRecord,
} from "./types";
import { broadcastToInstallation, handleGithubWebhook } from "./webhook";

const MAX_CHAT_BODY_LEN = 2000;
const MAX_WORKSPACE_META_LEN = 200;

function isValidWorkspaceId(id: string): boolean {
  return (
    id.length >= 1 &&
    id.length <= 128 &&
    !id.includes("..") &&
    /^[A-Za-z0-9._:/-]+$/.test(id)
  );
}

async function ensureChatWorkspaceInstallation(
  env: Env,
  workspaceId: string,
  installationId: number,
): Promise<Response | null> {
  const existing = await env.DB.prepare(
    "SELECT installation_id FROM workspace_registry WHERE workspace_id = ?",
  )
    .bind(workspaceId)
    .first<{ installation_id: number }>();
  if (existing && Number(existing.installation_id) !== installationId) {
    return jsonError(403, "Workspace belongs to another installation");
  }
  return null;
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

function parseBearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization");
  if (!header || !header.startsWith("Bearer ")) {
    return null;
  }
  const token = header.slice("Bearer ".length).trim();
  return token || null;
}

async function requireSession(
  request: Request,
  env: Env,
): Promise<SessionClaims | Response> {
  const token = parseBearerToken(request);
  if (!token) {
    return jsonError(401, "Missing Bearer session token");
  }
  const claims = await verifySessionJwt(token, env.SESSION_JWT_SECRET);
  if (!claims) {
    return jsonError(401, "Invalid or expired session token");
  }
  return claims;
}

function hasInstallationAccess(
  claims: SessionClaims,
  installationId: number,
): boolean {
  return (
    Number.isInteger(installationId) &&
    installationId > 0 &&
    claims.installationIds.includes(installationId)
  );
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function clampLimit(raw: string | null, defaultVal: number, maxVal: number): number {
  const parsed = Number(raw ?? defaultVal);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return defaultVal;
  }
  return Math.min(Math.floor(parsed), maxVal);
}

export async function handleRequest(
  request: Request,
  env: Env,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === "GET" && path === "/health") {
    return Response.json({ ok: true, service: "okhub-realtime-hub" });
  }

  if (request.method === "POST" && path === "/webhooks/github") {
    return handleGithubWebhook(request, env);
  }

  if (request.method === "POST" && path === "/api/auth/exchange") {
    let body: { githubAccessToken?: unknown };
    try {
      body = (await request.json()) as { githubAccessToken?: unknown };
    } catch {
      return jsonError(400, "Invalid JSON request body");
    }
    const token =
      typeof body.githubAccessToken === "string"
        ? body.githubAccessToken.trim()
        : "";
    if (!token) {
      return jsonError(400, "githubAccessToken is required");
    }

    try {
      const verified = await verifyGithubUserAndInstallations(
        token,
        env.GITHUB_API_BASE_URL,
        fetchImpl,
      );
      const nowSeconds = Math.floor(Date.now() / 1000);
      const ttlSeconds = 900;
      const sessionToken = await signSessionJwt(
        {
          sub: verified.user.id,
          login: verified.user.login,
          avatarUrl: verified.user.avatarUrl,
          installationIds: verified.installationIds,
        },
        env.SESSION_JWT_SECRET,
        ttlSeconds,
        nowSeconds,
      );
      return Response.json({
        sessionToken,
        expiresAt: new Date((nowSeconds + ttlSeconds) * 1000).toISOString(),
        user: verified.user,
        installationIds: verified.installationIds,
      });
    } catch (error) {
      if (error instanceof GithubAuthError) {
        return jsonError(error.status, error.message);
      }
      return jsonError(502, "Failed to verify GitHub session");
    }
  }

  const sessionOrResponse = await requireSession(request, env);
  if (sessionOrResponse instanceof Response) {
    return sessionOrResponse;
  }
  const session = sessionOrResponse;

  if (request.method === "GET" && path === "/api/realtime/ws") {
    const installationId = Number(url.searchParams.get("installationId") ?? "0");
    if (!hasInstallationAccess(session, installationId)) {
      return jsonError(403, "Forbidden installation");
    }
    const stub = env.REALTIME_HUB.get(
      env.REALTIME_HUB.idFromName(`installation:${installationId}`),
    );
    const forwardUrl = new URL("https://realtime-hub.internal/connect");
    forwardUrl.searchParams.set("installationId", String(installationId));
    forwardUrl.searchParams.set("userId", String(session.sub));
    return stub.fetch(new Request(forwardUrl.toString(), request));
  }

  if (request.method === "GET" && path === "/api/workspaces") {
    if (session.installationIds.length === 0) {
      return Response.json({ workspaces: [] });
    }
    const sql = `SELECT workspace_id, installation_id, base_repository_id, base_repository_full_name,
      name, docs_repository_id, docs_repository_full_name,
      project_id, project_owner, project_number, project_title, project_scope,
      updated_by_login, updated_at
      FROM workspace_registry
      WHERE installation_id IN (${placeholders(session.installationIds.length)})
      ORDER BY updated_at DESC`;
    const result = await env.DB.prepare(sql)
      .bind(...session.installationIds)
      .all<Record<string, unknown>>();
    const workspaces: SharedWorkspaceRecord[] = (result.results ?? []).map(
      (row) => {
        const rawScope =
          typeof row.project_scope === "string" ? row.project_scope : null;
        const projectScope =
          rawScope === "organization" || rawScope === "user" ? rawScope : null;
        const rawProjectNum = row.project_number;
        const parsedProjectNum =
          rawProjectNum !== null &&
          rawProjectNum !== undefined &&
          Number.isInteger(Number(rawProjectNum)) &&
          Number(rawProjectNum) > 0
            ? Number(rawProjectNum)
            : null;
        return {
          workspaceId: String(row.workspace_id),
          installationId: Number(row.installation_id),
          baseRepositoryId: String(row.base_repository_id),
          baseRepositoryFullName: String(row.base_repository_full_name),
          name: String(row.name),
          docsRepositoryId:
            typeof row.docs_repository_id === "string"
              ? row.docs_repository_id
              : null,
          docsRepositoryFullName:
            typeof row.docs_repository_full_name === "string"
              ? row.docs_repository_full_name
              : null,
          projectId: typeof row.project_id === "string" ? row.project_id : null,
          projectOwner:
            typeof row.project_owner === "string" ? row.project_owner : null,
          projectNumber: parsedProjectNum,
          projectTitle:
            typeof row.project_title === "string" ? row.project_title : null,
          projectScope,
          updatedByLogin: String(row.updated_by_login),
          updatedAt: String(row.updated_at),
        };
      },
    );
    return Response.json({ workspaces });
  }

  const workspaceMatch = path.match(/^\/api\/workspaces\/([^/]+)$/);
  if (workspaceMatch && request.method === "PUT") {
    const workspaceId = decodeURIComponent(workspaceMatch[1]).trim();
    if (!isValidWorkspaceId(workspaceId)) {
      return jsonError(400, "Invalid workspace id");
    }
    let body: {
      installationId?: unknown;
      baseRepositoryId?: unknown;
      baseRepositoryFullName?: unknown;
      name?: unknown;
      docsRepositoryId?: unknown;
      docsRepositoryFullName?: unknown;
      projectId?: unknown;
      projectOwner?: unknown;
      projectNumber?: unknown;
      projectTitle?: unknown;
      projectScope?: unknown;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonError(400, "Invalid JSON request body");
    }

    const installationId = Number(body.installationId);
    if (!hasInstallationAccess(session, installationId)) {
      return jsonError(403, "Forbidden installation");
    }

    const baseRepositoryId =
      typeof body.baseRepositoryId === "string"
        ? body.baseRepositoryId.trim()
        : "";
    const baseRepositoryFullName =
      typeof body.baseRepositoryFullName === "string"
        ? body.baseRepositoryFullName.trim()
        : "";
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!workspaceId || !baseRepositoryId || !baseRepositoryFullName || !name) {
      return jsonError(400, "Missing required workspace metadata");
    }

    const existing = await env.DB.prepare(
      "SELECT installation_id FROM workspace_registry WHERE workspace_id = ?",
    )
      .bind(workspaceId)
      .first<{ installation_id: number }>();
    if (existing && Number(existing.installation_id) !== installationId) {
      return jsonError(403, "Workspace belongs to another installation");
    }

    const docsRepositoryId =
      typeof body.docsRepositoryId === "string" && body.docsRepositoryId.trim()
        ? body.docsRepositoryId.trim()
        : null;
    const docsRepositoryFullName =
      typeof body.docsRepositoryFullName === "string" &&
      body.docsRepositoryFullName.trim()
        ? body.docsRepositoryFullName.trim()
        : null;
    const projectId =
      typeof body.projectId === "string" && body.projectId.trim()
        ? body.projectId.trim()
        : null;
    const projectOwner =
      typeof body.projectOwner === "string" && body.projectOwner.trim()
        ? body.projectOwner.trim()
        : null;
    const rawProjectNumber =
      body.projectNumber === null || body.projectNumber === undefined
        ? null
        : Number(body.projectNumber);
    const projectNumber =
      rawProjectNumber !== null &&
      Number.isInteger(rawProjectNumber) &&
      rawProjectNumber > 0
        ? rawProjectNumber
        : null;
    const projectTitle =
      typeof body.projectTitle === "string" && body.projectTitle.trim()
        ? body.projectTitle.trim()
        : null;
    const projectScope: "organization" | "user" | null =
      body.projectScope === "organization" || body.projectScope === "user"
        ? body.projectScope
        : null;
    const stringFields = [
      baseRepositoryId,
      baseRepositoryFullName,
      name,
      docsRepositoryId,
      docsRepositoryFullName,
      projectId,
      projectOwner,
      projectTitle,
    ];
    if (
      stringFields.some(
        (value) => value !== null && value.length > MAX_WORKSPACE_META_LEN,
      )
    ) {
      return jsonError(400, "Workspace metadata exceeds max length");
    }
    const updatedAt = new Date().toISOString();

    await env.DB.prepare(
      `INSERT INTO workspace_registry (
        workspace_id, installation_id, base_repository_id, base_repository_full_name,
        name, docs_repository_id, docs_repository_full_name,
        project_id, project_owner, project_number, project_title, project_scope,
        updated_by_login, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id) DO UPDATE SET
        base_repository_id = excluded.base_repository_id,
        base_repository_full_name = excluded.base_repository_full_name,
        name = excluded.name,
        docs_repository_id = excluded.docs_repository_id,
        docs_repository_full_name = excluded.docs_repository_full_name,
        project_id = excluded.project_id,
        project_owner = excluded.project_owner,
        project_number = excluded.project_number,
        project_title = excluded.project_title,
        project_scope = excluded.project_scope,
        updated_by_login = excluded.updated_by_login,
        updated_at = excluded.updated_at`,
    )
      .bind(
        workspaceId,
        installationId,
        baseRepositoryId,
        baseRepositoryFullName,
        name,
        docsRepositoryId,
        docsRepositoryFullName,
        projectId,
        projectOwner,
        projectNumber,
        projectTitle,
        projectScope,
        session.login,
        updatedAt,
      )
      .run();

    const workspace: SharedWorkspaceRecord = {
      workspaceId,
      installationId,
      baseRepositoryId,
      baseRepositoryFullName,
      name,
      docsRepositoryId,
      docsRepositoryFullName,
      projectId,
      projectOwner,
      projectNumber,
      projectTitle,
      projectScope,
      updatedByLogin: session.login,
      updatedAt,
    };
    return Response.json({ workspace });
  }

  if (workspaceMatch && request.method === "DELETE") {
    const workspaceId = decodeURIComponent(workspaceMatch[1]).trim();
    if (!isValidWorkspaceId(workspaceId)) {
      return jsonError(400, "Invalid workspace id");
    }
    const existing = await env.DB.prepare(
      "SELECT installation_id FROM workspace_registry WHERE workspace_id = ?",
    )
      .bind(workspaceId)
      .first<{ installation_id: number }>();
    if (!existing) {
      return Response.json({ ok: true });
    }
    if (!hasInstallationAccess(session, Number(existing.installation_id))) {
      return jsonError(403, "Forbidden installation");
    }
    await env.DB.prepare("DELETE FROM workspace_registry WHERE workspace_id = ?")
      .bind(workspaceId)
      .run();
    return Response.json({ ok: true });
  }

  if (request.method === "GET" && path === "/api/notifications") {
    if (session.installationIds.length === 0) {
      return Response.json({ notifications: [] });
    }
    const since = url.searchParams.get("since")?.trim() ?? "";
    const limit = clampLimit(url.searchParams.get("limit"), 50, 100);
    const binds: unknown[] = [...session.installationIds];
    let sinceClause = "";
    if (since) {
      sinceClause = "AND created_at > ?";
      binds.push(since);
    }
    binds.push(limit);

    const sql = `SELECT id, delivery_id, installation_id, repository_id, repository_full_name,
      pr_number, action, title, url, author_login, author_avatar_url, is_draft, created_at
      FROM pr_notifications
      WHERE installation_id IN (${placeholders(session.installationIds.length)})
      ${sinceClause}
      ORDER BY created_at DESC
      LIMIT ?`;
    const result = await env.DB.prepare(sql)
      .bind(...binds)
      .all<Record<string, unknown>>();
    const notifications: PrNotificationEvent[] = (result.results ?? []).map(
      (row) => ({
        id: String(row.id),
        deliveryId: String(row.delivery_id),
        installationId: Number(row.installation_id),
        repositoryId: String(row.repository_id),
        repositoryFullName: String(row.repository_full_name),
        prNumber: Number(row.pr_number),
        action: String(row.action),
        title: String(row.title),
        url: String(row.url),
        authorLogin: String(row.author_login),
        authorAvatarUrl: String(row.author_avatar_url),
        isDraft: Boolean(row.is_draft),
        createdAt: String(row.created_at),
      }),
    );
    return Response.json({ notifications });
  }

  const chatMatch = path.match(/^\/api\/workspaces\/([^/]+)\/chat$/);
  if (chatMatch && request.method === "GET") {
    const workspaceId = decodeURIComponent(chatMatch[1]).trim();
    if (!isValidWorkspaceId(workspaceId)) {
      return jsonError(400, "Invalid workspace id");
    }
    const installationId = Number(url.searchParams.get("installationId") ?? "0");
    if (!hasInstallationAccess(session, installationId)) {
      return jsonError(403, "Forbidden installation");
    }
    const chatGuard = await ensureChatWorkspaceInstallation(
      env,
      workspaceId,
      installationId,
    );
    if (chatGuard) {
      return chatGuard;
    }

    const limit = clampLimit(url.searchParams.get("limit"), 50, 100);
    const before = url.searchParams.get("before")?.trim() ?? "";
    const binds: unknown[] = [workspaceId, installationId];
    let beforeClause = "";
    if (before) {
      const sep = before.indexOf("|");
      if (sep !== -1) {
        const beforeCreatedAt = before.slice(0, sep);
        const beforeId = before.slice(sep + 1);
        beforeClause =
          "AND (created_at < ? OR (created_at = ? AND id < ?))";
        binds.push(beforeCreatedAt, beforeCreatedAt, beforeId);
      } else {
        beforeClause = "AND created_at < ?";
        binds.push(before);
      }
    }
    binds.push(limit + 1);

    const sql = `SELECT id, workspace_id, installation_id, author_id, author_login, author_avatar_url, body, created_at
      FROM chat_messages
      WHERE workspace_id = ? AND installation_id = ? ${beforeClause}
      ORDER BY created_at DESC, id DESC
      LIMIT ?`;
    const result = await env.DB.prepare(sql)
      .bind(...binds)
      .all<Record<string, unknown>>();
    const rows = result.results ?? [];
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const messages: ChatMessageRecord[] = pageRows
      .map((row) => ({
        id: String(row.id),
        workspaceId: String(row.workspace_id),
        installationId: Number(row.installation_id),
        authorId: Number(row.author_id),
        authorLogin: String(row.author_login),
        authorAvatarUrl: String(row.author_avatar_url),
        body: String(row.body),
        createdAt: String(row.created_at),
      }))
      .reverse();
    const nextBefore =
      hasMore && messages.length > 0
        ? `${messages[0].createdAt}|${messages[0].id}`
        : null;

    return Response.json({ messages, nextBefore });
  }

  if (chatMatch && request.method === "POST") {
    const workspaceId = decodeURIComponent(chatMatch[1]).trim();
    if (!isValidWorkspaceId(workspaceId)) {
      return jsonError(400, "Invalid workspace id");
    }
    let body: { installationId?: unknown; body?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonError(400, "Invalid JSON request body");
    }
    const installationId = Number(body.installationId);
    if (!hasInstallationAccess(session, installationId)) {
      return jsonError(403, "Forbidden installation");
    }
    const chatGuard = await ensureChatWorkspaceInstallation(
      env,
      workspaceId,
      installationId,
    );
    if (chatGuard) {
      return chatGuard;
    }
    const text = typeof body.body === "string" ? body.body.trim() : "";
    if (!text) {
      return jsonError(400, "Message body cannot be empty");
    }
    if (text.length > MAX_CHAT_BODY_LEN) {
      return jsonError(
        400,
        `Message body exceeds ${MAX_CHAT_BODY_LEN} characters`,
      );
    }

    const message: ChatMessageRecord = {
      id: crypto.randomUUID(),
      workspaceId,
      installationId,
      authorId: session.sub,
      authorLogin: session.login,
      authorAvatarUrl: session.avatarUrl,
      body: text,
      createdAt: new Date().toISOString(),
    };

    await env.DB.prepare(
      `INSERT INTO chat_messages (
        id, workspace_id, installation_id, author_id, author_login, author_avatar_url, body, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        message.id,
        message.workspaceId,
        message.installationId,
        message.authorId,
        message.authorLogin,
        message.authorAvatarUrl,
        message.body,
        message.createdAt,
      )
      .run();

    await env.DB.prepare(
      `INSERT INTO chat_read_cursors (workspace_id, user_id, last_read_message_id, last_read_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(workspace_id, user_id) DO UPDATE SET
         last_read_message_id = excluded.last_read_message_id,
         last_read_at = excluded.last_read_at`,
    )
      .bind(workspaceId, session.sub, message.id, message.createdAt)
      .run();

    await broadcastToInstallation(env, installationId, {
      type: "chat_message",
      message,
    });

    return Response.json({ message }, { status: 201 });
  }

  const chatReadMatch = path.match(/^\/api\/workspaces\/([^/]+)\/chat\/read$/);
  if (chatReadMatch && request.method === "PUT") {
    const workspaceId = decodeURIComponent(chatReadMatch[1]).trim();
    if (!isValidWorkspaceId(workspaceId)) {
      return jsonError(400, "Invalid workspace id");
    }
    let body: {
      installationId?: unknown;
      lastReadMessageId?: unknown;
      lastReadAt?: unknown;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonError(400, "Invalid JSON request body");
    }
    const installationId = Number(body.installationId);
    if (!hasInstallationAccess(session, installationId)) {
      return jsonError(403, "Forbidden installation");
    }
    const chatGuard = await ensureChatWorkspaceInstallation(
      env,
      workspaceId,
      installationId,
    );
    if (chatGuard) {
      return chatGuard;
    }
    const lastReadMessageId =
      typeof body.lastReadMessageId === "string"
        ? body.lastReadMessageId.trim()
        : "";
    if (!lastReadMessageId) {
      return jsonError(400, "lastReadMessageId is required");
    }
    const lastReadAt =
      typeof body.lastReadAt === "string" && body.lastReadAt.trim()
        ? body.lastReadAt.trim()
        : new Date().toISOString();

    await env.DB.prepare(
      `INSERT INTO chat_read_cursors (workspace_id, user_id, last_read_message_id, last_read_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(workspace_id, user_id) DO UPDATE SET
         last_read_message_id = excluded.last_read_message_id,
         last_read_at = excluded.last_read_at`,
    )
      .bind(workspaceId, session.sub, lastReadMessageId, lastReadAt)
      .run();

    return Response.json({ ok: true });
  }

  if (request.method === "GET" && path === "/api/chat/unread") {
    if (session.installationIds.length === 0) {
      return Response.json({ unreadCounts: {} });
    }
    const sql = `SELECT m.workspace_id, COUNT(*) AS unread_count
      FROM chat_messages m
      LEFT JOIN chat_read_cursors c
        ON c.workspace_id = m.workspace_id AND c.user_id = ?
      WHERE m.installation_id IN (${placeholders(session.installationIds.length)})
        AND m.author_id != ?
        AND (
          c.last_read_at IS NULL
          OR m.created_at > c.last_read_at
          OR (m.created_at = c.last_read_at AND m.id > c.last_read_message_id)
        )
      GROUP BY m.workspace_id`;
    const result = await env.DB.prepare(sql)
      .bind(session.sub, ...session.installationIds, session.sub)
      .all<{ workspace_id: string; unread_count: number }>();

    const unreadCounts: Record<string, number> = {};
    for (const row of result.results ?? []) {
      unreadCounts[String(row.workspace_id)] = Number(row.unread_count);
    }
    return Response.json({ unreadCounts });
  }

  return jsonError(404, "Not found");
}
