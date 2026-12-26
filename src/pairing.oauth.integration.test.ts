// @ts-ignore Node 24 built-in; the Worker tsconfig intentionally omits Node types.
import { DatabaseSync } from "node:sqlite";
// @ts-ignore Node 24 built-in; the Worker tsconfig intentionally omits Node types.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { authenticate } from "./db.js";
import { handleDeviceIdUpdate, handleDevicePair } from "./device-pairing.js";
import { handleOAuthAuthorize, handleOAuthDeviceApprove, handleOAuthDeviceRequests, handleOAuthPoll, handleOAuthRegistration, handleOAuthToken } from "./oauth.js";
import { sha256Base64Url } from "./security.js";
import type { Env } from "./types.js";

const migrations = [
  "migrations/0001_initial.sql",
  "migrations/0002_webhooks_and_context_categories.sql",
  "migrations/0003_device_action_requests.sql",
  "migrations/0004_github_auth.sql",
  "migrations/0005_standard_oauth.sql",
  "migrations/0006_oauth_resource_device_approval.sql",
  "migrations/0007_oauth_token_tracking.sql",
  "migrations/0008_oauth_abuse_limits.sql",
  "migrations/0009_oauth_codes_github_user.sql",
  "migrations/0010_extended_device_actions.sql",
  "migrations/0011_voidnexus_auth.sql",
  "migrations/0012_device_ids_and_pairing_codes.sql",
  "migrations/0013_oauth_device_requests.sql",
];

type SqlStatement = {
  bind: (...values: unknown[]) => SqlStatement;
  first: <T = Record<string, unknown>>() => Promise<T | null>;
  all: <T = Record<string, unknown>>() => Promise<{ results: T[] }>;
  run: () => Promise<{ meta: { changes: number } }>;
  execute: () => Promise<{ meta: { changes: number } }>;
};

async function testEnv(whitelist = "ABC234,BBBBBB,CCCCCC") {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of migrations) sqlite.exec(await readFile(migration, "utf8"));
  const db = {
    prepare(sql: string): SqlStatement {
      let values: unknown[] = [];
      const statement = sqlite.prepare(sql);
      const execute = async () => {
        const result = statement.run(...values as never[]);
        return { meta: { changes: Number(result.changes) } };
      };
      return {
        bind(...next: unknown[]) { values = next; return this; },
        async first<T>() { return (statement.get(...values as never[]) as T | undefined) ?? null; },
        async all<T>() { return { results: statement.all(...values as never[]) as T[] }; },
        run: execute,
        execute,
      };
    },
    async batch(statements: SqlStatement[]) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.execute());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const env = { DB: db, PAIRING_SECRET: "test-only-pairing-secret-at-least-32-bytes", WHITELIST: whitelist } as unknown as Env;
  return { sqlite, env };
}

function jsonRequest(url: string, body: unknown, authorization?: string): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
    body: JSON.stringify(body),
  });
}

function getRequest(url: string, authorization?: string): Request {
  return new Request(url, { method: "GET", headers: authorization ? { authorization } : {} });
}

async function pair(env: Env, deviceId = "ABC234") {
  const response = await handleDevicePair(jsonRequest("https://worker.test/v1/pair", {
    deviceId,
    label: "Test phone",
  }), env);
  expect(response.status).toBe(201);
  return await response.json() as { deviceId: string; deviceToken: string };
}

async function createAuthorization(env: Env, deviceId: string) {
  const redirectUri = "https://client.test/callback";
  const verifier = "mY_test_verifier_with_sufficient_length_0123456789";
  const challenge = await sha256Base64Url(verifier);
  const registered = await handleOAuthRegistration(jsonRequest("https://worker.test/oauth/register", { redirect_uris: [redirectUri] }), env);
  expect(registered.status).toBe(201);
  const clientId = (await registered.json() as { client_id: string }).client_id;
  const authorizeUrl = new URL("https://worker.test/oauth/authorize");
  authorizeUrl.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "test-state",
    resource: "https://worker.test/mcp",
  }).toString();
  const page = await handleOAuthAuthorize(new Request(authorizeUrl), env);
  expect(page.status).toBe(200);
  const html = await page.text();
  const serialized = html.match(/const fields=(\{.*?\});const statusEl/u)?.[1];
  expect(serialized).toBeTruthy();
  const fields = JSON.parse(serialized!) as Record<string, string>;
  expect(fields.codeChallenge).toBe(challenge);
  const started = await handleOAuthAuthorize(jsonRequest("https://worker.test/oauth/authorize", { ...fields, deviceId }), env);
  expect(started.status).toBe(201);
  return {
    clientId,
    redirectUri,
    verifier,
    challenge,
    ...await started.json() as { sessionId: string; pairingCode: string },
  };
}

describe("device pairing and phone-approved OAuth", () => {
  it("pairs a normalized Base32 DeviceID, enforces Worker allowlist, and rejects duplicate IDs", async () => {
    const { env } = await testEnv();
    const paired = await pair(env, "abc234");
    expect(paired.deviceId).toBe("ABC234");
    expect(paired.deviceToken).toMatch(/^[A-Za-z0-9_-]{32,128}$/u);

    const denied = await handleDevicePair(jsonRequest("https://worker.test/v1/pair", {
      deviceId: "DDDDDD", label: "Not allowed",
    }), env);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "device_id_not_allowed" });

    const oldClientRequest = await handleDevicePair(jsonRequest("https://worker.test/v1/pair", {
      deviceId: "CCCCCC", label: "Old client", pairingSecret: env.PAIRING_SECRET,
    }), env);
    expect(oldClientRequest.status).toBe(400);
    expect(await oldClientRequest.json()).toEqual({ error: "invalid_request" });

    const duplicate = await handleDevicePair(jsonRequest("https://worker.test/v1/pair", {
      deviceId: "ABC234", label: "Duplicate",
    }), env);
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({ error: "device_id_in_use" });
  });

  it("rotates DeviceID only with the current device token and preserves the old ID on collision", async () => {
    const { env } = await testEnv();
    const first = await pair(env, "ABC234");
    const second = await pair(env, "BBBBBB");
    const pending = await createAuthorization(env, "ABC234");
    const approved = await createAuthorization(env, "ABC234");
    const approval = await handleOAuthDeviceApprove(jsonRequest("https://worker.test/oauth/device-approve", { code: approved.pairingCode }, `Bearer ${first.deviceToken}`), env);
    expect(approval.status).toBe(200);

    const collision = await handleDeviceIdUpdate(jsonRequest("https://worker.test/v1/device/id", { deviceId: second.deviceId }, `Bearer ${first.deviceToken}`), env);
    expect(collision.status).toBe(409);
    expect(await collision.json()).toEqual({ error: "device_id_in_use" });

    const rotated = await handleDeviceIdUpdate(jsonRequest("https://worker.test/v1/device/id", { deviceId: "CCCCCC" }, `Bearer ${first.deviceToken}`), env);
    expect(rotated.status).toBe(200);
    expect(await rotated.json()).toEqual({ deviceId: "CCCCCC" });
    expect(await env.DB.prepare("SELECT id FROM devices WHERE public_id = ?1").bind("ABC234").first()).toBeNull();
    expect(await env.DB.prepare("SELECT id FROM devices WHERE public_id = ?1").bind("CCCCCC").first()).not.toBeNull();
    expect(await env.DB.prepare("SELECT id FROM oauth_sessions WHERE id IN (?1, ?2)").bind(pending.sessionId, approved.sessionId).all()).toEqual({ results: [] });
  });

  it("requires an explicit phone approval, consumes one-time code, exchanges PKCE code, and grants MCP access", async () => {
    const { env, sqlite } = await testEnv();
    const device = await pair(env, "ABC234");
    const flow = await createAuthorization(env, "ABC234");
    expect(flow.pairingCode).toMatch(/^\d{6}$/u);
    const stored = await env.DB.prepare("SELECT pairing_code_hash, device_id, device_approved_at FROM oauth_sessions WHERE id = ?1").bind(flow.sessionId).first<{ pairing_code_hash: string; device_id: string | null; device_approved_at: string | null }>();
    expect(stored?.pairing_code_hash).toBe(await sha256Base64Url(`${env.PAIRING_SECRET}\u0000oauth-approval\u0000${flow.pairingCode}`));
    expect(stored?.device_id).toBeNull();
    expect(stored?.device_approved_at).toBeNull();

    const wrongCode = flow.pairingCode === "000000" ? "000001" : "000000";
    const wrong = await handleOAuthDeviceApprove(jsonRequest("https://worker.test/oauth/device-approve", { code: wrongCode }, `Bearer ${device.deviceToken}`), env);
    expect(wrong.status).toBe(410);
    expect(await wrong.json()).toEqual({ error: "invalid_or_expired_code" });

    const approved = await handleOAuthDeviceApprove(jsonRequest("https://worker.test/oauth/device-approve", { code: flow.pairingCode }, `Bearer ${device.deviceToken}`), env);
    expect(approved.status).toBe(200);
    expect(await approved.json()).toEqual({ ok: true, approved: true });
    const replay = await handleOAuthDeviceApprove(jsonRequest("https://worker.test/oauth/device-approve", { code: flow.pairingCode }, `Bearer ${device.deviceToken}`), env);
    expect(replay.status).toBe(410);

    sqlite.prepare("UPDATE oauth_sessions SET next_poll_at = ?1 WHERE id = ?2").run("2000-01-01T00:00:00.000Z", flow.sessionId);
    const polled = await handleOAuthPoll(jsonRequest("https://worker.test/oauth/poll", { sessionId: flow.sessionId }), env);
    expect(polled.status).toBe(200);
    const callback = new URL((await polled.json() as { redirect: string }).redirect);
    expect(callback.origin + callback.pathname).toBe(flow.redirectUri);
    expect(callback.searchParams.get("state")).toBe("test-state");

    const tokenResponse = await handleOAuthToken(new Request("https://worker.test/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: flow.clientId,
        redirect_uri: flow.redirectUri,
        code: callback.searchParams.get("code")!,
        code_verifier: flow.verifier,
        resource: "https://worker.test/mcp",
      }),
    }), env);
    expect(tokenResponse.status).toBe(200);
    const token = await tokenResponse.json() as { access_token: string; token_type: string; resource: string };
    expect(token.token_type).toBe("Bearer");
    expect(token.resource).toBe("https://worker.test/mcp");

    const mcpRequest = new Request("https://worker.test/mcp", { headers: { authorization: `Bearer ${token.access_token}` } });
    expect(await authenticate(mcpRequest, env, "oauth-mcp", "https://worker.test/mcp")).not.toBeNull();
    expect(await authenticate(mcpRequest, env, "oauth-mcp", "https://other.test/mcp")).toBeNull();
    expect(await authenticate(new Request("https://worker.test/mcp"), env, "oauth-mcp", "https://worker.test/mcp")).toBeNull();
  });

  it("lists encrypted one-time codes only to the owning device and reports explicit rejection to the browser", async () => {
    const { env, sqlite } = await testEnv();
    const device = await pair(env, "ABC234");
    const otherDevice = await pair(env, "BBBBBB");
    const flow = await createAuthorization(env, "ABC234");
    const stored = sqlite.prepare("SELECT pairing_code_hash, pairing_code_encrypted FROM oauth_sessions WHERE id = ?1").get(flow.sessionId) as { pairing_code_hash: string; pairing_code_encrypted: string };
    expect(stored.pairing_code_hash).not.toBe(flow.pairingCode);
    expect(stored.pairing_code_encrypted).not.toBe(flow.pairingCode);

    const inbox = await handleOAuthDeviceRequests(getRequest("https://worker.test/oauth/device-requests", `Bearer ${device.deviceToken}`), env);
    expect(inbox.status).toBe(200);
    expect(await inbox.json()).toEqual({ requests: [{ requestId: flow.sessionId, clientHost: "client.test", code: flow.pairingCode, expiresAt: expect.any(String) }] });
    const isolated = await handleOAuthDeviceRequests(getRequest("https://worker.test/oauth/device-requests", `Bearer ${otherDevice.deviceToken}`), env);
    expect(await isolated.json()).toEqual({ requests: [] });
    const unauthorized = await handleOAuthDeviceRequests(getRequest("https://worker.test/oauth/device-requests"), env);
    expect(unauthorized.status).toBe(401);

    const wrongDevice = await handleOAuthDeviceApprove(jsonRequest("https://worker.test/oauth/device-approve", {
      requestId: flow.sessionId, code: flow.pairingCode, decision: "reject",
    }, `Bearer ${otherDevice.deviceToken}`), env);
    expect(wrongDevice.status).toBe(410);

    const rejected = await handleOAuthDeviceApprove(jsonRequest("https://worker.test/oauth/device-approve", {
      requestId: flow.sessionId, code: flow.pairingCode, decision: "reject",
    }, `Bearer ${device.deviceToken}`), env);
    expect(rejected.status).toBe(200);
    expect(await rejected.json()).toEqual({ ok: true, rejected: true });
    const cleared = sqlite.prepare("SELECT pairing_code_hash, pairing_code_encrypted, device_rejected_at FROM oauth_sessions WHERE id = ?1").get(flow.sessionId) as { pairing_code_hash: string | null; pairing_code_encrypted: string | null; device_rejected_at: string | null };
    expect(cleared).toMatchObject({ pairing_code_hash: null, pairing_code_encrypted: null });
    expect(cleared.device_rejected_at).toBeTruthy();

    sqlite.prepare("UPDATE oauth_sessions SET next_poll_at = ?1 WHERE id = ?2").run("2000-01-01T00:00:00.000Z", flow.sessionId);
    const poll = await handleOAuthPoll(jsonRequest("https://worker.test/oauth/poll", { sessionId: flow.sessionId }), env);
    expect(poll.status).toBe(403);
    expect(await poll.json()).toEqual({ error: "access_denied" });
  });

  it("approves an inbox request by request ID and consumes it exactly once", async () => {
    const { env } = await testEnv();
    const device = await pair(env, "ABC234");
    const flow = await createAuthorization(env, "ABC234");
    const approved = await handleOAuthDeviceApprove(jsonRequest("https://worker.test/oauth/device-approve", {
      requestId: flow.sessionId, code: flow.pairingCode, decision: "approve",
    }, `Bearer ${device.deviceToken}`), env);
    expect(approved.status).toBe(200);
    expect(await approved.json()).toEqual({ ok: true, approved: true });
    const replay = await handleOAuthDeviceApprove(jsonRequest("https://worker.test/oauth/device-approve", {
      requestId: flow.sessionId, code: flow.pairingCode, decision: "approve",
    }, `Bearer ${device.deviceToken}`), env);
    expect(replay.status).toBe(410);
    const inbox = await handleOAuthDeviceRequests(getRequest("https://worker.test/oauth/device-requests", `Bearer ${device.deviceToken}`), env);
    expect(await inbox.json()).toEqual({ requests: [] });
  });

  it("limits the device inbox to 30 requests per minute", async () => {
    const { env } = await testEnv();
    const device = await pair(env, "ABC234");
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const response = await handleOAuthDeviceRequests(getRequest("https://worker.test/oauth/device-requests", `Bearer ${device.deviceToken}`), env);
      expect(response.status).toBe(200);
    }
    const limited = await handleOAuthDeviceRequests(getRequest("https://worker.test/oauth/device-requests", `Bearer ${device.deviceToken}`), env);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: "rate_limited", retryAfterSeconds: expect.any(Number) });
  });

  it("rejects a stale approval code and malformed whitelist configuration", async () => {
    const { env, sqlite } = await testEnv();
    const device = await pair(env, "ABC234");
    const flow = await createAuthorization(env, "ABC234");
    sqlite.prepare("UPDATE oauth_sessions SET expires_at = ?1 WHERE id = ?2").run("2000-01-01T00:00:00.000Z", flow.sessionId);
    const expired = await handleOAuthDeviceApprove(jsonRequest("https://worker.test/oauth/device-approve", { code: flow.pairingCode }, `Bearer ${device.deviceToken}`), env);
    expect(expired.status).toBe(410);
    expect(await expired.json()).toEqual({ error: "invalid_or_expired_code" });

    const invalidConfig = await testEnv("ABC234,AB0123");
    const rejected = await handleDevicePair(jsonRequest("https://worker.test/v1/pair", {
      deviceId: "ABC234", label: "Test phone",
    }), invalidConfig.env);
    expect(rejected.status).toBe(503);
    expect(await rejected.json()).toEqual({ error: "whitelist_misconfigured" });
  });
});
