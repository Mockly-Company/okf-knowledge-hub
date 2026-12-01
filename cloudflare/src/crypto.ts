import type { SessionClaims } from "./types";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function fromBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    return null;
  }
  const padded = value + "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = padded.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function timingSafeEqualAscii(a: string, b: string): boolean {
  const bytesA = encoder.encode(a);
  const bytesB = encoder.encode(b);
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i += 1) {
    const ca = i < bytesA.length ? bytesA[i] : 0;
    const cb = i < bytesB.length ? bytesB[i] : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function verifyGithubWebhookSignature(
  secret: string,
  signatureHeader: string | null,
  rawBody: ArrayBuffer | Uint8Array,
): Promise<boolean> {
  if (!secret || !signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const providedHex = signatureHeader.slice("sha256=".length).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(providedHex)) {
    return false;
  }
  const key = await importHmacKey(secret);
  const bodyBytes =
    rawBody instanceof Uint8Array ? rawBody : new Uint8Array(rawBody);
  const digest = await crypto.subtle.sign("HMAC", key, bodyBytes);
  const expectedHex = toHex(new Uint8Array(digest));
  return timingSafeEqualAscii(expectedHex, providedHex);
}

export async function signSessionJwt(
  claims: Omit<SessionClaims, "iat" | "exp"> & { iat?: number; exp?: number },
  secret: string,
  ttlSeconds = 900,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const fullClaims: SessionClaims = {
    sub: claims.sub,
    login: claims.login,
    avatarUrl: claims.avatarUrl,
    installationIds: claims.installationIds,
    ...(claims.purpose ? { purpose: claims.purpose } : {}),
    iat: claims.iat ?? nowSeconds,
    exp: claims.exp ?? nowSeconds + ttlSeconds,
  };
  const headerPart = toBase64Url(
    encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })),
  );
  const payloadPart = toBase64Url(encoder.encode(JSON.stringify(fullClaims)));
  const signingInput = `${headerPart}.${payloadPart}`;
  const key = await importHmacKey(secret);
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(signingInput),
  );
  const signaturePart = toBase64Url(new Uint8Array(signature));
  return `${signingInput}.${signaturePart}`;
}

export async function verifySessionJwt(
  token: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
  expectedPurpose: "session" | "ws" = "session",
): Promise<SessionClaims | null> {
  if (!secret || !token) {
    return null;
  }
  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }
  const [headerPart, payloadPart, signaturePart] = parts;
  const headerBytes = fromBase64Url(headerPart);
  const payloadBytes = fromBase64Url(payloadPart);
  const signatureBytes = fromBase64Url(signaturePart);
  if (!headerBytes || !payloadBytes || !signatureBytes) {
    return null;
  }

  let header: { alg?: unknown; typ?: unknown };
  let claims: SessionClaims;
  try {
    header = JSON.parse(decoder.decode(headerBytes)) as {
      alg?: unknown;
      typ?: unknown;
    };
    claims = JSON.parse(decoder.decode(payloadBytes)) as SessionClaims;
  } catch {
    return null;
  }
  if (header.alg !== "HS256") {
    return null;
  }

  const key = await importHmacKey(secret);
  const signingInput = encoder.encode(`${headerPart}.${payloadPart}`);
  const expectedSig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, signingInput),
  );
  if (expectedSig.length !== signatureBytes.length) {
    return null;
  }
  let diff = 0;
  for (let i = 0; i < expectedSig.length; i += 1) {
    diff |= expectedSig[i] ^ signatureBytes[i];
  }
  if (diff !== 0) {
    return null;
  }

  if (
    typeof claims.sub !== "number" ||
    !Number.isInteger(claims.sub) ||
    typeof claims.login !== "string" ||
    !claims.login ||
    !Array.isArray(claims.installationIds) ||
    typeof claims.exp !== "number" ||
    claims.exp <= nowSeconds
  ) {
    return null;
  }

  const tokenPurpose: "session" | "ws" =
    claims.purpose === "ws" ? "ws" : "session";
  if (tokenPurpose !== expectedPurpose) {
    return null;
  }

  return {
    sub: claims.sub,
    login: claims.login,
    avatarUrl: typeof claims.avatarUrl === "string" ? claims.avatarUrl : "",
    installationIds: claims.installationIds.filter(
      (id): id is number => typeof id === "number" && Number.isInteger(id),
    ),
    ...(claims.purpose === "ws" || claims.purpose === "session"
      ? { purpose: claims.purpose }
      : {}),
    iat: typeof claims.iat === "number" ? claims.iat : 0,
    exp: claims.exp,
  };
}
