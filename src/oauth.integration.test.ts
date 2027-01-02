// @ts-ignore Node 24 built-in; the Worker tsconfig intentionally omits Node types.
import { DatabaseSync } from "node:sqlite";
// @ts-ignore Node 24 built-in; the Worker tsconfig intentionally omits Node types.
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "./index.js";
import { sha256Base64Url } from "./security.js";
import type { Env } from "./types.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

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
  "migrations/0011_voidnexus_oidc.sql",
];

type ProviderState = { tokenCalls: number; deviceCalls: number; accessToken: string; githubUserId: string; redirectModes: string[]; githubDeviceUnavailable?: boolean; oidc?: { privateKey: CryptoKey; jwk: JsonWebKey; issuer: string; subject: string; nonce?: string; mode?: "good" | "old_iat" | "bad_azp" | "bad_multi_azp" | "bad_nonce" | "bad_audience" | "missing_iat" | "future_iat" | "missing_exp" | "expired_exp" | "future_nbf" | "unknown_kid" | "bad_signature" | "bad_alg" | "token_redirect" | "jwks_redirect" | "oversized_token" | "oversized_jwks"; discovery?: Record<string, unknown>; tokenGate?: () => Promise<void>; tokenCalls: number; redirectModes: string[] } };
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
  await db.prepare("DELETE FROM oauth_rate_limits WHERE action = 'authorize'").run();
  const authorized = await worker.fetch(new Request(url), env);
  expect(authorized.status).toBe(200);
  const html = await authorized.text();
  expect(html).toContain("Start GitHub authorization");
  expect(html).toContain(`href="https://github.com/login/device" target="_blank"`);
  expect(html).toContain("Authorize with VoidNexus (OIDC)");
  expect(html).toContain("const statusEl=document.getElementById('status')");
  const sessionId = html.match(/const s=([^,;]+),poll/u)?.[1];
  expect(sessionId).toBeTruthy();
  return { clientId: registered.client_id as string, verifier, challenge, sessionId: JSON.parse(sessionId!) as string };
}

async function startGitHub(sessionId: string) {
  const response = await request("/oauth/github/start", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId }) });
  return { response, payload: await body(response) };
}

async function allowNextPoll(sessionId: string) {
  await db.prepare("UPDATE oauth_sessions SET next_poll_at = ?1 WHERE id = ?2").bind(new Date(Date.now() - 1000).toISOString(), sessionId).run();
}

beforeAll(async () => {
  originalFetch = globalThis.fetch;
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  provider = { tokenCalls: 0, deviceCalls: 0, accessToken: "github-access-token", githubUserId: GITHUB_ID, redirectModes: [], oidc: { privateKey, jwk: await exportJWK(publicKey), issuer: "https://oidc.test", subject: "voidnexus-user", tokenCalls: 0, redirectModes: [] } };
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (provider.oidc && url.startsWith(`${provider.oidc.issuer}/`)) provider.oidc.redirectModes.push(String(init?.redirect));
    if (provider.oidc && url === `${provider.oidc.issuer}/.well-known/openid-configuration`) return new Response(JSON.stringify({ issuer: provider.oidc.issuer, authorization_endpoint: `${provider.oidc.issuer}/authorize`, token_endpoint: `${provider.oidc.issuer}/token`, jwks_uri: `${provider.oidc.issuer}/jwks`, ...provider.oidc.discovery }), { status: 200 });
    if (provider.oidc && url === `${provider.oidc.issuer}/token`) {
      provider.oidc.tokenCalls++;
      if (provider.oidc.mode === "token_redirect") return new Response("redirect", { status: 302, headers: { location: "https://attacker.example/token" } });
      if (provider.oidc.tokenGate) await provider.oidc.tokenGate();
      const now = Math.floor(Date.now() / 1000); const iat = provider.oidc.mode === "old_iat" ? now - 601 : provider.oidc.mode === "future_iat" ? now + 60 : now;
      const params = new URLSearchParams(String(init?.body ?? "")); provider.oidc.nonce = params.get("nonce") ?? provider.oidc.nonce;
      const claims: Record<string, unknown> = { sub: provider.oidc.subject, nonce: provider.oidc.mode === "bad_nonce" ? "wrong-nonce" : provider.oidc.nonce };
      if (provider.oidc.mode === "bad_azp") claims.azp = "another-client";
      const audience = env.VOIDNEXUS_OIDC_CLIENT_ID ?? "voidnexus-client";
      const tokenAudience = provider.oidc.mode === "bad_multi_azp" ? [audience, "another-client"] : provider.oidc.mode === "bad_audience" ? "another-client" : audience;
      let jwt = new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: provider.oidc.mode === "unknown_kid" ? "unknown-rsa" : "mock-rsa" }).setIssuer(provider.oidc.issuer).setAudience(tokenAudience);
      if (provider.oidc.mode !== "missing_iat") jwt = jwt.setIssuedAt(iat);
      if (provider.oidc.mode !== "missing_exp") jwt = jwt.setExpirationTime(provider.oidc.mode === "expired_exp" ? now - 60 : now + 300);
      if (provider.oidc.mode === "future_nbf") jwt = jwt.setNotBefore(now + 60);
      let idToken = await jwt.sign(provider.oidc.privateKey);
      if (provider.oidc.mode === "bad_alg") { const [, payload, signature] = idToken.split("."); const header = btoa(JSON.stringify({ alg: "RS512", kid: "mock-rsa" })).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, ""); idToken = `${header}.${payload}.${signature}`; }
      if (provider.oidc.mode === "bad_signature") { const [header, payload, signature] = idToken.split("."); idToken = `${header}.${payload}.${signature!.startsWith("A") ? "B" : "A"}${signature!.slice(1)}`; }
      const tokenBody = JSON.stringify({ id_token: idToken, token_type: "Bearer", ...(provider.oidc.mode === "oversized_token" ? { padding: "x".repeat(70_000) } : {}) });
      return new Response(tokenBody, { status: 200 });
    }
    if (provider.oidc && url === `${provider.oidc.issuer}/jwks`) {
      if (provider.oidc.mode === "jwks_redirect") return new Response("redirect", { status: 302, headers: { location: "https://attacker.example/jwks" } });
      return new Response(JSON.stringify({ keys: [{ ...provider.oidc.jwk, kid: "mock-rsa", alg: "RS256", use: "sig", key_ops: ["verify"], ...(provider.oidc.mode === "oversized_jwks" ? { padding: "x".repeat(140_000) } : {}) }] }), { status: 200 });
    }
    if (["https://github.com/login/device/code", "https://github.com/login/oauth/access_token", "https://api.github.com/user"].includes(url)) provider.redirectModes.push(String(init?.redirect));
    if (url === "https://github.com/login/device/code") {
      provider.deviceCalls++;
      if (provider.githubDeviceUnavailable) return new Response(JSON.stringify({ error: "temporarily_unavailable" }), { status: 503 });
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
    const expectedTable = file.includes("0001") ? "devices" : file.includes("0002") ? "device_webhooks" : file.includes("0003") || file.includes("0010") ? "device_action_requests" : file.includes("0004") ? "github_auth_sessions" : file.includes("0005") ? "oauth_clients" : file.includes("0006") ? "oauth_sessions" : file.includes("0007") ? "device_mcp_tokens" : file.includes("0009") ? "oauth_codes" : "oauth_rate_limits";
    const table = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1").bind(expectedTable).first<{ name: string }>();
    expect(table?.name).toBeTruthy();
  }
  env = { DB: db, PAIRING_SECRET: "x".repeat(32), GITHUB_OAUTH_CLIENT_ID: "local-github-client", VOIDNEXUS_OIDC_ISSUER: provider.oidc!.issuer, VOIDNEXUS_OIDC_CLIENT_ID: "voidnexus-client", VOIDNEXUS_OIDC_REDIRECT_URI: `${BASE}/oauth/oidc/callback` };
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
    const github = await startGitHub(flow.sessionId);
    expect(github.response.status).toBe(200);
    expect(github.payload.userCode).toBe("ABCD-EFGH");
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
      expect((await startGitHub(flow.sessionId)).response.status).toBe(200);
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
      expect((await startGitHub(flow.sessionId)).response.status).toBe(200);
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
    expect((await startGitHub(flow.sessionId)).response.status).toBe(200);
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

  it("completes an OIDC-selected callback with a real RS256 mock provider and consumes state once", async () => {
    const githubTokenCallsBefore = provider.tokenCalls;
    const githubDeviceCallsBefore = provider.deviceCalls;
    const oidcRedirectStartIndex = provider.oidc!.redirectModes.length;
    const flow = await makeAuthorization();
    const started = await request(`/oauth/oidc/start?session_id=${encodeURIComponent(flow.sessionId)}`);
    expect(started.status).toBe(302);
    const location = new URL(started.headers.get("location")!);
    provider.oidc!.nonce = location.searchParams.get("nonce")!;
    const callbackUrl = `${BASE}/oauth/oidc/callback?${new URLSearchParams({ state: location.searchParams.get("state")!, code: "mock-code" })}`;
    const premature = await worker.fetch(new Request(callbackUrl), env);
    expect(premature.status).toBe(409);
    expect(await db.prepare("SELECT oidc_callback_consumed_at FROM oauth_sessions WHERE id = ?1").bind(flow.sessionId).first()).toEqual({ oidc_callback_consumed_at: null });
    expect((await request("/oauth/device-approve", { method: "POST", headers: { authorization: `Bearer ${WRITE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ sessionId: flow.sessionId }) })).status).toBe(200);
    await allowNextPoll(flow.sessionId);
    const waiting = await request("/oauth/poll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: flow.sessionId }) });
    expect(waiting.status).toBe(202);
    expect(await body(waiting)).toMatchObject({ status: "pending", reason: "voidnexus_required" });
    expect(await db.prepare("SELECT id FROM oauth_sessions WHERE id = ?1").bind(flow.sessionId).first()).toEqual({ id: flow.sessionId });
    await allowNextPoll(flow.sessionId);
    let signalTokenRequest!: () => void; let releaseTokenRequest!: () => void;
    const tokenRequestStarted = new Promise<void>((resolve) => { signalTokenRequest = resolve; });
    const tokenRequestGate = new Promise<void>((resolve) => { releaseTokenRequest = resolve; });
    provider.oidc!.tokenGate = async () => { signalTokenRequest(); await tokenRequestGate; };
    const callbackPromise = worker.fetch(new Request(callbackUrl), env);
    await tokenRequestStarted;
    const replay = await worker.fetch(new Request(callbackUrl), env);
    expect(replay.status).toBe(410);
    await allowNextPoll(flow.sessionId);
    const duringCallback = await request("/oauth/poll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: flow.sessionId }) });
    expect(duringCallback.status).toBe(202);
    expect(await body(duringCallback)).toMatchObject({ status: "pending", reason: "voidnexus_retry" });
    expect(await db.prepare("SELECT id FROM oauth_sessions WHERE id = ?1").bind(flow.sessionId).first()).toEqual({ id: flow.sessionId });
    releaseTokenRequest();
    const callback = await callbackPromise;
    provider.oidc!.tokenGate = undefined;
    expect(callback.status).toBe(200);
    await allowNextPoll(flow.sessionId);
    const polled = await body(await request("/oauth/poll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: flow.sessionId }) }));
    expect(polled.redirect).toMatch(/^https:\/\/client\.example\/callback\?/u);
    expect(provider.tokenCalls).toBe(githubTokenCallsBefore);
    expect(provider.deviceCalls).toBe(githubDeviceCallsBefore);
    expect(provider.oidc!.tokenCalls).toBeGreaterThan(0);
    expect(provider.oidc!.redirectModes.slice(oidcRedirectStartIndex).every((mode) => mode === "manual")).toBe(true);
    const boundDevice = await db.prepare("SELECT github_user_id, oidc_issuer, oidc_subject FROM devices WHERE id = 'device-1'").first();
    expect(boundDevice).toEqual({ github_user_id: GITHUB_ID, oidc_issuer: provider.oidc!.issuer, oidc_subject: provider.oidc!.subject });
    const code = new URL(polled.redirect).searchParams.get("code")!;
    const tokenResponse = await request("/oauth/token", form({ grant_type: "authorization_code", client_id: flow.clientId, redirect_uri: REDIRECT, code, code_verifier: flow.verifier, resource: RESOURCE }));
    expect(tokenResponse.status).toBe(200);
    const token = await body(tokenResponse);
    const storedToken = await db.prepare("SELECT device_id, oidc_issuer, oidc_subject, resource, oauth_issued FROM device_mcp_tokens WHERE token_hash = ?1").bind(await sha256Base64Url(token.access_token)).first();
    expect(storedToken).toEqual({ device_id: "device-1", oidc_issuer: provider.oidc!.issuer, oidc_subject: provider.oidc!.subject, resource: RESOURCE, oauth_issued: 1 });
    const call = await request("/mcp", { method: "POST", headers: { authorization: `Bearer ${token.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 91, method: "tools/call", params: { name: "get_device_status", arguments: {} } }) });
    expect(call.status).toBe(200);
    expect(await body(call)).toMatchObject({ result: { structuredContent: { device: "Integration phone" } } });
  });

  it("rejects malformed OIDC azp/aud/nonce/time/signature/kid/algorithm and provider responses", async () => {
    await db.prepare("UPDATE devices SET oidc_issuer = NULL, oidc_subject = NULL WHERE id = 'device-1'").run();
    const cases: Array<{ mode: NonNullable<ProviderState["oidc"]>["mode"]; status: number }> = [
      { mode: "bad_azp", status: 401 }, { mode: "bad_multi_azp", status: 401 }, { mode: "bad_audience", status: 401 },
      { mode: "bad_nonce", status: 401 }, { mode: "old_iat", status: 401 }, { mode: "missing_iat", status: 401 },
      { mode: "future_iat", status: 401 }, { mode: "missing_exp", status: 401 }, { mode: "expired_exp", status: 401 },
      { mode: "future_nbf", status: 401 }, { mode: "unknown_kid", status: 401 }, { mode: "bad_signature", status: 401 },
      { mode: "bad_alg", status: 401 }, { mode: "token_redirect", status: 502 }, { mode: "jwks_redirect", status: 401 },
      { mode: "oversized_token", status: 502 }, { mode: "oversized_jwks", status: 401 },
    ];
    for (const { mode, status } of cases) {
      const flow = await makeAuthorization();
      const started = await request(`/oauth/oidc/start?session_id=${encodeURIComponent(flow.sessionId)}`);
      expect(started.status).toBe(302);
      const location = new URL(started.headers.get("location")!);
      provider.oidc!.nonce = location.searchParams.get("nonce")!;
      provider.oidc!.mode = mode;
      await request("/oauth/device-approve", { method: "POST", headers: { authorization: `Bearer ${WRITE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ sessionId: flow.sessionId }) });
      const callback = await worker.fetch(new Request(`${BASE}/oauth/oidc/callback?state=${encodeURIComponent(location.searchParams.get("state")!)}&code=${mode}`), env);
      expect(callback.status, mode).toBe(status);
      expect(await db.prepare("SELECT oidc_issuer, oidc_subject FROM devices WHERE id = 'device-1'").first()).toEqual({ oidc_issuer: null, oidc_subject: null });
      await db.prepare("DELETE FROM oauth_sessions WHERE id = ?1").bind(flow.sessionId).run();
    }
    provider.oidc!.mode = "good";
  }, 30_000);

  it("rejects OIDC discovery with HTTP/cross-origin endpoints or issuer drift", async () => {
    const hostileMetadata = [
      { authorization_endpoint: "https://attacker.example/authorize" },
      { token_endpoint: "https://attacker.example/token" },
      { jwks_uri: "https://attacker.example/jwks" },
      { token_endpoint: "http://oidc.test/token" },
      { issuer: "https://different-issuer.example" },
    ];
    for (const metadata of hostileMetadata) {
      const flow = await makeAuthorization();
      provider.oidc!.discovery = metadata;
      const before = provider.oidc!.tokenCalls;
      const rejected = await request(`/oauth/oidc/start?session_id=${encodeURIComponent(flow.sessionId)}`);
      expect(rejected.status, JSON.stringify(metadata)).toBe(503);
      expect(await body(rejected)).toEqual({ error: "voidnexus_oidc_provider_unavailable" });
      expect(provider.oidc!.tokenCalls).toBe(before);
      await db.prepare("DELETE FROM oauth_sessions WHERE id = ?1").bind(flow.sessionId).run();
    }
    provider.oidc!.discovery = undefined;
  });

  it("keeps VoidNexus available when GitHub Device Flow is unavailable", async () => {
    provider.githubDeviceUnavailable = true;
    const flow = await makeAuthorization();
    const github = await startGitHub(flow.sessionId);
    expect(github.response.status).toBe(502);
    const oidc = await request(`/oauth/oidc/start?session_id=${encodeURIComponent(flow.sessionId)}`);
    expect(oidc.status).toBe(302);
    provider.githubDeviceUnavailable = false;
    await db.prepare("DELETE FROM oauth_sessions WHERE id = ?1").bind(flow.sessionId).run();
  });

  it("allows OIDC retry or GitHub switch after an OIDC callback fails", async () => {
    await db.prepare("UPDATE devices SET oidc_issuer = NULL, oidc_subject = NULL WHERE id = 'device-1'").run();
    const flow = await makeAuthorization();
    const firstStart = await request(`/oauth/oidc/start?session_id=${encodeURIComponent(flow.sessionId)}`);
    const firstLocation = new URL(firstStart.headers.get("location")!);
    provider.oidc!.nonce = firstLocation.searchParams.get("nonce")!;
    provider.oidc!.mode = "bad_signature";
    await request("/oauth/device-approve", { method: "POST", headers: { authorization: `Bearer ${WRITE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ sessionId: flow.sessionId }) });
    const failed = await worker.fetch(new Request(`${BASE}/oauth/oidc/callback?${new URLSearchParams({ state: firstLocation.searchParams.get("state")!, code: "bad-signature" })}`), env);
    expect(failed.status).toBe(401);
    expect(await db.prepare("SELECT oidc_issuer, oidc_subject FROM devices WHERE id = 'device-1'").first()).toEqual({ oidc_issuer: null, oidc_subject: null });
    await allowNextPoll(flow.sessionId);
    expect(await body(await request("/oauth/poll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: flow.sessionId }) }))).toMatchObject({ status: "pending", reason: "voidnexus_retry" });

    const retry = await request(`/oauth/oidc/start?session_id=${encodeURIComponent(flow.sessionId)}`);
    expect(retry.status).toBe(302);
    const retryLocation = new URL(retry.headers.get("location")!);
    expect(retryLocation.searchParams.get("state")).not.toBe(firstLocation.searchParams.get("state"));
    const github = await startGitHub(flow.sessionId);
    expect(github.response.status).toBe(200);
    expect(await db.prepare("SELECT oauth_identity_provider, oidc_state_hash, oidc_subject FROM oauth_sessions WHERE id = ?1").bind(flow.sessionId).first()).toEqual({ oauth_identity_provider: "github", oidc_state_hash: null, oidc_subject: null });
    const replay = await worker.fetch(new Request(`${BASE}/oauth/oidc/callback?${new URLSearchParams({ state: firstLocation.searchParams.get("state")!, code: "bad-signature" })}`), env);
    expect(replay.status).toBe(410);
    await db.prepare("DELETE FROM oauth_sessions WHERE id = ?1").bind(flow.sessionId).run();
    provider.oidc!.mode = "good";
  });

  it("preserves GitHub-only OAuth tokens after OIDC binding and rejects mismatched OIDC tokens", async () => {
    const deviceId = "compat-device"; const now = new Date().toISOString(); const expires = new Date(Date.now() + 60_000).toISOString();
    await db.prepare("INSERT INTO devices (id, label, write_token_hash, read_token_hash, created_at, last_seen_at, github_user_id, github_login, oidc_issuer, oidc_subject) VALUES (?1,?2,?3,?4,?5,?5,?6,?7,?8,?9)")
      .bind(deviceId, "OIDC compatibility device", await sha256Base64Url("compat-write"), await sha256Base64Url("compat-read"), now, GITHUB_ID, "local-owner", provider.oidc!.issuer, "compat-subject").run();
    const cases = [
      { token: "g".repeat(40), issuer: null, subject: null, expected: 200 },
      { token: "s".repeat(40), issuer: provider.oidc!.issuer, subject: "different-subject", expected: 401 },
      { token: "i".repeat(40), issuer: "https://other-issuer.example", subject: "compat-subject", expected: 401 },
      { token: "p".repeat(40), issuer: null, subject: "compat-subject", expected: 401 },
    ];
    for (const item of cases) {
      await db.prepare("INSERT INTO device_mcp_tokens (token_hash, device_id, github_user_id, created_at, expires_at, resource, oauth_issued, oidc_issuer, oidc_subject) VALUES (?1,?2,?3,?4,?5,?6,1,?7,?8)")
        .bind(await sha256Base64Url(item.token), deviceId, GITHUB_ID, now, expires, RESOURCE, item.issuer, item.subject).run();
      const response = await request("/mcp", { method: "POST", headers: { authorization: `Bearer ${item.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 92, method: "tools/call", params: { name: "get_device_status", arguments: {} } }) });
      expect(response.status).toBe(item.expected);
    }
    await db.prepare("DELETE FROM devices WHERE id = ?1").bind(deviceId).run();
  });

  it("rejects binding an OIDC identity already assigned to another device", async () => {
    await db.prepare("UPDATE devices SET oidc_issuer = ?1, oidc_subject = ?2 WHERE id = 'device-1'").bind(provider.oidc!.issuer, provider.oidc!.subject).run();
    const flow = await makeAuthorization();
    const started = await request(`/oauth/oidc/start?session_id=${encodeURIComponent(flow.sessionId)}`);
    const location = new URL(started.headers.get("location")!);
    provider.oidc!.nonce = location.searchParams.get("nonce")!;
    await request("/oauth/device-approve", { method: "POST", headers: { authorization: `Bearer ${OTHER_WRITE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ sessionId: flow.sessionId }) });
    const callback = await worker.fetch(new Request(`${BASE}/oauth/oidc/callback?${new URLSearchParams({ state: location.searchParams.get("state")!, code: "cross-device" })}`), env);
    expect(callback.status).toBe(403);
    expect(await db.prepare("SELECT oidc_issuer, oidc_subject FROM devices WHERE id = 'device-2'").first()).toEqual({ oidc_issuer: null, oidc_subject: null });
    await db.prepare("DELETE FROM oauth_sessions WHERE id = ?1").bind(flow.sessionId).run();
  });
});
