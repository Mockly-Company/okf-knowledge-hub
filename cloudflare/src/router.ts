import { signSessionJwt, verifySessionJwt } from "./crypto";
import {
  GithubAuthError,
  OFFICIAL_GITHUB_CLIENT_ID,
  pollGithubDeviceToken,
  refreshGithubAccessToken,
  requestGithubDeviceCode,
  verifyGithubUserAndInstallations,
} from "./github";
import chatEmojiCatalog from "./chat-emoji-ko.json";
import type {
  ChatAttachmentRecord,
  ChatMessageRecord,
  ChatParticipantRecord,
  ChatReactionRecord,
  Env,
  PresenceUser,
  PrNotificationEvent,
  SessionClaims,
  SharedWorkspaceRecord,
} from "./types";
import { broadcastToInstallation, handleGithubWebhook } from "./webhook";

const MAX_CHAT_BODY_LEN = 2000;
const MAX_WORKSPACE_META_LEN = 200;
const MAX_CHAT_ATTACHMENTS = 10;
const MAX_CHAT_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_CHAT_FILE_BYTES = 10 * 1024 * 1024;
const MAX_CHAT_FILE_NAME_BYTES = 180;
const ATTACHMENT_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;
const REACTION_MESSAGE_ID_RE = /^[a-zA-Z0-9-]{1,64}$/;
const BINARY_ID_PREFIX = "file-";
const BINARY_MIME = "application/octet-stream";
const MAX_REACTION_MESSAGE_IDS = 80;
const REACTION_EMOJI = new Set(chatEmojiCatalog.map(([emoji]) => emoji));
const WS_TICKET_TTL_SECONDS = 30;

export function isWebpMagicBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) {
    return false;
  }
  // RIFF....WEBP
  return (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

function attachmentR2Key(
  installationId: number,
  workspaceId: string,
  attachmentId: string,
): string {
  const extension = attachmentId.startsWith(BINARY_ID_PREFIX) ? "bin" : "webp";
  return `chat/${installationId}/${encodeURIComponent(workspaceId)}/${attachmentId}.${extension}`;
}

function parseAttachmentFileName(raw: unknown): string | null {
  if (typeof raw !== "string" || /[\\/\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(raw)) {
    return null;
  }
  const name = raw.trim();
  return name && name !== "." && name !== ".." &&
      new TextEncoder().encode(name).byteLength <= MAX_CHAT_FILE_NAME_BYTES
    ? name
    : null;
}

function binaryAttachmentFromObject(
  id: string,
  object: R2Object | null,
): ChatAttachmentRecord | null {
  if (!object || object.httpMetadata?.contentType !== BINARY_MIME ||
      object.size <= 0 || object.size > MAX_CHAT_FILE_BYTES) {
    return null;
  }
  const fileName = parseAttachmentFileName(object.customMetadata?.fileName);
  if (!fileName) {
    return null;
  }
  return { id, mimeType: BINARY_MIME, fileName, sizeBytes: object.size, width: 0, height: 0 };
}

function binaryContentDisposition(fileName: string): string {
  const fallback = fileName.replace(/[^a-zA-Z0-9 ._-]/gu, "_");
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (character) =>
    "%" + character.charCodeAt(0).toString(16).toUpperCase(),
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

async function readAttachmentBytes(
  stream: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<Uint8Array | null> {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      if (part.value.byteLength > 0) chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function parseAttachmentsJson(raw: unknown): ChatAttachmentRecord[] {
  if (typeof raw !== "string" || !raw.trim()) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return sanitizeAttachments(parsed) ?? [];
  } catch {
    return [];
  }
}

function sanitizeAttachments(raw: unknown): ChatAttachmentRecord[] | null {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > MAX_CHAT_ATTACHMENTS) {
    return null;
  }
  const result: ChatAttachmentRecord[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") {
      return null;
    }
    const candidate = item as Record<string, unknown>;
    const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
    const mimeType = candidate.mimeType;
    if (!ATTACHMENT_ID_RE.test(id) || seen.has(id)) return null;
    seen.add(id);
    if (id.startsWith(BINARY_ID_PREFIX)) {
      const fileName = parseAttachmentFileName(candidate.fileName);
      const sizeBytes = candidate.sizeBytes;
      if (
        mimeType !== BINARY_MIME ||
        !fileName ||
        typeof sizeBytes !== "number" ||
        !Number.isSafeInteger(sizeBytes) ||
        sizeBytes <= 0 ||
        sizeBytes > MAX_CHAT_FILE_BYTES
      ) return null;
      result.push({ id, mimeType, fileName, sizeBytes, width: 0, height: 0 });
      continue;
    }
    const width = Number(candidate.width ?? 0);
    const height = Number(candidate.height ?? 0);
    const sizeBytes = Number(candidate.sizeBytes ?? 0);
    if (
      mimeType !== "image/webp" ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width < 0 ||
      height < 0 ||
      width > 8192 ||
      height > 8192 ||
      !Number.isFinite(sizeBytes) ||
      sizeBytes <= 0 ||
      sizeBytes > MAX_CHAT_IMAGE_BYTES
    ) {
      return null;
    }
    result.push({
      id,
      mimeType: "image/webp",
      width: Math.round(width),
      height: Math.round(height),
      sizeBytes: Math.round(sizeBytes),
    });
  }
  return result;
}

export function extractMentions(body: string): string[] {
  const seen = new Set<string>();
  const mentions: string[] = [];
  const regex = /(?:^|[\s(])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(body)) !== null) {
    const login = match[1];
    const key = login.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      mentions.push(login);
    }
  }
  return mentions;
}

function mapChatRow(row: Record<string, unknown>): ChatMessageRecord {
  const deletedAt = typeof row.deleted_at === "string" ? row.deleted_at : null;
  const body = deletedAt ? "" : String(row.body);
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    installationId: Number(row.installation_id),
    authorId: Number(row.author_id),
    authorLogin: String(row.author_login),
    authorAvatarUrl: String(row.author_avatar_url),
    body,
    createdAt: String(row.created_at),
    editedAt: typeof row.edited_at === "string" ? row.edited_at : null,
    deletedAt,
    mentions: deletedAt ? [] : extractMentions(body),
    attachments: deletedAt ? [] : parseAttachmentsJson(row.attachments_json),
  };
}

async function findMessagesUsingChatFiles(
  env: Env,
  workspaceId: string,
  installationId: number,
  attachmentIds: string[],
): Promise<ChatMessageRecord[]> {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT m.id, m.workspace_id, m.installation_id, m.author_id,
            m.author_login, m.author_avatar_url, m.body, m.created_at,
            m.edited_at, m.deleted_at, m.attachments_json
     FROM chat_file_links l
     JOIN chat_messages m ON m.id = l.message_id
       AND m.workspace_id = l.workspace_id AND m.installation_id = l.installation_id
     WHERE l.workspace_id = ? AND l.installation_id = ?
       AND l.attachment_id IN (${placeholders(attachmentIds.length)})`,
  )
    .bind(workspaceId, installationId, ...attachmentIds)
    .all<Record<string, unknown>>();
  return results.map(mapChatRow);
}

function getHubStub(env: Env, installationId: number): DurableObjectStub {
  return env.REALTIME_HUB.get(
    env.REALTIME_HUB.idFromName(`installation:${installationId}`),
  );
}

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

async function readChatReactions(
  env: Env,
  workspaceId: string,
  installationId: number,
  messageIds: string[],
  userId: number,
): Promise<Record<string, ChatReactionRecord[]>> {
  const byMessage: Record<string, ChatReactionRecord[]> = Object.create(null);
  if (messageIds.length === 0) return byMessage;
  const { results } = await env.DB.prepare(
    `SELECT r.message_id, r.emoji, COUNT(*) AS reaction_count,
            MAX(CASE WHEN r.user_id = ? THEN 1 ELSE 0 END) AS reacted_by_me
     FROM chat_reactions r
     JOIN chat_messages m ON m.id = r.message_id
     WHERE m.workspace_id = ? AND m.installation_id = ? AND m.deleted_at IS NULL
           AND r.message_id IN (${placeholders(messageIds.length)})
     GROUP BY r.message_id, r.emoji
     ORDER BY r.message_id, r.emoji`,
  )
    .bind(userId, workspaceId, installationId, ...messageIds)
    .all<{ message_id: string; emoji: string; reaction_count: number; reacted_by_me: number }>();
  for (const row of results) {
    (byMessage[row.message_id] ??= []).push({
      emoji: row.emoji,
      count: row.reaction_count,
      reactedByMe: row.reacted_by_me === 1,
    });
  }
  return byMessage;
}

function clampLimit(raw: string | null, defaultVal: number, maxVal: number): number {
  const parsed = Number(raw ?? defaultVal);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return defaultVal;
  }
  return Math.min(Math.floor(parsed), maxVal);
}

function resolveAllowedCorsOrigin(request: Request, env: Env): string | null {
  const origin = request.headers.get("Origin");
  if (!origin) {
    return null;
  }
  const raw = env.ALLOWED_ORIGINS?.trim();
  if (!raw) {
    return null;
  }
  const allowed = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (allowed.includes("*")) {
    return origin;
  }
  return allowed.includes(origin) ? origin : null;
}

function withCorsHeaders(response: Response, allowOrigin: string | null): Response {
  if (!allowOrigin || response.status === 101) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", allowOrigin);
  headers.set("Vary", "Origin");
  headers.set(
    "Access-Control-Allow-Methods",
    "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  );
  headers.set(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type",
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function requireWebSocketSession(
  request: Request,
  url: URL,
  env: Env,
): Promise<SessionClaims | Response> {
  const bearer = parseBearerToken(request);
  if (bearer) {
    const claims = await verifySessionJwt(
      bearer,
      env.SESSION_JWT_SECRET,
      Math.floor(Date.now() / 1000),
      "session",
    );
    if (!claims) {
      return jsonError(401, "Invalid or expired session token");
    }
    return claims;
  }
  const ticket = url.searchParams.get("ticket")?.trim() ?? "";
  if (!ticket) {
    return jsonError(401, "Missing Bearer session token or WebSocket ticket");
  }
  const claims = await verifySessionJwt(
    ticket,
    env.SESSION_JWT_SECRET,
    Math.floor(Date.now() / 1000),
    "ws",
  );
  if (!claims) {
    return jsonError(401, "Invalid or expired WebSocket ticket");
  }
  return claims;
}

function resolveGithubClientId(env: Env): string {
  return env.GITHUB_CLIENT_ID?.trim() || OFFICIAL_GITHUB_CLIENT_ID;
}

export async function handleRequest(
  request: Request,
  env: Env,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const allowOrigin = resolveAllowedCorsOrigin(request, env);

  if (request.method === "OPTIONS" && (path.startsWith("/api/") || path === "/health")) {
    if (!allowOrigin) {
      return new Response(null, { status: 204 });
    }
    return withCorsHeaders(new Response(null, { status: 204 }), allowOrigin);
  }

  const isWorkerRoute =
    path === "/health" ||
    path === "/webhooks/github" ||
    path.startsWith("/api/");

  if (!isWorkerRoute) {
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return jsonError(404, "Not found");
  }

  const response = await handleWorkerRoute(request, url, path, env, fetchImpl);
  return withCorsHeaders(response, allowOrigin);
}

async function handleWorkerRoute(
  request: Request,
  url: URL,
  path: string,
  env: Env,
  fetchImpl: typeof fetch,
): Promise<Response> {
  if (request.method === "GET" && path === "/health") {
    return Response.json({ ok: true, service: "okhub-realtime-hub" });
  }

  if (request.method === "POST" && path === "/webhooks/github") {
    return handleGithubWebhook(request, env);
  }

  if (request.method === "POST" && path === "/api/auth/github/device-code") {
    try {
      const result = await requestGithubDeviceCode(
        resolveGithubClientId(env),
        env.GITHUB_OAUTH_BASE_URL,
        fetchImpl,
      );
      return Response.json(result);
    } catch (error) {
      if (error instanceof GithubAuthError) {
        return jsonError(error.status, error.message);
      }
      return jsonError(502, "Failed to initiate GitHub device flow");
    }
  }

  if (request.method === "POST" && path === "/api/auth/github/device-token") {
    let body: { deviceCode?: unknown };
    try {
      body = (await request.json()) as { deviceCode?: unknown };
    } catch {
      return jsonError(400, "Invalid JSON request body");
    }
    const deviceCode =
      typeof body.deviceCode === "string" ? body.deviceCode.trim() : "";
    if (!deviceCode) {
      return jsonError(400, "deviceCode is required");
    }
    try {
      const result = await pollGithubDeviceToken(
        deviceCode,
        resolveGithubClientId(env),
        env.GITHUB_OAUTH_BASE_URL,
        fetchImpl,
      );
      return Response.json(result);
    } catch (error) {
      if (error instanceof GithubAuthError) {
        return jsonError(error.status, error.message);
      }
      return jsonError(502, "Failed to poll GitHub device token");
    }
  }

  if (request.method === "POST" && path === "/api/auth/github/refresh") {
    let body: { refreshToken?: unknown };
    try {
      body = (await request.json()) as { refreshToken?: unknown };
    } catch {
      return jsonError(400, "Invalid JSON request body");
    }
    const refreshToken =
      typeof body.refreshToken === "string" ? body.refreshToken.trim() : "";
    if (!refreshToken) {
      return jsonError(400, "refreshToken is required");
    }
    try {
      const result = await refreshGithubAccessToken(
        refreshToken,
        resolveGithubClientId(env),
        env.GITHUB_OAUTH_BASE_URL,
        fetchImpl,
      );
      return Response.json(result);
    } catch (error) {
      if (error instanceof GithubAuthError) {
        return jsonError(error.status, error.message);
      }
      return jsonError(502, "Failed to refresh GitHub access token");
    }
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
          purpose: "session",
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

  if (request.method === "GET" && path === "/api/realtime/ws") {
    const wsSessionOrResponse = await requireWebSocketSession(request, url, env);
    if (wsSessionOrResponse instanceof Response) {
      return wsSessionOrResponse;
    }
    const session = wsSessionOrResponse;
    const installationId = Number(url.searchParams.get("installationId") ?? "0");
    if (!hasInstallationAccess(session, installationId)) {
      return jsonError(403, "Forbidden installation");
    }
    const stub = getHubStub(env, installationId);
    const forwardUrl = new URL("https://realtime-hub.internal/connect");
    forwardUrl.searchParams.set("installationId", String(installationId));
    forwardUrl.searchParams.set("userId", String(session.sub));
    forwardUrl.searchParams.set("login", session.login);
    forwardUrl.searchParams.set("avatarUrl", session.avatarUrl);
    return stub.fetch(new Request(forwardUrl.toString(), request));
  }

  const sessionOrResponse = await requireSession(request, env);
  if (sessionOrResponse instanceof Response) {
    return sessionOrResponse;
  }
  const session = sessionOrResponse;

  if (request.method === "POST" && path === "/api/realtime/ws-ticket") {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const ticket = await signSessionJwt(
      {
        sub: session.sub,
        login: session.login,
        avatarUrl: session.avatarUrl,
        installationIds: session.installationIds,
        purpose: "ws",
      },
      env.SESSION_JWT_SECRET,
      WS_TICKET_TTL_SECONDS,
      nowSeconds,
    );
    return Response.json({
      ticket,
      expiresAt: new Date((nowSeconds + WS_TICKET_TTL_SECONDS) * 1000).toISOString(),
    });
  }

  if (request.method === "GET" && path === "/api/realtime/presence") {
    const merged = new Map<number, PresenceUser>();
    await Promise.all(
      session.installationIds.map(async (installationId) => {
        const stub = getHubStub(env, installationId);
        const res = await stub.fetch(
          `https://realtime-hub.internal/presence?installationId=${installationId}`,
        );
        if (!res.ok) {
          return;
        }
        const payload = (await res.json()) as { onlineUsers?: PresenceUser[] };
        for (const user of payload.onlineUsers ?? []) {
          if (!merged.has(user.userId)) {
            merged.set(user.userId, user);
          }
        }
      }),
    );
    const onlineUsers = Array.from(merged.values()).sort((a, b) =>
      a.login.localeCompare(b.login),
    );
    return Response.json({ onlineUsers });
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

    const limit = clampLimit(url.searchParams.get("limit"), 100, 100);
    const before = url.searchParams.get("before")?.trim() ?? "";
    const after = url.searchParams.get("after")?.trim() ?? "";
    if (before && after) {
      return jsonError(400, "Cannot specify both 'before' and 'after' cursors");
    }
    const stub = getHubStub(env, installationId);

    if (!before) {
      try {
        const cacheUrl = new URL("https://realtime-hub.internal/cache/recent");
        cacheUrl.searchParams.set("workspaceId", workspaceId);
        cacheUrl.searchParams.set("limit", String(limit));
        if (after) {
          cacheUrl.searchParams.set("after", after);
        }
        const cacheRes = await stub.fetch(cacheUrl.toString());
        if (cacheRes.ok) {
          const cached = (await cacheRes.json()) as {
            warmed?: boolean;
            hit?: boolean;
            messages?: ChatMessageRecord[];
            nextBefore?: string | null;
          };
          if (cached.hit && Array.isArray(cached.messages)) {
            return Response.json({
              messages: cached.messages,
              nextBefore: cached.nextBefore ?? null,
            });
          }
          if (!cached.warmed) {
            const warmSql = `SELECT id, workspace_id, installation_id, author_id, author_login, author_avatar_url, body, created_at, edited_at, deleted_at, attachments_json
              FROM chat_messages
              WHERE workspace_id = ? AND installation_id = ?
              ORDER BY created_at DESC, id DESC
              LIMIT 101`;
            const warmResult = await env.DB.prepare(warmSql)
              .bind(workspaceId, installationId)
              .all<Record<string, unknown>>();
            const warmRows = warmResult.results ?? [];
            const warmHasMore = warmRows.length > 100;
            const latestHundred = (warmHasMore ? warmRows.slice(0, 100) : warmRows)
              .map(mapChatRow)
              .reverse();
            await stub.fetch("https://realtime-hub.internal/cache/warm", {
              method: "POST",
              body: JSON.stringify({
                workspaceId,
                messages: latestHundred,
                hasMoreOlder: warmHasMore,
              }),
            });
            const retryRes = await stub.fetch(cacheUrl.toString());
            if (retryRes.ok) {
              const retried = (await retryRes.json()) as {
                hit?: boolean;
                messages?: ChatMessageRecord[];
                nextBefore?: string | null;
              };
              if (retried.hit && Array.isArray(retried.messages)) {
                return Response.json({
                  messages: retried.messages,
                  nextBefore: retried.nextBefore ?? null,
                });
              }
            }
          }
        }
      } catch {
        // Fallback to D1 directly if DO cache lookup fails
      }
    }

    if (after && !before) {
      const binds: unknown[] = [workspaceId, installationId];
      const sep = after.indexOf("|");
      let afterClause: string;
      if (sep !== -1) {
        const afterCreatedAt = after.slice(0, sep);
        const afterId = after.slice(sep + 1);
        afterClause = "AND (created_at > ? OR (created_at = ? AND id > ?))";
        binds.push(afterCreatedAt, afterCreatedAt, afterId);
      } else {
        afterClause = "AND created_at > ?";
        binds.push(after);
      }
      binds.push(limit);

      const sql = `SELECT id, workspace_id, installation_id, author_id, author_login, author_avatar_url, body, created_at, edited_at, deleted_at, attachments_json
        FROM chat_messages
        WHERE workspace_id = ? AND installation_id = ? ${afterClause}
        ORDER BY created_at ASC, id ASC
        LIMIT ?`;
      const result = await env.DB.prepare(sql)
        .bind(...binds)
        .all<Record<string, unknown>>();
      const messages = (result.results ?? []).map(mapChatRow);
      return Response.json({ messages, nextBefore: null });
    }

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

    const sql = `SELECT id, workspace_id, installation_id, author_id, author_login, author_avatar_url, body, created_at, edited_at, deleted_at, attachments_json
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
    const messages: ChatMessageRecord[] = pageRows.map(mapChatRow).reverse();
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
    let body: { installationId?: unknown; body?: unknown; attachments?: unknown };
    try {
      body = (await request.json()) as typeof body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return jsonError(400, "Invalid JSON request body");
      }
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
    const attachments = sanitizeAttachments(body.attachments);
    if (attachments === null) {
      return jsonError(400, "Invalid chat attachments payload");
    }
    if (!text && attachments.length === 0) {
      return jsonError(400, "Message body or attachment is required");
    }
    if (text.length > MAX_CHAT_BODY_LEN) {
      return jsonError(
        400,
        `Message body exceeds ${MAX_CHAT_BODY_LEN} characters`,
      );
    }
    const fileIds: string[] = [];
    for (let index = 0; index < attachments.length; index++) {
      const attachment = attachments[index];
      if (attachment.mimeType !== BINARY_MIME) continue;
      if (!env.CHAT_MEDIA) return jsonError(503, "Chat media storage is not configured");
      const object = await env.CHAT_MEDIA.head(
        attachmentR2Key(installationId, workspaceId, attachment.id),
      );
      const stored = binaryAttachmentFromObject(attachment.id, object);
      if (!stored || object?.customMetadata?.uploaderId !== String(session.sub)) {
        return jsonError(400, "Invalid chat file attachment");
      }
      attachments[index] = stored;
      fileIds.push(stored.id);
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
      editedAt: null,
      deletedAt: null,
      mentions: extractMentions(text),
      attachments,
    };

    const attachmentsJson =
      attachments.length > 0 ? JSON.stringify(attachments) : null;

    const insertMessage = env.DB.prepare(
      `INSERT INTO chat_messages (
        id, workspace_id, installation_id, author_id, author_login, author_avatar_url, body, created_at, attachments_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        attachmentsJson,
      );

    const updateReadCursor = env.DB.prepare(
      `INSERT INTO chat_read_cursors (workspace_id, user_id, last_read_message_id, last_read_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(workspace_id, user_id) DO UPDATE SET
         last_read_message_id = excluded.last_read_message_id,
         last_read_at = excluded.last_read_at`,
    ).bind(workspaceId, session.sub, message.id, message.createdAt);

    if (fileIds.length === 0) {
      await insertMessage.run();
      await updateReadCursor.run();
    } else {
      const linkFiles = fileIds.map((fileId) => env.DB.prepare(
        `INSERT INTO chat_file_links (installation_id, workspace_id, attachment_id, message_id)
         VALUES (?, ?, ?, ?)`,
      ).bind(installationId, workspaceId, fileId, message.id));
      try {
        // The unique file links and the message must commit or roll back together.
        await env.DB.batch([insertMessage, ...linkFiles, updateReadCursor]);
      } catch (error) {
        const existing = await findMessagesUsingChatFiles(
          env, workspaceId, installationId, fileIds,
        );
        if (existing.length === 0) throw error;
        const prior = existing[0];
        if (existing.length === 1 && !prior.deletedAt && prior.authorId === session.sub &&
            prior.body === text && JSON.stringify(prior.attachments) === attachmentsJson) {
          // A lost response should not create a second message or broadcast twice.
          return Response.json({ message: prior });
        }
        return jsonError(409, "Chat file attachment already belongs to another message");
      }
    }

    try {
      await getHubStub(env, installationId).fetch(
        "https://realtime-hub.internal/cache/append",
        {
          method: "POST",
          body: JSON.stringify({ workspaceId, message }),
        },
      );
    } catch {
      // Best-effort DO ring buffer update
    }

    await broadcastToInstallation(env, installationId, {
      type: "chat_message",
      message,
    });

    return Response.json({ message }, { status: 201 });
  }

  const chatParticipantsMatch = path.match(
    /^\/api\/workspaces\/([^/]+)\/chat\/participants$/,
  );
  if (chatParticipantsMatch && request.method === "GET") {
    const workspaceId = decodeURIComponent(chatParticipantsMatch[1]).trim();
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

    const sql = `SELECT author_id, author_login, author_avatar_url, created_at AS last_message_at
      FROM (
        SELECT author_id, author_login, author_avatar_url, created_at,
          ROW_NUMBER() OVER (PARTITION BY author_id ORDER BY created_at DESC, id DESC) AS rn
        FROM chat_messages
        WHERE workspace_id = ? AND installation_id = ?
      )
      WHERE rn = 1
      ORDER BY last_message_at DESC`;
    const result = await env.DB.prepare(sql)
      .bind(workspaceId, installationId)
      .all<Record<string, unknown>>();
    const participants: ChatParticipantRecord[] = (result.results ?? []).map(
      (row) => ({
        userId: Number(row.author_id),
        login: String(row.author_login),
        avatarUrl: String(row.author_avatar_url ?? ""),
        lastMessageAt: String(row.last_message_at),
      }),
    );
    return Response.json({ participants });
  }

  const chatAttachmentsUploadMatch = path.match(
    /^\/api\/workspaces\/([^/]+)\/chat\/attachments$/,
  );
  if (chatAttachmentsUploadMatch && request.method === "POST") {
    const workspaceId = decodeURIComponent(chatAttachmentsUploadMatch[1]).trim();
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
    if (!env.CHAT_MEDIA) {
      return jsonError(503, "Chat media storage is not configured");
    }

    const contentType = request.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
    if (contentType !== "image/webp" && contentType !== BINARY_MIME) {
      return jsonError(400, "Only image/webp and application/octet-stream attachments are accepted");
    }
    const binary = contentType === BINARY_MIME;
    const fileName = binary ? parseAttachmentFileName(url.searchParams.get("fileName")) : null;
    if (binary && fileName === null) return jsonError(400, "Invalid attachment fileName");
    const byteLimit = binary ? MAX_CHAT_FILE_BYTES : MAX_CHAT_IMAGE_BYTES;
    const sizeError = binary ? "Attachment exceeds 10MB limit" : "Attachment exceeds 5MB limit";
    const rawContentLength = request.headers.get("Content-Length");
    if (rawContentLength !== null) {
      const declaredLength = Number(rawContentLength);
      if (
        !Number.isFinite(declaredLength) ||
        declaredLength > byteLimit
      ) {
        return jsonError(413, sizeError);
      }
    }
    const bytes = await readAttachmentBytes(request.body, byteLimit);
    if (bytes === null) {
      return jsonError(413, sizeError);
    }
    if (bytes.byteLength === 0) {
      return jsonError(400, "Attachment body cannot be empty");
    }
    if (binary && fileName !== null) {
      const id = BINARY_ID_PREFIX + crypto.randomUUID();
      await env.CHAT_MEDIA.put(attachmentR2Key(installationId, workspaceId, id), bytes, {
        httpMetadata: { contentType },
        customMetadata: { fileName, uploaderId: String(session.sub) },
      });
      const attachment: ChatAttachmentRecord = {
        id, mimeType: contentType, fileName, width: 0, height: 0, sizeBytes: bytes.byteLength,
      };
      return Response.json({ attachment }, { status: 201 });
    }
    if (!isWebpMagicBytes(bytes)) {
      return jsonError(400, "Invalid WebP image signature");
    }

    const rawWidth = Number(url.searchParams.get("width") ?? "0");
    const rawHeight = Number(url.searchParams.get("height") ?? "0");
    const width =
      Number.isFinite(rawWidth) && rawWidth > 0 && rawWidth <= 8192
        ? Math.round(rawWidth)
        : 0;
    const height =
      Number.isFinite(rawHeight) && rawHeight > 0 && rawHeight <= 8192
        ? Math.round(rawHeight)
        : 0;

    const attachment: ChatAttachmentRecord = {
      id: crypto.randomUUID(),
      mimeType: "image/webp",
      width,
      height,
      sizeBytes: bytes.byteLength,
    };
    const key = attachmentR2Key(installationId, workspaceId, attachment.id);
    await env.CHAT_MEDIA.put(key, bytes, {
      httpMetadata: {
        contentType: "image/webp",
      },
    });
    return Response.json({ attachment }, { status: 201 });
  }

  const chatAttachmentGetMatch = path.match(
    /^\/api\/workspaces\/([^/]+)\/chat\/attachments\/([^/]+)$/,
  );
  if (chatAttachmentGetMatch && request.method === "GET") {
    const workspaceId = decodeURIComponent(chatAttachmentGetMatch[1]).trim();
    const attachmentId = decodeURIComponent(chatAttachmentGetMatch[2]).trim();
    if (
      !isValidWorkspaceId(workspaceId) ||
      !ATTACHMENT_ID_RE.test(attachmentId)
    ) {
      return jsonError(400, "Invalid workspace or attachment id");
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
    if (!env.CHAT_MEDIA) {
      return jsonError(503, "Chat media storage is not configured");
    }
    const key = attachmentR2Key(installationId, workspaceId, attachmentId);
    const object = await env.CHAT_MEDIA.get(key);
    if (!object) {
      return jsonError(404, "Attachment not found");
    }
    const binary = attachmentId.startsWith(BINARY_ID_PREFIX);
    const stored = binary ? binaryAttachmentFromObject(attachmentId, object) : null;
    if (binary && (!stored || stored.mimeType !== BINARY_MIME)) {
      return jsonError(404, "Attachment not found");
    }
    const headers = new Headers();
    headers.set("Content-Type", stored?.mimeType ?? "image/webp");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
    headers.set("Content-Disposition", stored?.mimeType === BINARY_MIME
      ? binaryContentDisposition(stored.fileName)
      : "inline");
    headers.set("Cache-Control", binary ? "private, no-store" : "private, max-age=31536000, immutable");
    return new Response(object.body, { status: 200, headers });
  }

  const chatReactionsMatch = path.match(
    /^\/api\/workspaces\/([^/]+)\/chat\/reactions$/,
  );
  if (chatReactionsMatch && (request.method === "GET" || request.method === "POST")) {
    const workspaceId = decodeURIComponent(chatReactionsMatch[1]).trim();
    if (!isValidWorkspaceId(workspaceId)) {
      return jsonError(400, "Invalid workspace id");
    }
    let body: { installationId?: unknown; messageId?: unknown; emoji?: unknown; active?: unknown } = {};
    if (request.method === "POST") {
      try {
        body = await request.json<typeof body>();
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return jsonError(400, "Invalid JSON request body");
        }
      } catch {
        return jsonError(400, "Invalid JSON request body");
      }
    }
    const installationId = Number(request.method === "GET"
      ? url.searchParams.get("installationId")
      : body.installationId);
    if (!hasInstallationAccess(session, installationId)) {
      return jsonError(403, "Forbidden installation");
    }
    const chatGuard = await ensureChatWorkspaceInstallation(env, workspaceId, installationId);
    if (chatGuard) return chatGuard;

    if (request.method === "GET") {
      const ids = url.searchParams.get("messageIds");
      const messageIds = ids ? ids.split(",") : [];
      if (messageIds.length > MAX_REACTION_MESSAGE_IDS ||
          messageIds.some((id) => !REACTION_MESSAGE_ID_RE.test(id))) {
        return jsonError(400, "Invalid or too many chat reaction message ids");
      }
      const reactionsByMessage = await readChatReactions(
        env, workspaceId, installationId, [...new Set(messageIds)], session.sub,
      );
      return Response.json({ reactionsByMessage }, { headers: { "Cache-Control": "no-store" } });
    }

    const { messageId, emoji, active } = body;
    if (typeof messageId !== "string" || !REACTION_MESSAGE_ID_RE.test(messageId) ||
        typeof emoji !== "string" || !REACTION_EMOJI.has(emoji) ||
        typeof active !== "boolean") {
      return jsonError(400, "Invalid chat reaction payload");
    }
    const scope = "id = ? AND workspace_id = ? AND installation_id = ? AND deleted_at IS NULL";
    const message = await env.DB.prepare(`SELECT id FROM chat_messages WHERE ${scope}`)
      .bind(messageId, workspaceId, installationId)
      .first();
    if (!message) return jsonError(404, "Chat message not found");

    if (active) {
      await env.DB.prepare(
        `INSERT INTO chat_reactions (message_id, emoji, user_id)
         SELECT id, ?, ? FROM chat_messages WHERE ${scope}
         ON CONFLICT(message_id, emoji, user_id) DO NOTHING`,
      ).bind(emoji, session.sub, messageId, workspaceId, installationId).run();
    } else {
      await env.DB.prepare(
        "DELETE FROM chat_reactions WHERE message_id = ? AND emoji = ? AND user_id = ?",
      ).bind(messageId, emoji, session.sub).run();
    }
    const reactions = await readChatReactions(env, workspaceId, installationId, [messageId], session.sub);
    return Response.json({ reactions: reactions[messageId] ?? [] });
  }

  const chatMessageMatch = path.match(
    /^\/api\/workspaces\/([^/]+)\/chat\/([^/]+)$/,
  );
  if (
    chatMessageMatch &&
    chatMessageMatch[2] !== "read" &&
    chatMessageMatch[2] !== "participants" &&
    chatMessageMatch[2] !== "attachments" &&
    chatMessageMatch[2] !== "reactions"
  ) {
    const workspaceId = decodeURIComponent(chatMessageMatch[1]).trim();
    const messageId = decodeURIComponent(chatMessageMatch[2]).trim();
    if (!isValidWorkspaceId(workspaceId) || !messageId || messageId === "read") {
      return jsonError(400, "Invalid workspace or message id");
    }

    const existing = await env.DB.prepare(
      `SELECT id, workspace_id, installation_id, author_id, author_login, author_avatar_url, body, created_at, edited_at, deleted_at, attachments_json
       FROM chat_messages
       WHERE workspace_id = ? AND id = ?`,
    )
      .bind(workspaceId, messageId)
      .first<Record<string, unknown>>();
    if (!existing) {
      return jsonError(404, "Chat message not found");
    }
    const installationId = Number(existing.installation_id);
    if (!hasInstallationAccess(session, installationId)) {
      return jsonError(403, "Forbidden installation");
    }
    if (Number(existing.author_id) !== session.sub) {
      return jsonError(403, "Only message author can modify this message");
    }

    if (request.method === "PATCH") {
      if (existing.deleted_at) {
        return jsonError(400, "Deleted message cannot be edited");
      }
      let body: { body?: unknown };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return jsonError(400, "Invalid JSON request body");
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
      const editedAt = new Date().toISOString();
      await env.DB.prepare(
        "UPDATE chat_messages SET body = ?, edited_at = ? WHERE workspace_id = ? AND id = ?",
      )
        .bind(text, editedAt, workspaceId, messageId)
        .run();

      const updated: ChatMessageRecord = {
        ...mapChatRow(existing),
        body: text,
        editedAt,
        deletedAt: null,
        mentions: extractMentions(text),
      };
      try {
        await getHubStub(env, installationId).fetch(
          "https://realtime-hub.internal/cache/update",
          {
            method: "POST",
            body: JSON.stringify({ workspaceId, message: updated }),
          },
        );
      } catch {
        // Best-effort DO ring buffer update
      }
      await broadcastToInstallation(env, installationId, {
        type: "chat_message_updated",
        message: updated,
      });
      return Response.json({ message: updated });
    }

    if (request.method === "DELETE") {
      const deletedAt = new Date().toISOString();
      const existingAttachments = parseAttachmentsJson(existing.attachments_json);
      await env.DB.prepare(
        "UPDATE chat_messages SET body = '', deleted_at = ?, attachments_json = NULL WHERE workspace_id = ? AND id = ?",
      )
        .bind(deletedAt, workspaceId, messageId)
        .run();

      if (env.CHAT_MEDIA && existingAttachments.length > 0) {
        try {
          await env.CHAT_MEDIA.delete(
            existingAttachments.map((att) =>
              attachmentR2Key(installationId, workspaceId, att.id),
            ),
          );
        } catch {
          // Best-effort R2 media cleanup
        }
      }

      try {
        await getHubStub(env, installationId).fetch(
          "https://realtime-hub.internal/cache/delete",
          {
            method: "POST",
            body: JSON.stringify({ workspaceId, messageId, deletedAt }),
          },
        );
      } catch {
        // Best-effort DO ring buffer update
      }
      await broadcastToInstallation(env, installationId, {
        type: "chat_message_deleted",
        workspaceId,
        messageId,
        deletedAt,
      });
      return Response.json({ ok: true, workspaceId, messageId, deletedAt });
    }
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
        AND m.deleted_at IS NULL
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
