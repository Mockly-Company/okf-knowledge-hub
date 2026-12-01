import type { GithubUser } from "./types";

export interface VerifiedGithubSession {
  user: GithubUser;
  installationIds: number[];
}

export class GithubAuthError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface GithubUserResponse {
  id: number;
  login: string;
  avatar_url?: string;
}

interface GithubInstallationsResponse {
  total_count?: number;
  installations?: Array<{ id: number }>;
}

const DEFAULT_GITHUB_API_BASE = "https://api.github.com";

function githubHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "okhub-realtime-hub",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

export async function verifyGithubUserAndInstallations(
  githubAccessToken: string,
  apiBaseUrl = DEFAULT_GITHUB_API_BASE,
  fetchImpl: typeof fetch = fetch,
): Promise<VerifiedGithubSession> {
  const base = apiBaseUrl.replace(/\/+$/g, "");
  const headers = githubHeaders(githubAccessToken);

  const userRes = await fetchImpl(`${base}/user`, { headers });
  if (userRes.status === 401 || userRes.status === 403) {
    throw new GithubAuthError(401, "Invalid or expired GitHub access token.");
  }
  if (!userRes.ok) {
    throw new GithubAuthError(
      502,
      `GitHub /user request failed (${userRes.status}).`,
    );
  }
  const userJson = (await userRes.json()) as GithubUserResponse;
  if (
    typeof userJson.id !== "number" ||
    typeof userJson.login !== "string" ||
    !userJson.login
  ) {
    throw new GithubAuthError(502, "Malformed GitHub user response.");
  }

  const installationIds: number[] = [];
  const seen = new Set<number>();
  for (let page = 1; page <= 10; page += 1) {
    const instRes = await fetchImpl(
      `${base}/user/installations?per_page=100&page=${page}`,
      { headers },
    );
    if (instRes.status === 401 || instRes.status === 403) {
      throw new GithubAuthError(
        401,
        "Unable to read GitHub App installations for this token.",
      );
    }
    if (!instRes.ok) {
      throw new GithubAuthError(
        502,
        `GitHub /user/installations request failed (${instRes.status}).`,
      );
    }
    const instJson = (await instRes.json()) as GithubInstallationsResponse;
    const items = Array.isArray(instJson.installations)
      ? instJson.installations
      : [];
    for (const item of items) {
      if (typeof item.id === "number" && !seen.has(item.id)) {
        seen.add(item.id);
        installationIds.push(item.id);
      }
    }
    const totalCount =
      typeof instJson.total_count === "number"
        ? instJson.total_count
        : installationIds.length;
    if (items.length < 100 || installationIds.length >= totalCount) {
      break;
    }
  }

  return {
    user: {
      id: userJson.id,
      login: userJson.login,
      avatarUrl: userJson.avatar_url ?? "",
    },
    installationIds,
  };
}

export const OFFICIAL_GITHUB_CLIENT_ID = "Iv23liwme4YWGbzRMNxH";
const DEFAULT_GITHUB_OAUTH_BASE = "https://github.com";
const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

export interface GithubDeviceCodeResult {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export type GithubDeviceTokenPollResult =
  | { status: "pending"; interval?: number }
  | { status: "slow_down"; interval?: number }
  | { status: "denied" }
  | { status: "expired" }
  | {
      status: "authorized";
      accessToken: string;
      refreshToken: string | null;
      expiresIn: number | null;
      refreshTokenExpiresIn: number | null;
    };

export interface GithubTokenRefreshResult {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number | null;
  refreshTokenExpiresIn: number | null;
}

function oauthBase(baseUrl?: string): string {
  return (baseUrl?.trim() || DEFAULT_GITHUB_OAUTH_BASE).replace(/\/+$/g, "");
}

async function postGithubOAuthForm(
  url: string,
  params: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
  const body = new URLSearchParams(params);
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "okhub-realtime-hub",
    },
    body: body.toString(),
  });
  if (!res.ok) {
    throw new GithubAuthError(502, `GitHub OAuth request failed (${res.status}).`);
  }
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    throw new GithubAuthError(502, "Malformed GitHub OAuth JSON response.");
  }
}

export async function requestGithubDeviceCode(
  clientId = OFFICIAL_GITHUB_CLIENT_ID,
  oauthBaseUrl?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GithubDeviceCodeResult> {
  const payload = await postGithubOAuthForm(
    `${oauthBase(oauthBaseUrl)}/login/device/code`,
    { client_id: clientId },
    fetchImpl,
  );
  const deviceCode =
    typeof payload.device_code === "string" ? payload.device_code.trim() : "";
  const userCode =
    typeof payload.user_code === "string" ? payload.user_code.trim() : "";
  const verificationUri =
    typeof payload.verification_uri === "string"
      ? payload.verification_uri.trim()
      : "";
  const expiresIn = Number(payload.expires_in ?? 0);
  const interval = Number(payload.interval ?? 5);
  if (!deviceCode || !userCode || !verificationUri || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new GithubAuthError(502, "Malformed GitHub device code response.");
  }
  return {
    deviceCode,
    userCode,
    verificationUri,
    expiresIn: Math.floor(expiresIn),
    interval: Number.isFinite(interval) && interval > 0 ? Math.floor(interval) : 5,
  };
}

export async function pollGithubDeviceToken(
  deviceCode: string,
  clientId = OFFICIAL_GITHUB_CLIENT_ID,
  oauthBaseUrl?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GithubDeviceTokenPollResult> {
  const payload = await postGithubOAuthForm(
    `${oauthBase(oauthBaseUrl)}/login/oauth/access_token`,
    {
      client_id: clientId,
      device_code: deviceCode,
      grant_type: DEVICE_GRANT_TYPE,
    },
    fetchImpl,
  );

  const error = typeof payload.error === "string" ? payload.error : null;
  if (error === "authorization_pending") {
    return { status: "pending" };
  }
  if (error === "slow_down") {
    const interval = Number(payload.interval);
    return {
      status: "slow_down",
      interval: Number.isFinite(interval) && interval > 0 ? Math.floor(interval) : undefined,
    };
  }
  if (error === "access_denied") {
    return { status: "denied" };
  }
  if (error === "expired_token") {
    return { status: "expired" };
  }
  if (error === "incorrect_client_credentials") {
    throw new GithubAuthError(403, "Invalid GitHub App client configuration.");
  }
  if (error) {
    throw new GithubAuthError(502, `GitHub device flow error: ${error}`);
  }

  const accessToken =
    typeof payload.access_token === "string" ? payload.access_token.trim() : "";
  if (!accessToken) {
    throw new GithubAuthError(502, "GitHub access token missing in response.");
  }
  const refreshToken =
    typeof payload.refresh_token === "string" && payload.refresh_token.trim()
      ? payload.refresh_token.trim()
      : null;
  const expiresIn =
    typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in)
      ? Math.floor(payload.expires_in)
      : null;
  const refreshTokenExpiresIn =
    typeof payload.refresh_token_expires_in === "number" &&
    Number.isFinite(payload.refresh_token_expires_in)
      ? Math.floor(payload.refresh_token_expires_in)
      : null;

  return {
    status: "authorized",
    accessToken,
    refreshToken,
    expiresIn,
    refreshTokenExpiresIn,
  };
}

export async function refreshGithubAccessToken(
  refreshToken: string,
  clientId = OFFICIAL_GITHUB_CLIENT_ID,
  oauthBaseUrl?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GithubTokenRefreshResult> {
  const payload = await postGithubOAuthForm(
    `${oauthBase(oauthBaseUrl)}/login/oauth/access_token`,
    {
      client_id: clientId,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    },
    fetchImpl,
  );
  if (typeof payload.error === "string" && payload.error) {
    throw new GithubAuthError(401, "GitHub refresh token expired or invalid.");
  }
  const accessToken =
    typeof payload.access_token === "string" ? payload.access_token.trim() : "";
  if (!accessToken) {
    throw new GithubAuthError(502, "GitHub refreshed access token missing.");
  }
  const nextRefreshToken =
    typeof payload.refresh_token === "string" && payload.refresh_token.trim()
      ? payload.refresh_token.trim()
      : refreshToken;
  const expiresIn =
    typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in)
      ? Math.floor(payload.expires_in)
      : null;
  const refreshTokenExpiresIn =
    typeof payload.refresh_token_expires_in === "number" &&
    Number.isFinite(payload.refresh_token_expires_in)
      ? Math.floor(payload.refresh_token_expires_in)
      : null;

  return {
    accessToken,
    refreshToken: nextRefreshToken,
    expiresIn,
    refreshTokenExpiresIn,
  };
}

