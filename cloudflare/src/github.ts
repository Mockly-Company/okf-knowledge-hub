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
