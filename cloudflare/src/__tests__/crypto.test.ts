import { describe, expect, it } from "vitest";
import {
  signSessionJwt,
  verifyGithubWebhookSignature,
  verifySessionJwt,
} from "../crypto";

async function hmacHex(secret: string, body: string): Promise<string> {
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
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

describe("verifyGithubWebhookSignature", () => {
  it("accepts valid sha256 signatures and rejects tampered or missing ones", async () => {
    const secret = "whsec_test_secret";
    const payload = JSON.stringify({ action: "opened", number: 12 });
    const validHeader = `sha256=${await hmacHex(secret, payload)}`;

    expect(
      await verifyGithubWebhookSignature(
        secret,
        validHeader,
        new TextEncoder().encode(payload),
      ),
    ).toBe(true);

    expect(
      await verifyGithubWebhookSignature(
        secret,
        validHeader,
        new TextEncoder().encode(payload + " "),
      ),
    ).toBe(false);

    expect(
      await verifyGithubWebhookSignature(
        secret,
        "sha256=" + "0".repeat(64),
        new TextEncoder().encode(payload),
      ),
    ).toBe(false);

    expect(
      await verifyGithubWebhookSignature(
        secret,
        null,
        new TextEncoder().encode(payload),
      ),
    ).toBe(false);
  });
});

describe("Session JWT", () => {
  it("signs and verifies valid HS256 session tokens", async () => {
    const secret = "jwt_secret_123456";
    const now = 1_800_000_000;
    const token = await signSessionJwt(
      {
        sub: 42,
        login: "hyeeun",
        avatarUrl: "https://avatars.example/42",
        installationIds: [101, 202],
      },
      secret,
      900,
      now,
    );

    const claims = await verifySessionJwt(token, secret, now + 100);
    expect(claims).toEqual({
      sub: 42,
      login: "hyeeun",
      avatarUrl: "https://avatars.example/42",
      installationIds: [101, 202],
      iat: now,
      exp: now + 900,
    });
  });

  it("rejects expired or tampered tokens", async () => {
    const secret = "jwt_secret_123456";
    const now = 1_800_000_000;
    const token = await signSessionJwt(
      {
        sub: 42,
        login: "hyeeun",
        avatarUrl: "",
        installationIds: [101],
      },
      secret,
      60,
      now,
    );

    expect(await verifySessionJwt(token, secret, now + 60)).toBeNull();
    expect(await verifySessionJwt(token, "wrong_secret", now + 10)).toBeNull();

    const parts = token.split(".");
    const tampered = `${parts[0]}.${parts[1]}.AAAA${parts[2].slice(4)}`;
    expect(await verifySessionJwt(tampered, secret, now + 10)).toBeNull();
  });
});
