// @ts-ignore Node 24 built-in; the Worker tsconfig intentionally omits Node types.
import { DatabaseSync } from "node:sqlite";
// @ts-ignore Node 24 built-in; the Worker tsconfig intentionally omits Node types.
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "./index.js";
import { sha256Base64Url } from "./security.js";
import type { Env } from "./types.js";

const BASE = "https://canarymcp.test";
const RESOURCE = `${BASE}/mcp`;
const REDIRECT = "https://client.example/callback";
const GITHUB_ID = "424242";
const OTHER_GITHUB_ID = "987654321";
const WRITE_TOKEN = "w".repeat(40);
const OTHER_WRITE_TOKEN = "x".repeat(40);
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
];

type ProviderState = { tokenCalls: number; deviceCalls: number; accessToken: string; githubUserId: string; redirectModes: string[] };
let db: D1Database;
let env: Env;
let provider: ProviderState;
let originalFetch: typeof globalThis.fetch;

class LocalD1 {
  private readonly sqlite = new DatabaseSync(":memory:");
  exec(sql: string) { this.sqlite.exec(sql); }
  prepare(sql: string) {
    const statement = this.sqlite.prepare(sql);
    let values: unknown[] = [];
    const api = {
      bind: (...args: unknown[]) => { values = args; return api; },
      run: async () => { try { const result = statement.run(...values as any[]); return { success: true, meta: { changes: Number(result.changes ?? 0) } }; } catch (error) { console.error("local D1 run", sql, error); throw error; } },
      first: async <T>() => statement.get(...values as any[]) as T | null,
      all: async <T>() => ({ results: statement.all(...values as any[]) as T[] }),
    };
    return api;
  }
  async batch(statements: Array<{ run: () => Promise<any> }>) { return Promise.all(statements.map((statement) => statement.run())); }
}

async function body(response: Response): Promise<Record<string, any>> {
  return await response.json() as Record<string, any>;
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  return worker.fetch(new Request(`${BASE}${path}`, init), env);
}

function form(values: Record<string, string>): RequestInit {
  return { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(values) };
}

async function createPkce() {
  const verifier = "v".repeat(64);
  return { verifier, challenge: await sha256Base64Url(verifier) };
}

async function makeAuthorization() {
  const registration = await request("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [REDIRECT] }),
  });
  expect(registration.status, await registration.clone().text()).toBe(201);
  const registered = await body(registration);
  expect(registered.client_id).toMatch(/^[A-Za-z0-9._~-]{8,128}$/u);
  const { verifier, challenge } = await createPkce();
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
  const authorized = await worker.fetch(new Request(url), env);
  expect(authorized.status).toBe(200);
  const html = await authorized.text();
  expect(html).toContain(`href="https://github.com/login/device" target="_blank"`);
  expect(html).toContain("const statusEl=document.getElementById('status')");
  const sessionId = html.match(/const s=([^,;]+),poll/u)?.[1];
  expect(sessionId).toBeTruthy();
  return { clientId: registered.client_id as string, verifier, challenge, sessionId: JSON.parse(sessionId!) as string };
}

async function allowNextPoll(sessionId: string) {
  await db.prepare("UPDATE oauth_sessions SET next_poll_at = ?1 WHERE id = ?2").bind(new Date(Date.now() - 1000).toISOString(), sessionId).run();
}

beforeAll(async () => {
  originalFetch = globalThis.fetch;
  provider = { tokenCalls: 0, deviceCalls: 0, accessToken: "github-access-token", githubUserId: GITHUB_ID, redirectModes: [] };
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (["https://github.com/login/device/code", "https://github.com/login/oauth/access_token", "https://api.github.com/user"].includes(url)) provider.redirectModes.push(String(init?.redirect));
    if (url === "https://github.com/login/device/code") {
      provider.deviceCalls++;
      return new Response(JSON.stringify({ device_code: "device-code-local", user_code: "ABCD-EFGH", expires_in: 900, interval: 5 }), { status: 200 });
    }
    if (url === "https://github.com/login/oauth/access_token") {
      provider.tokenCalls++;
      return new Response(JSON.stringify({ access_token: provider.accessToken, token_type: "bearer" }), { status: 200 });
    }
    if (url === "https://api.github.com/user") {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${provider.accessToken}`);
      return new Response(JSON.stringify({ id: Number(provider.githubUserId), login: provider.githubUserId === GITHUB_ID ? "local-owner" : "another-user" }), { status: 200 });
    }
    return originalFetch(input, init);
  }) as typeof globalThis.fetch;

  db = new LocalD1() as unknown as D1Database;
  for (const file of migrations) {
    const sql = await readFile(file, "utf8");
    (db as unknown as LocalD1).exec(sql);
    const expectedTable = file.includes("0011") ? "voidnexus_auth_sessions" : file.includes("0001") ? "devices" : file.includes("0002") ? "device_webhooks" : file.includes("0003") || file.includes("0010") ? "device_action_requests" : file.includes("0004") ? "github_auth_sessions" : file.includes("0005") ? "oauth_clients" : file.includes("0006") ? "oauth_sessions" : file.includes("0007") ? "device_mcp_tokens" : file.includes("0009") ? "oauth_codes" : "oauth_rate_limits";
    const table = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1").bind(expectedTable).first<{ name: string }>();
    expect(table?.name).toBeTruthy();
  }
  env = { DB: db, PAIRING_SECRET: "x".repeat(32), GITHUB_OAUTH_CLIENT_ID: "local-github-client" };
  const writeHash = await sha256Base64Url(WRITE_TOKEN);
  const legacyHash = await sha256Base64Url(LEGACY_TOKEN);
  const now = new Date().toISOString();
  await db.prepare("INSERT INTO devices (id, label, write_token_hash, read_token_hash, created_at, last_seen_at, github_user_id, github_login) VALUES (?1,?2,?3,?4,?5,?5,?6,?7)").bind("device-1", "Integration phone", writeHash, legacyHash, now, GITHUB_ID, "local-owner").run();
  await db.prepare("INSERT INTO device_mcp_tokens (token_hash, device_id, github_user_id, created_at, expires_at) VALUES (?1,?2,?3,?4,?5)").bind(legacyHash, "device-1", GITHUB_ID, now, new Date(Date.now() + 86400000).toISOString()).run();
  const otherWriteHash = await sha256Base64Url(OTHER_WRITE_TOKEN);
  await db.prepare("INSERT INTO devices (id, label, write_token_hash, read_token_hash, created_at, last_seen_at, github_user_id, github_login) VALUES (?1,?2,?3,?4,?5,?5,?6,?7)").bind("device-2", "Other account phone", otherWriteHash, await sha256Base64Url("other-legacy-token"), now, OTHER_GITHUB_ID, "another-user").run();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
});

describe("OAuth against isolated Miniflare D1", () => {
  it("runs registration → GitHub device authorization → phone approval → concurrent poll → PKCE token → MCP", async () => {
    const flow = await makeAuthorization();
    await allowNextPoll(flow.sessionId);
    const waiting = await body(await request("/oauth/poll", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: flow.sessionId }),
    }));
    expect(waiting.status).toBe("pending");
    expect(waiting.retryAfterSeconds).toBeGreaterThanOrEqual(5);
    const approved = await request("/oauth/device-approve", {
      method: "POST",
      headers: { authorization: `Bearer ${WRITE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId: flow.sessionId }),
    });
    expect(approved.status).toBe(200);
    await allowNextPoll(flow.sessionId);

    const polls = await Promise.all([1, 2].map(() => request("/oauth/poll", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: flow.sessionId }),
    })));
    const pollBodies = await Promise.all(polls.map(body));
    expect(pollBodies.filter((p) => typeof p.redirect === "string")).toHaveLength(1);
    expect(pollBodies.filter((p) => p.status === "pending")).toHaveLength(1);
    expect(provider.tokenCalls).toBe(1);
    expect(provider.redirectModes).toEqual(["manual", "manual", "manual"]);
    const redirect = pollBodies.find((p) => p.redirect)?.redirect as string;
    const code = new URL(redirect).searchParams.get("code");
    expect(new URL(redirect).searchParams.get("state")).toBe("state-123");
    expect(code).toBeTruthy();

    const wrongResource = await request("/oauth/token", form({ grant_type: "authorization_code", client_id: flow.clientId, redirect_uri: REDIRECT, code: code!, code_verifier: flow.verifier, resource: `${BASE}/other` }));
    expect(wrongResource.status).toBe(400);
    const wrongPkce = await request("/oauth/token", form({ grant_type: "authorization_code", client_id: flow.clientId, redirect_uri: REDIRECT, code: code!, code_verifier: "x".repeat(64), resource: RESOURCE }));
    expect(wrongPkce.status).toBe(400);
    const tokenResponse = await request("/oauth/token", form({ grant_type: "authorization_code", client_id: flow.clientId, redirect_uri: REDIRECT, code: code!, code_verifier: flow.verifier, resource: RESOURCE }));
    expect(tokenResponse.status).toBe(200);
    const token = await body(tokenResponse);
    expect(token.resource).toBe(RESOURCE);

    const replay = await request("/oauth/token", form({ grant_type: "authorization_code", client_id: flow.clientId, redirect_uri: REDIRECT, code: code!, code_verifier: flow.verifier, resource: RESOURCE }));
    expect(replay.status).toBe(400);

    const mcp = await request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "integration", version: "1" } } }),
    });
    expect(mcp.status).toBe(200);
    expect(await mcp.text()).toContain("CanaryMCP");

    const toolCall = await request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "get_device_status", arguments: {} } }),
    });
    expect(toolCall.status).toBe(200);
    expect(await body(toolCall)).toMatchObject({ result: { structuredContent: { device: "Integration phone" } } });

    const codeCount = await db.prepare("SELECT COUNT(*) AS count FROM oauth_codes").first<{ count: number }>();
    const oauthToken = await db.prepare("SELECT resource, oauth_issued FROM device_mcp_tokens WHERE token_hash = ?1").bind(await sha256Base64Url(token.access_token)).first<{ resource: string; oauth_issued: number }>();
    expect(codeCount?.count).toBe(0);
    expect(oauthToken).toEqual({ resource: RESOURCE, oauth_issued: 1 });
  });

  it("issues a Remote MCP token for another GitHub account on that account's own device", async () => {
    const previousUserId = provider.githubUserId;
    provider.githubUserId = OTHER_GITHUB_ID;
    try {
      const flow = await makeAuthorization();
      const approved = await request("/oauth/device-approve", {
        method: "POST",
        headers: { authorization: `Bearer ${OTHER_WRITE_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ sessionId: flow.sessionId }),
      });
      expect(approved.status).toBe(200);
      await allowNextPoll(flow.sessionId);
      const poll = await body(await request("/oauth/poll", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: flow.sessionId }),
      }));
      const code = new URL(poll.redirect).searchParams.get("code")!;
      const response = await request("/oauth/token", form({ grant_type: "authorization_code", client_id: flow.clientId, redirect_uri: REDIRECT, code, code_verifier: flow.verifier, resource: RESOURCE }));
      expect(response.status).toBe(200);
      const token = await body(response);
      const stored = await db.prepare("SELECT device_id, github_user_id FROM device_mcp_tokens WHERE token_hash = ?1").bind(await sha256Base64Url(token.access_token)).first<{ device_id: string; github_user_id: string }>();
      expect(stored).toEqual({ device_id: "device-2", github_user_id: OTHER_GITHUB_ID });
    } finally {
      provider.githubUserId = previousUserId;
    }
  });

  it("rejects a GitHub OAuth identity that differs from the phone-approved device owner", async () => {
    const previousUserId = provider.githubUserId;
    provider.githubUserId = GITHUB_ID;
    try {
      const flow = await makeAuthorization();
      const approved = await request("/oauth/device-approve", {
        method: "POST",
        headers: { authorization: `Bearer ${OTHER_WRITE_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ sessionId: flow.sessionId }),
      });
      expect(approved.status).toBe(200);
      await allowNextPoll(flow.sessionId);
      const response = await request("/oauth/poll", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: flow.sessionId }),
      });
      expect(response.status).toBe(403);
      expect(await body(response)).toEqual({ error: "github_device_identity_mismatch" });
    } finally {
      provider.githubUserId = previousUserId;
    }
  });

  it("rejects legacy non-OAuth tokens and rejects an OAuth token on another resource", async () => {
    const legacy = await request("/mcp", {
      method: "POST", headers: { authorization: `Bearer ${LEGACY_TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "legacy", version: "1" } } }),
    });
    expect(legacy.status).toBe(401);
    expect(legacy.headers.get("www-authenticate")).toContain("oauth-protected-resource");
    const flow = await makeAuthorization();
    await request("/oauth/device-approve", { method: "POST", headers: { authorization: `Bearer ${WRITE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ sessionId: flow.sessionId }) });
    await allowNextPoll(flow.sessionId);
    const polled = await body(await request("/oauth/poll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: flow.sessionId }) }));
    const code = new URL(polled.redirect).searchParams.get("code")!;
    const token = await body(await request("/oauth/token", form({ grant_type: "authorization_code", client_id: flow.clientId, redirect_uri: REDIRECT, code, code_verifier: flow.verifier, resource: RESOURCE })));
    const mismatch = await worker.fetch(new Request("https://other-resource.example/mcp", { method: "POST", headers: { authorization: `Bearer ${token.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize", params: {} }) }), env);
    expect(mismatch.status).toBe(401);
    expect(await db.prepare("SELECT oauth_issued FROM device_mcp_tokens WHERE token_hash = ?1").bind(await sha256Base64Url(LEGACY_TOKEN)).first<{ oauth_issued: number }>()).toEqual({ oauth_issued: 0 });
  });

  it("rejects missing, forged, write, and legacy bearer tokens for protected tools/call", async () => {
    const call = JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "request_screen_read", arguments: {} } });
    const before = await db.prepare("SELECT COUNT(*) AS count FROM device_action_requests").first<{ count: number }>();
    for (const token of [undefined, "f".repeat(40), WRITE_TOKEN, LEGACY_TOKEN]) {
      const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
      if (token) headers.authorization = `Bearer ${token}`;
      const response = await request("/mcp", { method: "POST", headers, body: call });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain("oauth-protected-resource");
    }
    const after = await db.prepare("SELECT COUNT(*) AS count FROM device_action_requests").first<{ count: number }>();
    expect(after).toEqual(before);
  });

  it("rejects expired, wrong-resource, unbound, and wrong-owner OAuth tokens", async () => {
    const cases = [
      { token: "e".repeat(40), expires: new Date(Date.now() - 1000).toISOString(), resource: RESOURCE, owner: GITHUB_ID },
      { token: "r".repeat(40), expires: new Date(Date.now() + 60000).toISOString(), resource: `${BASE}/other`, owner: GITHUB_ID },
      { token: "n".repeat(40), expires: new Date(Date.now() + 60000).toISOString(), resource: null, owner: GITHUB_ID },
      { token: "o".repeat(40), expires: new Date(Date.now() + 60000).toISOString(), resource: RESOURCE, owner: OTHER_GITHUB_ID },
    ];
    for (const item of cases) {
      await db.prepare("INSERT INTO device_mcp_tokens (token_hash, device_id, github_user_id, created_at, expires_at, resource, oauth_issued) VALUES (?1,?2,?3,?4,?5,?6,1)")
        .bind(await sha256Base64Url(item.token), "device-1", item.owner, new Date().toISOString(), item.expires, item.resource).run();
      const response = await request("/mcp", { method: "POST", headers: { authorization: `Bearer ${item.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "get_device_status", arguments: {} } }) });
      expect(response.status).toBe(401);
    }
  });

  it("preserves Android write API and legacy /v1 read API behavior", async () => {
    const capturedAt = new Date().toISOString();
    const write = await request("/v1/context", { method: "POST", headers: { authorization: `Bearer ${WRITE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ category: "battery", capturedAt, payload: { percent: 80, charging: true, status: "charging", capturedAt } }) });
    expect(write.status).toBe(202);
    const read = await request("/v1/context", { headers: { authorization: `Bearer ${LEGACY_TOKEN}` } });
    expect(read.status).toBe(200);
    expect(await body(read)).toMatchObject({ snapshots: [{ category: "battery", payload: { percent: 80 } }] });
    const actions = await request("/v1/device/actions/next", { headers: { authorization: `Bearer ${WRITE_TOKEN}` } });
    expect(actions.status).toBe(200);
    expect(await body(actions)).toEqual({ request: null });
    const pairing = await request("/v1/pair", { method: "POST" });
    expect(pairing.status).toBe(410);
  });

  it("queues new phone actions and filters device polling without granting permission", async () => {
    const queuedResponse = await request("/v1/actions", {
      method: "POST",
      headers: { authorization: `Bearer ${LEGACY_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "file.read", args: {} }),
    });
    expect(queuedResponse.status).toBe(202);
    const queued = await body(queuedResponse);

    const filteredOut = await request("/v1/device/actions/next?actions=camera.capture", {
      headers: { authorization: `Bearer ${WRITE_TOKEN}` },
    });
    expect(await body(filteredOut)).toEqual({ request: null });

    const invalidFilter = await request("/v1/device/actions/next?actions=not.allowed", {
      headers: { authorization: `Bearer ${WRITE_TOKEN}` },
    });
    expect(invalidFilter.status).toBe(400);

    const fetched = await request("/v1/device/actions/next?actions=file.read,code.run", {
      headers: { authorization: `Bearer ${WRITE_TOKEN}` },
    });
    expect(await body(fetched)).toMatchObject({ request: { requestId: queued.requestId, action: "file.read", args: {} } });

    const denied = await request(`/v1/device/actions/${queued.requestId}/result`, {
      method: "POST",
      headers: { authorization: `Bearer ${WRITE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ status: "denied" }),
    });
    expect(denied.status).toBe(200);
    expect(await body(denied)).toEqual({ ok: true, status: "denied" });
  });

  it("enforces browser Origin allowlist independently of OAuth authentication", async () => {
    const init = JSON.stringify({ jsonrpc: "2.0", id: 4, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "origin-test", version: "1" } } });
    const oauthToken = "z".repeat(40);
    await db.prepare("INSERT INTO device_mcp_tokens (token_hash, device_id, github_user_id, created_at, expires_at, resource, oauth_issued) VALUES (?1,?2,?3,?4,?5,?6,1)").bind(await sha256Base64Url(oauthToken), "device-1", GITHUB_ID, new Date().toISOString(), new Date(Date.now() + 60000).toISOString(), RESOURCE).run();
    const headers = { authorization: `Bearer ${oauthToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
    const denied = await request("/mcp", { method: "POST", headers: { ...headers, origin: "https://evil.example" }, body: init });
    expect(denied.status).toBe(403);
    expect(await body(denied)).toEqual({ error: "forbidden_origin" });
    const sameOrigin = await request("/mcp", { method: "POST", headers: { ...headers, origin: BASE }, body: init });
    expect(sameOrigin.status).toBe(200);
    const chatgpt = await request("/mcp", { method: "POST", headers: { ...headers, origin: "https://chatgpt.com" }, body: init });
    expect(chatgpt.status).toBe(200);
    const originless = await request("/mcp", { method: "POST", headers, body: init });
    expect(originless.status).toBe(200);
    const legacy = await request("/mcp", { method: "POST", headers: { ...headers, authorization: `Bearer ${LEGACY_TOKEN}`, origin: "https://chatgpt.com" }, body: init });
    expect(legacy.status).toBe(401);
    env.MCP_ALLOWED_ORIGINS = "https://trusted.example";
    const configured = await request("/mcp", { method: "POST", headers: { ...headers, origin: "https://trusted.example" }, body: init });
    expect(configured.status).toBe(200);
    env.MCP_ALLOWED_ORIGINS = undefined;
  });

  it("returns a terminal error for an expired OAuth poll session", async () => {
    const flow = await makeAuthorization();
    await db.prepare("UPDATE oauth_sessions SET expires_at = ?1 WHERE id = ?2").bind(new Date(Date.now() - 1000).toISOString(), flow.sessionId).run();
    const expired = await request("/oauth/poll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: flow.sessionId }) });
    expect(expired.status).toBe(410);
    expect(await body(expired)).toEqual({ error: "session_expired" });
  });
});
