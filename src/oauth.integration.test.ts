// @ts-ignore Node 24 built-in; the Worker tsconfig intentionally omits Node types.
import { DatabaseSync } from "node:sqlite";
// @ts-ignore Node 24 built-in; the Worker tsconfig intentionally omits Node types.
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import worker from "./index.js";
import { sha256Base64Url } from "./security.js";
import type { Env } from "./types.js";

const BASE = "https://canarymcp.test";
const RESOURCE = `${BASE}/mcp`;
const REDIRECT = "https://client.example/callback";
const PAIRING_SECRET = "test-pairing-secret-with-more-than-32-bytes";
const LEGACY_TOKEN = "l".repeat(40);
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

type Pair = { deviceId: string; deviceToken: string; internalId: string; label: string };
let db: D1Database;
let env: Env;
let deviceOne: Pair;
let deviceTwo: Pair;
let originalFetch: typeof globalThis.fetch;
let githubOutboundCalls = 0;

class LocalD1 {
  private readonly sqlite = new DatabaseSync(":memory:");
  exec(sql: string) { this.sqlite.exec(sql); }
  prepare(sql: string) {
    const statement = this.sqlite.prepare(sql);
    let values: unknown[] = [];
    const api = {
      bind: (...args: unknown[]) => { values = args; return api; },
      run: async () => {
        const result = statement.run(...values as never[]);
        return { success: true, meta: { changes: Number(result.changes ?? 0) } };
      },
      first: async <T>() => (statement.get(...values as never[]) as T | undefined) ?? null,
      all: async <T>() => ({ results: statement.all(...values as never[]) as T[] }),
    };
    return api;
  }
  async batch(statements: Array<{ run: () => Promise<{ meta: { changes: number } }> }>) {
    this.sqlite.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
}

async function body(response: Response): Promise<Record<string, any>> {
  return await response.json() as Record<string, any>;
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  return worker.fetch(new Request(`${BASE}${path}`, init), env);
}

function jsonInit(value: unknown, authorization?: string): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
    body: JSON.stringify(value),
  };
}

function form(values: Record<string, string>): RequestInit {
  return { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(values) };
}

async function pairDevice(deviceId: string, label: string): Promise<Pair> {
  const response = await request("/v1/pair", jsonInit({ deviceId, label }));
  expect(response.status, await response.clone().text()).toBe(201);
  const result = await body(response);
  const row = await db.prepare("SELECT id FROM devices WHERE public_id = ?1").bind(deviceId).first<{ id: string }>();
  expect(row?.id).toBeTruthy();
  return { deviceId: result.deviceId, deviceToken: result.deviceToken, internalId: row!.id, label };
}

async function makeAuthorization(deviceId = deviceOne.deviceId) {
  const registration = await request("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [REDIRECT] }),
  });
  expect(registration.status, await registration.clone().text()).toBe(201);
  const registered = await body(registration);
  expect(registered.client_id).toMatch(/^[A-Za-z0-9._~-]{8,128}$/u);
  const verifier = "v".repeat(64);
  const challenge = await sha256Base64Url(verifier);
  const url = new URL(`${BASE}/oauth/authorize`);
  url.search = new URLSearchParams({
    client_id: registered.client_id,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "state-123",
    resource: RESOURCE,
  }).toString();
  const page = await worker.fetch(new Request(url), env);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain('aria-label="Connection progress"');
  expect(html).toContain("Enter Device ID");
  expect(html).toContain("Confirm on Android");
  expect(html).toContain("Authorization complete");
  expect(html).toContain("--blue: #2563eb");
  expect(html).toContain("six-character Base32 DeviceID");
  expect(html).toContain("explicitly approve or reject");
  expect(html).toContain("pending-request inbox");
  const serializedFields = html.match(/const fields=(\{[^;]*\});/u)?.[1];
  expect(serializedFields).toBeTruthy();
  const fields = JSON.parse(serializedFields!) as Record<string, string>;
  expect(fields.codeChallenge).toBe(challenge);

  const started = await request("/oauth/authorize", jsonInit({ ...fields, deviceId }));
  expect(started.status, await started.clone().text()).toBe(201);
  const result = await body(started);
  expect(result.pairingCode).toMatch(/^\d{6}$/u);
  return {
    clientId: registered.client_id as string,
    verifier,
    sessionId: result.sessionId as string,
    pairingCode: result.pairingCode as string,
  };
}

async function allowNextPoll(sessionId: string) {
  await db.prepare("UPDATE oauth_sessions SET next_poll_at = ?1 WHERE id = ?2")
    .bind(new Date(Date.now() - 1000).toISOString(), sessionId).run();
}

async function approveCode(code: string, deviceToken = deviceOne.deviceToken) {
  return request("/oauth/device-approve", jsonInit({ code }, `Bearer ${deviceToken}`));
}

async function finishAuthorization(flow: Awaited<ReturnType<typeof makeAuthorization>>) {
  await allowNextPoll(flow.sessionId);
  const response = await request("/oauth/poll", jsonInit({ sessionId: flow.sessionId }));
  expect(response.status).toBe(200);
  const redirect = new URL((await body(response)).redirect as string);
  expect(redirect.origin + redirect.pathname).toBe(REDIRECT);
  expect(redirect.searchParams.get("state")).toBe("state-123");
  const authorizationCode = redirect.searchParams.get("code");
  expect(authorizationCode).toBeTruthy();
  return authorizationCode!;
}

beforeAll(async () => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = viFetchPassthrough;
  db = new LocalD1() as unknown as D1Database;
  for (const file of migrations) {
    const sql = await readFile(file, "utf8");
    (db as unknown as LocalD1).exec(sql);
    const expectedTable = file.includes("voidnexus_auth") ? "voidnexus_auth_sessions"
      : file.includes("device_ids_and_pairing_codes") ? "oauth_device_pair_limits"
      : file.includes("oauth_device_requests") ? "oauth_device_request_limits"
      : file.includes("0001") ? "devices"
      : file.includes("0002") ? "device_webhooks"
      : file.includes("0003") || file.includes("0010") ? "device_action_requests"
      : file.includes("0004") ? "github_auth_sessions"
      : file.includes("0005") ? "oauth_clients"
      : file.includes("0006") ? "oauth_sessions"
      : file.includes("0007") ? "device_mcp_tokens"
      : file.includes("0009") ? "oauth_codes"
      : "oauth_rate_limits";
    const table = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1").bind(expectedTable).first<{ name: string }>();
    expect(table?.name).toBeTruthy();
  }
  env = { DB: db, PAIRING_SECRET, WHITELIST: "ABC234,BBBBBB,CCCCCC" };
  deviceOne = await pairDevice("ABC234", "Integration phone");
  deviceTwo = await pairDevice("BBBBBB", "Second phone");
  const legacyHash = await sha256Base64Url(LEGACY_TOKEN);
  const now = new Date().toISOString();
  await db.prepare("INSERT INTO device_mcp_tokens (token_hash, device_id, github_user_id, created_at, expires_at) VALUES (?1,?2,'',?3,?4)")
    .bind(legacyHash, deviceOne.internalId, now, new Date(Date.now() + 86400000).toISOString()).run();
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

function viFetchPassthrough(input: RequestInfo | URL, init?: RequestInit) {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (/^https:\/\/(?:api\.)?github\.com\//u.test(url)) githubOutboundCalls += 1;
  return originalFetch(input, init);
}

describe("OAuth against isolated SQLite D1 and Worker routes", () => {
  it("permanently rejects legacy GitHub PAT and Device Flow paths without issuing credentials or contacting GitHub", async () => {
    const beforeSessions = await db.prepare("SELECT COUNT(*) AS count FROM github_auth_sessions").first<{ count: number }>();
    const beforeTokens = await db.prepare("SELECT COUNT(*) AS count FROM device_mcp_tokens").first<{ count: number }>();
    const beforeOutboundCalls = githubOutboundCalls;
    for (const path of ["/v1/auth/github", "/v1/auth/github/device", "/v1/auth/github/pat", "/v1/auth/github/poll", "/v1/auth/github/unknown/nested"]) {
      const response = await request(path, jsonInit({ mode: "pair", githubPat: "legacy-token", pairingSecret: PAIRING_SECRET, label: "Legacy phone" }));
      expect(response.status).toBe(410);
      expect(await body(response)).toEqual({ error: "github_auth_disabled" });
    }
    expect(await db.prepare("SELECT COUNT(*) AS count FROM github_auth_sessions").first()).toEqual(beforeSessions);
    expect(await db.prepare("SELECT COUNT(*) AS count FROM device_mcp_tokens").first()).toEqual(beforeTokens);
    expect(githubOutboundCalls).toBe(beforeOutboundCalls);
  });

  it("runs DeviceID entry → numeric phone approval → one-time poll → PKCE token → /mcp", async () => {
    const flow = await makeAuthorization();
    const session = await db.prepare("SELECT pairing_code_hash, device_id, device_approved_at FROM oauth_sessions WHERE id = ?1")
      .bind(flow.sessionId).first<{ pairing_code_hash: string; device_id: string | null; device_approved_at: string | null }>();
    expect(session?.pairing_code_hash).toBe(await sha256Base64Url(`${PAIRING_SECRET}\u0000oauth-approval\u0000${flow.pairingCode}`));
    expect(session?.device_id).toBeNull();
    expect(session?.device_approved_at).toBeNull();

    const wrongDevice = await approveCode(flow.pairingCode, deviceTwo.deviceToken);
    expect(wrongDevice.status).toBe(410);
    expect(await body(wrongDevice)).toEqual({ error: "invalid_or_expired_code" });
    const wrongCode = await approveCode(flow.pairingCode === "000000" ? "000001" : "000000");
    expect(wrongCode.status).toBe(410);
    const approved = await approveCode(flow.pairingCode);
    expect(approved.status).toBe(200);
    expect(await body(approved)).toEqual({ ok: true, approved: true });
    const replay = await approveCode(flow.pairingCode);
    expect(replay.status).toBe(410);

    const code = await finishAuthorization(flow);
    const wrongResource = await request("/oauth/token", form({ grant_type: "authorization_code", client_id: flow.clientId, redirect_uri: REDIRECT, code, code_verifier: flow.verifier, resource: `${BASE}/other` }));
    expect(wrongResource.status).toBe(400);
    const wrongPkce = await request("/oauth/token", form({ grant_type: "authorization_code", client_id: flow.clientId, redirect_uri: REDIRECT, code, code_verifier: "x".repeat(64), resource: RESOURCE }));
    expect(wrongPkce.status).toBe(400);
    const tokenResponse = await request("/oauth/token", form({ grant_type: "authorization_code", client_id: flow.clientId, redirect_uri: REDIRECT, code, code_verifier: flow.verifier, resource: RESOURCE }));
    expect(tokenResponse.status).toBe(200);
    const token = await body(tokenResponse);
    expect(token.resource).toBe(RESOURCE);
    expect(token.token_type).toBe("Bearer");
    expect((await request("/oauth/token", form({ grant_type: "authorization_code", client_id: flow.clientId, redirect_uri: REDIRECT, code, code_verifier: flow.verifier, resource: RESOURCE }))).status).toBe(400);

    const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "integration", version: "1" } } });
    const mcp = await request("/mcp", { method: "POST", headers: { authorization: `Bearer ${token.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: init });
    expect(mcp.status).toBe(200);
    expect(await mcp.text()).toContain("CanaryMCP");
    const toolCall = await request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "get_device_status", arguments: {} } }),
    });
    expect(toolCall.status).toBe(200);
    expect(await body(toolCall)).toMatchObject({ result: { structuredContent: { device: "Integration phone" } } });

    const oauthToken = await db.prepare("SELECT device_id, github_user_id, resource, oauth_issued FROM device_mcp_tokens WHERE token_hash = ?1")
      .bind(await sha256Base64Url(token.access_token)).first();
    expect(oauthToken).toMatchObject({ device_id: deviceOne.internalId, github_user_id: "", resource: RESOURCE, oauth_issued: 1 });
    expect(await db.prepare("SELECT COUNT(*) AS count FROM oauth_codes").first()).toMatchObject({ count: 0 });
  });

  it("requires a valid allowlisted Base32 ID and enforces one-time code expiration", async () => {
    const denied = await request("/v1/pair", jsonInit({ deviceId: "DDDDDD", label: "Denied" }));
    expect(denied.status).toBe(403);
    expect(await body(denied)).toEqual({ error: "device_id_not_allowed" });
    const malformed = await request("/oauth/authorize", jsonInit({ clientId: "invalid", deviceId: "AAAAA0" }));
    expect(malformed.status).toBe(400);

    const flow = await makeAuthorization();
    await db.prepare("UPDATE oauth_sessions SET expires_at = ?1 WHERE id = ?2")
      .bind(new Date(Date.now() - 1000).toISOString(), flow.sessionId).run();
    const expired = await approveCode(flow.pairingCode);
    expect(expired.status).toBe(410);
    expect(await body(expired)).toEqual({ error: "invalid_or_expired_code" });
  });

  it("rejects legacy, missing, forged, write, wrong-resource, and expired MCP bearer tokens", async () => {
    const init = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "auth-test", version: "1" } } });
    const unauthorizedTokens = [undefined, "f".repeat(40), deviceOne.deviceToken, LEGACY_TOKEN];
    for (const token of unauthorizedTokens) {
      const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
      if (token) headers.authorization = `Bearer ${token}`;
      const response = await request("/mcp", { method: "POST", headers, body: init });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain("oauth-protected-resource");
    }

    const cases = [
      { token: "e".repeat(40), expires: new Date(Date.now() - 1000).toISOString(), resource: RESOURCE },
      { token: "r".repeat(40), expires: new Date(Date.now() + 60000).toISOString(), resource: `${BASE}/other` },
      { token: "n".repeat(40), expires: new Date(Date.now() + 60000).toISOString(), resource: null },
    ];
    for (const item of cases) {
      await db.prepare("INSERT INTO device_mcp_tokens (token_hash, device_id, github_user_id, created_at, expires_at, resource, oauth_issued) VALUES (?1,?2,'',?3,?4,?5,1)")
        .bind(await sha256Base64Url(item.token), deviceOne.internalId, new Date().toISOString(), item.expires, item.resource).run();
      const response = await request("/mcp", { method: "POST", headers: { authorization: `Bearer ${item.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: init });
      expect(response.status).toBe(401);
    }
  });

  it("preserves Android device APIs while removing GitHub identity as an authentication prerequisite", async () => {
    const capturedAt = new Date().toISOString();
    const write = await request("/v1/context", {
      method: "POST",
      headers: { authorization: `Bearer ${deviceOne.deviceToken}`, "content-type": "application/json" },
      body: JSON.stringify({ category: "battery", capturedAt, payload: { percent: 80, charging: true, status: "charging", capturedAt } }),
    });
    expect(write.status).toBe(202);
    const webhookStatus = await request("/v1/webhook", { headers: { authorization: `Bearer ${deviceOne.deviceToken}` } });
    expect(webhookStatus.status).toBe(200);
    expect(await body(webhookStatus)).toMatchObject({ configured: false, enabled: false, updatedAt: null });
    const legacyReadStatus = await request("/v1/webhook", { headers: { authorization: `Bearer ${LEGACY_TOKEN}` } });
    expect(legacyReadStatus.status).toBe(200);
    const read = await request("/v1/context", { headers: { authorization: `Bearer ${LEGACY_TOKEN}` } });
    expect(read.status).toBe(200);
    expect(await body(read)).toMatchObject({ snapshots: [{ category: "battery", payload: { percent: 80 } }] });
    const next = await request("/v1/device/actions/next", { headers: { authorization: `Bearer ${deviceOne.deviceToken}` } });
    expect(next.status).toBe(200);
    expect(await body(next)).toEqual({ request: null });
  });

  it("enforces browser Origin policy independently of OAuth token validity", async () => {
    const token = "z".repeat(40);
    await db.prepare("INSERT INTO device_mcp_tokens (token_hash, device_id, github_user_id, created_at, expires_at, resource, oauth_issued) VALUES (?1,?2,'',?3,?4,?5,1)")
      .bind(await sha256Base64Url(token), deviceOne.internalId, new Date().toISOString(), new Date(Date.now() + 60000).toISOString(), RESOURCE).run();
    const init = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "origin-test", version: "1" } } });
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
    const denied = await request("/mcp", { method: "POST", headers: { ...headers, origin: "https://evil.example" }, body: init });
    expect(denied.status).toBe(403);
    expect(await body(denied)).toEqual({ error: "forbidden_origin" });
    for (const origin of [BASE, "https://chatgpt.com"]) {
      expect((await request("/mcp", { method: "POST", headers: { ...headers, origin }, body: init })).status).toBe(200);
    }
    expect((await request("/mcp", { method: "POST", headers, body: init })).status).toBe(200);
    env.MCP_ALLOWED_ORIGINS = "https://trusted.example";
    expect((await request("/mcp", { method: "POST", headers: { ...headers, origin: "https://trusted.example" }, body: init })).status).toBe(200);
    env.MCP_ALLOWED_ORIGINS = undefined;
  });

  it("rotates the public DeviceID atomically and cancels outstanding authorizations", async () => {
    const pending = await makeAuthorization(deviceOne.deviceId);
    const collision = await request("/v1/device/id", jsonInit({ deviceId: deviceTwo.deviceId }, `Bearer ${deviceOne.deviceToken}`));
    expect(collision.status).toBe(409);
    const rotated = await request("/v1/device/id", jsonInit({ deviceId: "CCCCCC" }, `Bearer ${deviceOne.deviceToken}`));
    expect(rotated.status).toBe(200);
    expect(await body(rotated)).toEqual({ deviceId: "CCCCCC" });
    expect(await db.prepare("SELECT id FROM devices WHERE public_id = ?1").bind("ABC234").first()).toBeNull();
    expect(await db.prepare("SELECT id FROM devices WHERE public_id = ?1").bind("CCCCCC").first()).toMatchObject({ id: deviceOne.internalId });
    expect(await db.prepare("SELECT id FROM oauth_sessions WHERE id = ?1").bind(pending.sessionId).first()).toBeNull();
  });
});
