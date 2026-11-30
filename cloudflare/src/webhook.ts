import { verifyGithubWebhookSignature } from "./crypto";
import type { Env, PrNotificationEvent, RealtimeServerFrame } from "./types";

const ALLOWED_PR_ACTIONS = new Set([
  "opened",
  "reopened",
  "ready_for_review",
  "review_requested",
  "closed",
]);

interface GithubWebhookPayload {
  action?: string;
  installation?: { id?: number };
  repository?: { id?: number; full_name?: string };
  pull_request?: {
    number?: number;
    title?: string;
    html_url?: string;
    draft?: boolean;
    merged?: boolean;
    user?: { login?: string; avatar_url?: string };
  };
  review?: {
    state?: string;
    html_url?: string;
    user?: { login?: string; avatar_url?: string };
  };
  sender?: { login?: string; avatar_url?: string };
}

function normalizePrNotification(
  eventType: string,
  deliveryId: string,
  payload: GithubWebhookPayload,
): PrNotificationEvent | null {
  const installationId = payload.installation?.id;
  const repoId = payload.repository?.id;
  const repoFullName = payload.repository?.full_name;
  const pr = payload.pull_request;
  if (
    typeof installationId !== "number" ||
    typeof repoId !== "number" ||
    !repoFullName ||
    !pr ||
    typeof pr.number !== "number" ||
    !pr.title ||
    !pr.html_url
  ) {
    return null;
  }

  let normalizedAction: string | null = null;
  let url = pr.html_url;
  let actor = payload.sender ?? pr.user;

  if (eventType === "pull_request") {
    const rawAction = payload.action ?? "";
    if (!ALLOWED_PR_ACTIONS.has(rawAction)) {
      return null;
    }
    normalizedAction =
      rawAction === "closed" ? (pr.merged ? "merged" : "closed") : rawAction;
  } else if (eventType === "pull_request_review") {
    if (payload.action !== "submitted") {
      return null;
    }
    const reviewState = (payload.review?.state ?? "").toLowerCase();
    normalizedAction =
      reviewState === "approved"
        ? "review_approved"
        : reviewState === "changes_requested"
          ? "review_changes_requested"
          : "review_commented";
    url = payload.review?.html_url ?? pr.html_url;
    actor = payload.review?.user ?? actor;
  } else {
    return null;
  }

  return {
    id: crypto.randomUUID(),
    deliveryId,
    installationId,
    repositoryId: String(repoId),
    repositoryFullName: repoFullName,
    prNumber: pr.number,
    action: normalizedAction,
    title: pr.title,
    url,
    authorLogin: actor?.login ?? "unknown",
    authorAvatarUrl: actor?.avatar_url ?? "",
    isDraft: Boolean(pr.draft),
    createdAt: new Date().toISOString(),
  };
}

export async function broadcastToInstallation(
  env: Env,
  installationId: number,
  frame: RealtimeServerFrame,
): Promise<void> {
  const stub = env.REALTIME_HUB.get(
    env.REALTIME_HUB.idFromName(`installation:${installationId}`),
  );
  await stub.fetch("https://realtime-hub.internal/broadcast", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(frame),
  });
}

export async function handleGithubWebhook(
  request: Request,
  env: Env,
): Promise<Response> {
  const rawBody = await request.arrayBuffer();
  const signature = request.headers.get("X-Hub-Signature-256");
  const valid = await verifyGithubWebhookSignature(
    env.GITHUB_WEBHOOK_SECRET,
    signature,
    rawBody,
  );
  if (!valid) {
    return Response.json({ error: "Invalid webhook signature" }, { status: 401 });
  }

  const eventType = request.headers.get("X-GitHub-Event") ?? "";
  if (eventType === "ping") {
    return Response.json({ ok: true, pong: true }, { status: 200 });
  }

  const deliveryId = request.headers.get("X-GitHub-Delivery")?.trim();
  if (!deliveryId) {
    return Response.json(
      { error: "Missing X-GitHub-Delivery header" },
      { status: 400 },
    );
  }

  let payload: GithubWebhookPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(rawBody)) as GithubWebhookPayload;
  } catch {
    return Response.json({ error: "Invalid JSON payload" }, { status: 400 });
  }

  const notification = normalizePrNotification(eventType, deliveryId, payload);
  if (!notification) {
    return Response.json({ ok: true, ignored: true }, { status: 202 });
  }

  const insertResult = await env.DB.prepare(
    `INSERT INTO pr_notifications (
      id, delivery_id, installation_id, repository_id, repository_full_name,
      pr_number, action, title, url, author_login, author_avatar_url, is_draft, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(delivery_id) DO NOTHING`,
  )
    .bind(
      notification.id,
      notification.deliveryId,
      notification.installationId,
      notification.repositoryId,
      notification.repositoryFullName,
      notification.prNumber,
      notification.action,
      notification.title,
      notification.url,
      notification.authorLogin,
      notification.authorAvatarUrl,
      notification.isDraft ? 1 : 0,
      notification.createdAt,
    )
    .run();

  const changes = insertResult.meta?.changes ?? 0;
  if (changes === 0) {
    return Response.json({ ok: true, duplicate: true }, { status: 200 });
  }

  await broadcastToInstallation(env, notification.installationId, {
    type: "pr_notification",
    notification,
  });

  return Response.json({ ok: true, notification }, { status: 201 });
}
