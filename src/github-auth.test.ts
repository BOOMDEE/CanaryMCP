import { afterEach, describe, expect, it, vi } from "vitest";
import { handleGitHubAuthPoll, handleGitHubAuthStart, handleLegacyPairEndpoint } from "./github-auth.js";
import type { Env } from "./types.js";

const ownerId = "1234567";
const pairingSecret = "test-only-pairing-secret-with-32-bytes";
const sessionId = "e42bf71b-6a71-46da-9ea9-2107e955b84b";

async function encryptedDeviceCode(): Promise<string> {
  const encoder = new TextEncoder();
  const material = await crypto.subtle.digest("SHA-256", encoder.encode(`canarymcp:github-device-code:v1:${pairingSecret}`));
  const key = await crypto.subtle.importKey("raw", material, { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(`canarymcp:github-session:v1:${sessionId}`) },
    key,
    encoder.encode("test-github-device-code-0123456789"),
  );
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv);
  combined.set(new Uint8Array(ciphertext), iv.length);
  const base64url = btoa(String.fromCharCode(...combined)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
  return `v1.${base64url}`;
}

function envWithDb(handlers: {
  first?: (sql: string, values: unknown[]) => Promise<unknown> | unknown;
  run?: (sql: string, values: unknown[]) => Promise<unknown> | unknown;
  batch?: (statements: Array<{ sql: string; values: unknown[] }>) => Promise<unknown> | unknown;
} = {}): Env {
  const db = {
    prepare(sql: string) {
      let values: unknown[] = [];
      return {
        sql,
        bind(...bound: unknown[]) { values = bound; return this; },
        get values() { return values; },
        async first<T>() { return await handlers.first?.(sql, values) as T ?? null; },
        async all<T>() { return { results: [] as T[] }; },
        async run() { return await handlers.run?.(sql, values) ?? { success: true, meta: { changes: 1 } }; },
      };
    },
    async batch(statements: Array<{ sql: string; values: unknown[] }>) { return await handlers.batch?.(statements) ?? []; },
  };
  return {
    DB: db,
    PAIRING_SECRET: pairingSecret,
    GITHUB_OAUTH_CLIENT_ID: "Iv1.test-client",
    GITHUB_ALLOWED_USER_ID: ownerId,
  } as unknown as Env;
}

afterEach(() => vi.unstubAllGlobals());

describe("GitHub authentication gate", () => {
  it("permanently closes the legacy pairing endpoint", async () => {
    const response = await handleLegacyPairEndpoint();
    expect(response.status).toBe(410);
    expect(await response.json()).toEqual({ error: "github_login_required", loginEndpoint: "/v1/auth/github/device" });
  });

  it("fails closed before touching D1 when OAuth configuration is missing", async () => {
    const env = { ...envWithDb(), GITHUB_OAUTH_CLIENT_ID: "" } as Env;
    const response = await handleGitHubAuthStart(new Request("https://worker.test/v1/auth/github/device", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "pair", pairingSecret, label: "test phone" }),
    }), env);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "github_auth_not_configured" });
  });

  it("rate-limits failed pairing-secret attempts before validating credentials", async () => {
    const env = envWithDb({ first: () => null });
    const response = await handleGitHubAuthStart(new Request("https://worker.test/v1/auth/github/device", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "192.0.2.10" },
      body: JSON.stringify({ mode: "pair", pairingSecret: "wrong", label: "test phone" }),
    }), env);
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: "rate_limited" });
  });

  it("rejects a GitHub profile outside the numeric user-ID allowlist", async () => {
    const now = new Date();
    const ciphertext = await encryptedDeviceCode();
    const session = {
      id: sessionId,
      purpose: "pair",
      device_code_encrypted: ciphertext,
      device_id: null,
      device_label: "test phone",
      created_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 15 * 60_000).toISOString(),
      next_poll_at: new Date(now.getTime() - 10_000).toISOString(),
      interval_seconds: 5,
    };
    const env = envWithDb({
      first: (sql, values) => {
        if (sql.startsWith("SELECT id, purpose, device_code_encrypted")) return session;
        if (sql.startsWith("UPDATE github_auth_sessions")) return { ...session, next_poll_at: values[0] };
        return null;
      },
    });
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/login/oauth/access_token")) {
        return new Response(JSON.stringify({ access_token: "gho_test_token_value_long_enough" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "https://api.github.com/user") {
        return new Response(JSON.stringify({ id: Number(ownerId) + 1, login: "not-allowed" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", mockFetch);

    const response = await handleGitHubAuthPoll(new Request("https://worker.test/v1/auth/github/poll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId }),
    }), env);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "github_account_not_allowed" });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("rotates a legacy device write token and consumes the claim session only once", async () => {
    const now = new Date();
    const ciphertext = await encryptedDeviceCode();
    let sessionLive = true;
    let batchCalls = 0;
    const session = {
      id: sessionId,
      purpose: "claim",
      device_code_encrypted: ciphertext,
      device_id: "e42bf71b-6a71-46da-9ea9-2107e955b842",
      device_label: null,
      created_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 15 * 60_000).toISOString(),
      next_poll_at: new Date(now.getTime() - 10_000).toISOString(),
      interval_seconds: 5,
    };
    const env = envWithDb({
      first: (sql, values) => {
        if (sql.startsWith("SELECT id, purpose, device_code_encrypted")) return sessionLive ? session : null;
        if (sql.startsWith("UPDATE github_auth_sessions")) return sessionLive ? { ...session, next_poll_at: values[0] } : null;
        return null;
      },
      batch: (statements) => {
        batchCalls += 1;
        expect(statements[0]?.sql).toContain("write_token_hash = ?3");
        expect(statements[0]?.sql).toContain("purpose = 'claim'");
        sessionLive = false;
        return [{ success: true, meta: { changes: 1 } }, { success: true, meta: { changes: 1 } }];
      },
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/login/oauth/access_token")) return new Response(JSON.stringify({ access_token: "gho_test_token_value_long_enough" }), { status: 200 });
      if (url === "https://api.github.com/user") return new Response(JSON.stringify({ id: Number(ownerId), login: "owner" }), { status: 200 });
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const request = () => new Request("https://worker.test/v1/auth/github/poll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId }),
    });
    const response = await handleGitHubAuthPoll(request(), env);
    expect(response.status).toBe(200);
    const issued = await response.json() as { purpose: string; deviceToken: string };
    expect(issued.purpose).toBe("claim");
    expect(issued.deviceToken).toMatch(/^[A-Za-z0-9_-]{32,128}$/u);
    const replay = await handleGitHubAuthPoll(request(), env);
    expect(replay.status).toBe(404);
    expect(batchCalls).toBe(1);
  });
});
