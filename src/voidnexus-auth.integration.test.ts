// @ts-ignore Node 24 built-in; the Worker tsconfig intentionally omits Node types.
import { DatabaseSync } from "node:sqlite";
// @ts-ignore Node 24 built-in; the Worker tsconfig intentionally omits Node types.
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "./index.js";
import { sha256Base64Url } from "./security.js";
import type { Env } from "./types.js";

const BASE = "https://canarymcp.test";
const ISSUER = "https://account.boomdee.dpdns.org/api/auth";
const HEALTH = "https://account.boomdee.dpdns.org/api/health";
const CLIENT_ID = "canary-test-client";
const CLIENT_SECRET = "client secret / unicode ü";
const PAIRING_SECRET = "test-pairing-secret-with-more-than-32-bytes";
const DEVICE_TOKEN_1 = "device-write-token-1-0123456789abcdef";
const DEVICE_TOKEN_2 = "device-write-token-2-0123456789abcdef";
const OWNER_1 = "424242";
const OWNER_2 = "987654321";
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

type SqlValues = unknown[];
type BatchStatement = { run: () => Promise<{ success: boolean; meta: { changes: number } }> };

class LocalD1 {
  private readonly sqlite = new DatabaseSync(":memory:");
  private batchTail: Promise<void> = Promise.resolve();
  beforeRun: ((sql: string) => void) | null = null;

  exec(sql: string) { this.sqlite.exec(sql); }
  close() { this.sqlite.close(); }

  prepare(sql: string) {
    const statement = this.sqlite.prepare(sql);
    let values: SqlValues = [];
    const api = {
      bind: (...args: unknown[]) => { values = args; return api; },
      run: async () => {
        if (this.beforeRun) this.beforeRun(sql);
        const result = statement.run(...values as any[]);
        return { success: true, meta: { changes: Number(result.changes ?? 0) } };
      },
      first: async <T>() => statement.get(...values as any[]) as T | null,
      all: async <T>() => ({ results: statement.all(...values as any[]) as T[] }),
    };
    return api;
  }

  async batch(statements: BatchStatement[]) {
    let release!: () => void;
    const previous = this.batchTail;
    this.batchTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      this.sqlite.exec("BEGIN IMMEDIATE");
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    } finally {
      release();
    }
  }
}

let db: D1Database;
let localDb: LocalD1;
let env: Env;
let originalFetch: typeof globalThis.fetch;
type TestAlg = "RS256" | "EdDSA";
type TestJwk = JsonWebKey & { kid: string; alg: string; use: string };
let signingKeys = new Map<string, CryptoKey>();
let publicJwks = new Map<string, TestJwk>();
let jwksKeys: unknown[] = [];
let activeAlgorithm: TestAlg = "EdDSA";
let activeKid = "ed-key-1";
let githubUserId = OWNER_1;
let oidcIdentity = { sub: "void-subject-one", email: "shared@example.test", name: "VoidID User" };
let tokenClaimsOverride: Record<string, unknown> = {};
let tokenHeaderOverride: Record<string, unknown> = {};
let omitTokenSignature = false;
let healthStatus = 200;
let healthRedirect = false;
let discoveryOverride: Record<string, unknown> | null = null;
let tokenBasicHeader = "";
let tokenForm: URLSearchParams | null = null;
let observedRedirectModes: string[] = [];
let observedUrls: string[] = [];

function jsonResponse(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
}

function b64url(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

async function makeIdToken(nonce: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: activeAlgorithm, kid: activeKid, ...tokenHeaderOverride })));
  tokenHeaderOverride = {};
  const claims = {
    iss: ISSUER,
    sub: oidcIdentity.sub,
    aud: CLIENT_ID,
    iat: now,
    exp: now + 300,
    nonce,
    email: oidcIdentity.email,
    name: oidcIdentity.name,
    ...tokenClaimsOverride,
  };
  tokenClaimsOverride = {};
  const payload = b64url(new TextEncoder().encode(JSON.stringify(claims)));
  const input = new TextEncoder().encode(`${header}.${payload}`);
  const signingKey = signingKeys.get(activeKid);
  if (!signingKey) throw new Error(`No test signing key for ${activeKid}`);
  const signature = activeAlgorithm === "RS256"
    ? await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, signingKey, input)
    : await crypto.subtle.sign({ name: "Ed25519" }, signingKey, input);
  const signaturePart = omitTokenSignature ? "" : b64url(new Uint8Array(signature));
  omitTokenSignature = false;
  return `${header}.${payload}.${signaturePart}`;
}

function request(path: string, init?: RequestInit): Promise<Response> {
  return worker.fetch(new Request(`${BASE}${path}`, init), env);
}

function post(path: string, body: Record<string, unknown>, token?: string): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  };
}

async function addDevice(id: string, token: string, owner: string, login: string): Promise<void> {
  const now = new Date().toISOString();
  await db.prepare(
    "INSERT INTO devices (id, label, write_token_hash, read_token_hash, created_at, last_seen_at, github_user_id, github_login) VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6, ?7)",
  ).bind(id, `Test ${id}`, await sha256Base64Url(token), await sha256Base64Url(`legacy-${id}-token-123456789`), now, owner, login).run();
}

async function startLink(token: string, pat: string) {
  const reauth = await request("/v1/auth/github/reauth", post("/v1/auth/github/reauth", { githubPat: pat }, token));
  const reauthBody = await reauth.json() as { reauthToken?: string };
  if (reauth.status !== 201 || !reauthBody.reauthToken) throw new Error(`reauth failed (${reauth.status})`);
  const started = await request("/v1/auth/voidnexus/link/start", post("/v1/auth/voidnexus/link/start", { reauthToken: reauthBody.reauthToken }, token));
  return { reauthToken: reauthBody.reauthToken, response: started, body: await started.json() as { sessionId?: string; authorizationUrl?: string } };
}

async function finishOidc(authorizationUrl: string, sessionId: string) {
  const auth = new URL(authorizationUrl);
  const state = auth.searchParams.get("state")!;
  const nonce = auth.searchParams.get("nonce")!;
  currentNonce = nonce;
  const callback = new URL(`${BASE}/v1/auth/voidnexus/callback`);
  callback.searchParams.set("state", state);
  callback.searchParams.set("code", "authorization-code-123456");
  const response = await worker.fetch(new Request(callback), env);
  const page = await response.text();
  return {
    response,
    page,
    status: await request(`/v1/auth/voidnexus/status?sessionId=${encodeURIComponent(sessionId)}`),
    nonce,
    challenge: auth.searchParams.get("code_challenge"),
  };
}

async function runTokenFlow(): Promise<{ callbackStatus: number; authStatus: string }> {
  const started = await startLink(DEVICE_TOKEN_1, "github_pat_owner_one_1234567890");
  if (started.response.status !== 201 || !started.body.sessionId || !started.body.authorizationUrl) {
    throw new Error(`OIDC start failed (${started.response.status})`);
  }
  const flow = await finishOidc(started.body.authorizationUrl, started.body.sessionId);
  const status = await flow.status.json() as { status: string };
  return { callbackStatus: flow.response.status, authStatus: status.status };
}

async function confirmLink(sessionId: string, token: string, confirmed = true) {
  return request("/v1/auth/voidnexus/link/confirm", post("/v1/auth/voidnexus/link/confirm", { sessionId, confirmed }, token));
}

async function expectTokenFlow(authenticated: boolean): Promise<void> {
  const result = await runTokenFlow();
  expect(result).toEqual(authenticated
    ? { callbackStatus: 200, authStatus: "authenticated" }
    : { callbackStatus: 400, authStatus: "error" });
}

beforeAll(async () => {
  originalFetch = globalThis.fetch;
  const edPair = await crypto.subtle.generateKey({ name: "Ed25519" } as AlgorithmIdentifier, true, ["sign", "verify"]) as CryptoKeyPair;
  const edJwk = { ...await crypto.subtle.exportKey("jwk", edPair.publicKey), kid: "ed-key-1", alg: "EdDSA", use: "sig" } as TestJwk;
  const rsaPair = await crypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256",
  }, true, ["sign", "verify"]) as CryptoKeyPair;
  const rsaJwk = { ...await crypto.subtle.exportKey("jwk", rsaPair.publicKey), kid: "rsa-key-1", alg: "RS256", use: "sig" } as TestJwk;
  signingKeys = new Map([["ed-key-1", edPair.privateKey], ["rsa-key-1", rsaPair.privateKey]]);
  publicJwks = new Map([[edJwk.kid, edJwk], [rsaJwk.kid, rsaJwk]]);
  jwksKeys = [edJwk, rsaJwk];

  localDb = new LocalD1();
  db = localDb as unknown as D1Database;
  for (const file of migrations) localDb.exec(await readFile(file, "utf8"));
  env = {
    DB: db,
    PAIRING_SECRET,
    VOIDNEXUS_ISSUER: ISSUER,
    VOIDNEXUS_HEALTH_URL: HEALTH,
    VOIDNEXUS_CLIENT_ID: CLIENT_ID,
    VOIDNEXUS_CLIENT_SECRET: CLIENT_SECRET,
    VOIDNEXUS_REDIRECT_URI: `${BASE}/v1/auth/voidnexus/callback`,
  } as Env;
  await addDevice("device-one", DEVICE_TOKEN_1, OWNER_1, "owner-one");
  await addDevice("device-two", DEVICE_TOKEN_2, OWNER_2, "owner-two");

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    observedUrls.push(url);
    observedRedirectModes.push(String(init?.redirect));
    if (url === HEALTH) {
      if (healthRedirect) return new Response(null, { status: 302, headers: { location: "https://evil.example/health" } });
      return jsonResponse({ ok: true, service: "VoidNexus", identity: "VoidID" }, healthStatus);
    }
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      const metadata = {
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/oauth2/authorize`,
        token_endpoint: `${ISSUER}/oauth2/token`,
        userinfo_endpoint: `${ISSUER}/oauth2/userinfo`,
        jwks_uri: `${ISSUER}/jwks`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
        id_token_signing_alg_values_supported: ["RS256", "EdDSA"],
      };
      return jsonResponse(discoveryOverride ? { ...metadata, ...discoveryOverride } : metadata);
    }
    if (url === "https://api.github.com/user") {
      return jsonResponse({ id: Number(githubUserId), login: githubUserId === OWNER_1 ? "owner-one" : githubUserId === OWNER_2 ? "owner-two" : "other" });
    }
    if (url === `${ISSUER}/oauth2/token`) {
      tokenBasicHeader = new Headers(init?.headers).get("authorization") ?? "";
      tokenForm = new URLSearchParams(String(init?.body ?? ""));
      const idToken = await makeIdToken(tokenForm.get("code_verifier") ? currentNonce : "");
      return jsonResponse({ access_token: "oidc-access-token-abcdefghijklmnopqrstuvwxyz", id_token: idToken });
    }
    if (url === `${ISSUER}/jwks`) return jsonResponse({ keys: jwksKeys });
    if (url === `${ISSUER}/oauth2/userinfo`) return jsonResponse({ sub: oidcIdentity.sub, name: oidcIdentity.name, email: oidcIdentity.email });
    throw new Error(`Unexpected outbound fetch: ${url}`);
  }) as typeof globalThis.fetch;
});

let currentNonce = "";

afterAll(() => {
  globalThis.fetch = originalFetch;
  localDb.close();
});

describe("VoidNexus integration and compatibility", () => {
  it("exposes the provider only when configured and reachable, without relying on CORS", async () => {
    const response = await request("/v1/auth/providers");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(await response.json()).toMatchObject({ providers: [{ id: "voidnexus", issuer: ISSUER, clientId: CLIENT_ID }] });
    expect(observedRedirectModes.every((mode) => mode === "manual")).toBe(true);

    const originalClientId = env.VOIDNEXUS_CLIENT_ID;
    env.VOIDNEXUS_CLIENT_ID = "";
    expect(await (await request("/v1/auth/providers")).json()).toEqual({ providers: [] });
    env.VOIDNEXUS_CLIENT_ID = originalClientId;

    healthStatus = 503;
    expect(await (await request("/v1/auth/providers")).json()).toEqual({ providers: [] });
    healthStatus = 200;
    healthRedirect = true;
    expect(await (await request("/v1/auth/providers")).json()).toEqual({ providers: [] });
    healthRedirect = false;

    discoveryOverride = { issuer: `${ISSUER}-wrong` };
    expect(await (await request("/v1/auth/providers")).json()).toEqual({ providers: [] });
    discoveryOverride = null;
  });

  it("requires the original GitHub owner to reauthenticate and consumes the proof once under concurrency", async () => {
    githubUserId = OWNER_2;
    const mismatch = await request("/v1/auth/github/reauth", post("/v1/auth/github/reauth", { githubPat: "github_pat_other_account_1234567890" }, DEVICE_TOKEN_1));
    expect(mismatch.status).toBe(403);
    expect(await mismatch.json()).toEqual({ error: "github_identity_mismatch" });

    githubUserId = OWNER_1;
    const reauth = await request("/v1/auth/github/reauth", post("/v1/auth/github/reauth", { githubPat: "github_pat_owner_one_1234567890" }, DEVICE_TOKEN_1));
    expect(reauth.status).toBe(201);
    const { reauthToken } = await reauth.json() as { reauthToken: string };
    const body = { reauthToken };
    const attempts = await Promise.all([
      request("/v1/auth/voidnexus/link/start", post("/v1/auth/voidnexus/link/start", body, DEVICE_TOKEN_1)),
      request("/v1/auth/voidnexus/link/start", post("/v1/auth/voidnexus/link/start", body, DEVICE_TOKEN_1)),
    ]);
    expect(attempts.map((item) => item.status).sort()).toEqual([201, 401]);
    const success = attempts.find((item) => item.status === 201)!;
    const started = await success.json() as { sessionId: string; authorizationUrl: string };
    expect(started.authorizationUrl).toContain(`${ISSUER}/oauth2/authorize?`);
    expect(new URL(started.authorizationUrl).searchParams.get("code_challenge_method")).toBe("S256");
    expect(await db.prepare("SELECT COUNT(*) AS count FROM github_reauth_proofs").first<{ count: number }>()).toEqual({ count: 0 });
    expect(await db.prepare("SELECT COUNT(*) AS count FROM voidnexus_auth_sessions WHERE id = ?1").bind(started.sessionId).first<{ count: number }>()).toEqual({ count: 1 });
    expect(tokenBasicHeader).toBe("");
  });

  it("verifies state, PKCE, nonce, and signature before requiring explicit owner-link confirmation", async () => {
    oidcIdentity = { sub: "void-subject-one", email: "shared@example.test", name: "VoidID User" };
    const started = await startLink(DEVICE_TOKEN_1, "github_pat_owner_one_1234567890");
    expect(started.response.status).toBe(201);
    const sessionId = started.body.sessionId!;
    const flow = await finishOidc(started.body.authorizationUrl!, sessionId);
    expect(flow.response.status).toBe(200);
    expect(flow.page).toContain("VoidID verified");
    const status = await flow.status.json() as Record<string, any>;
    expect(status).toMatchObject({ status: "authenticated", identity: { sub: oidcIdentity.sub, email: oidcIdentity.email }, githubUser: { id: OWNER_1 } });
    currentNonce = flow.nonce;
    expect(tokenBasicHeader.startsWith("Basic ")).toBe(true);
    expect(atob(tokenBasicHeader.slice("Basic ".length))).toBe("canary-test-client:client+secret+%2F+unicode+%C3%BC");
    expect(tokenForm?.get("code_verifier")).toBeTruthy();
    expect(await db.prepare("SELECT COUNT(*) AS count FROM voidnexus_identity_links").first<{ count: number }>()).toEqual({ count: 0 });

    const canceled = await confirmLink(sessionId, DEVICE_TOKEN_1, false);
    expect(canceled.status).toBe(200);
    expect(await db.prepare("SELECT COUNT(*) AS count FROM voidnexus_identity_links").first<{ count: number }>()).toEqual({ count: 0 });
  });

  it("rejects the wrong device and fails closed when the confirmed session changes before INSERT", async () => {
    oidcIdentity = { sub: "toctou-subject", email: "shared@example.test", name: "TOCTOU" };
    githubUserId = OWNER_1;
    const started = await startLink(DEVICE_TOKEN_1, "github_pat_owner_one_1234567890");
    const flow = await finishOidc(started.body.authorizationUrl!, started.body.sessionId!);
    expect(flow.response.status).toBe(200);

    expect((await confirmLink(started.body.sessionId!, DEVICE_TOKEN_2, true)).status).toBe(410);

    let mutated = false;
    localDb.beforeRun = (sql) => {
      if (!mutated && sql.includes("INSERT OR IGNORE INTO voidnexus_identity_links")) {
        mutated = true;
        localDb.exec("UPDATE voidnexus_auth_sessions SET github_user_id = '987654321' WHERE id = '" + started.body.sessionId + "'");
      }
    };
    const denied = await confirmLink(started.body.sessionId!, DEVICE_TOKEN_1, true);
    localDb.beforeRun = null;
    expect(denied.status).toBe(409);
    expect(mutated).toBe(true);
    expect(await db.prepare("SELECT COUNT(*) AS count FROM voidnexus_identity_links WHERE subject = ?1").bind("toctou-subject").first<{ count: number }>()).toEqual({ count: 0 });
  });

  it("links by issuer and subject, not email, and rejects an owner conflict", async () => {
    const now = new Date().toISOString();
    await db.prepare("INSERT INTO voidnexus_identity_links (issuer, subject, github_user_id, github_login, linked_at, linked_by_device_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .bind(ISSUER, "void-subject-owned-by-two", OWNER_2, "owner-two", now, "device-two").run();

    oidcIdentity = { sub: "void-subject-owned-by-two", email: "shared@example.test", name: "Same Email" };
    const conflict = await startLink(DEVICE_TOKEN_1, "github_pat_owner_one_1234567890");
    const conflictFlow = await finishOidc(conflict.body.authorizationUrl!, conflict.body.sessionId!);
    currentNonce = conflictFlow.nonce;
    expect(conflictFlow.response.status).toBe(200);
    const denied = await confirmLink(conflict.body.sessionId!, DEVICE_TOKEN_1, true);
    expect(denied.status).toBe(409);
    expect(await db.prepare("SELECT github_user_id FROM voidnexus_identity_links WHERE issuer = ?1 AND subject = ?2").bind(ISSUER, "void-subject-owned-by-two").first<{ github_user_id: string }>()).toEqual({ github_user_id: OWNER_2 });

    oidcIdentity = { sub: "void-subject-owned-by-one", email: "shared@example.test", name: "Same Email" };
    const firstOwner = await startLink(DEVICE_TOKEN_1, "github_pat_owner_one_1234567890");
    const firstOwnerFlow = await finishOidc(firstOwner.body.authorizationUrl!, firstOwner.body.sessionId!);
    expect(firstOwnerFlow.response.status).toBe(200);
    expect((await confirmLink(firstOwner.body.sessionId!, DEVICE_TOKEN_1, true)).status).toBe(200);
    expect((await confirmLink(firstOwner.body.sessionId!, DEVICE_TOKEN_1, true)).status).toBe(410);

    githubUserId = OWNER_2;
    oidcIdentity = { sub: "different-subject-same-email", email: "shared@example.test", name: "Same Email" };
    const independent = await startLink(DEVICE_TOKEN_2, "github_pat_owner_two_1234567890");
    const independentFlow = await finishOidc(independent.body.authorizationUrl!, independent.body.sessionId!);
    expect(independentFlow.response.status).toBe(200);
    expect((await independentFlow.status.json() as Record<string, any>).status).toBe("authenticated");
    expect((await confirmLink(independent.body.sessionId!, DEVICE_TOKEN_2, true)).status).toBe(200);
    const linked = await db.prepare("SELECT subject, github_user_id FROM voidnexus_identity_links WHERE issuer = ?1 ORDER BY subject").bind(ISSUER).all<{ subject: string; github_user_id: string }>();
    expect(linked.results).toEqual([
      { subject: "different-subject-same-email", github_user_id: OWNER_2 },
      { subject: "void-subject-owned-by-one", github_user_id: OWNER_1 },
      { subject: "void-subject-owned-by-two", github_user_id: OWNER_2 },
    ]);
  });

  it("atomically consumes a pair confirmation so parallel requests issue one device token", async () => {
    const now = new Date().toISOString();
    await db.prepare("INSERT INTO voidnexus_identity_links (issuer, subject, github_user_id, github_login, linked_at, linked_by_device_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .bind(ISSUER, "already-linked-subject", OWNER_1, "owner-one", now, "device-one").run();
    oidcIdentity = { sub: "already-linked-subject", email: "shared@example.test", name: "Owner One" };
    const startedResponse = await request("/v1/auth/voidnexus/pair/start", post("/v1/auth/voidnexus/pair/start", { pairingSecret: PAIRING_SECRET, label: "New Android" }));
    expect(startedResponse.status).toBe(201);
    const started = await startedResponse.json() as { sessionId: string; authorizationUrl: string };
    const flow = await finishOidc(started.authorizationUrl, started.sessionId);
    currentNonce = flow.nonce;
    const failedSession = await db.prepare("SELECT status, oidc_subject FROM voidnexus_auth_sessions WHERE id = ?1").bind(started.sessionId).first<{ status: string; oidc_subject: string | null }>();
    expect(flow.response.status, `${flow.page} session=${JSON.stringify(failedSession)} urls=${JSON.stringify(observedUrls)}`).toBe(200);
    expect(await flow.status.json()).toMatchObject({ status: "authenticated", githubUser: { id: OWNER_1 } });

    const confirmBody = { sessionId: started.sessionId, pairingSecret: PAIRING_SECRET, confirmed: true };
    const confirmations = await Promise.all([
      request("/v1/auth/voidnexus/pair/confirm", post("/v1/auth/voidnexus/pair/confirm", confirmBody)),
      request("/v1/auth/voidnexus/pair/confirm", post("/v1/auth/voidnexus/pair/confirm", confirmBody)),
    ]);
    expect(confirmations.map((item) => item.status).sort()).toEqual([201, 410]);
    const issued = await confirmations.find((item) => item.status === 201)!.json() as { deviceId: string; deviceToken: string; githubUser: { id: string } };
    expect(issued.deviceToken).toMatch(/^[A-Za-z0-9_-]{32,128}$/u);
    expect(issued.githubUser.id).toBe(OWNER_1);
    expect(await db.prepare("SELECT COUNT(*) AS count FROM devices WHERE id = ?1").bind(issued.deviceId).first<{ count: number }>()).toEqual({ count: 1 });
  });

  it("verifies only advertised RS256/EdDSA keys and fails closed across JWKS rotations", async () => {
    githubUserId = OWNER_1;
    oidcIdentity = { sub: "algorithm-compatibility-subject", email: "shared@example.test", name: "Algorithm Test" };
    discoveryOverride = null;
    jwksKeys = [publicJwks.get("ed-key-1"), publicJwks.get("rsa-key-1")];

    activeAlgorithm = "EdDSA";
    activeKid = "ed-key-1";
    await expectTokenFlow(true);

    activeAlgorithm = "RS256";
    activeKid = "rsa-key-1";
    await expectTokenFlow(true);

    // VoidNexus' public JWKS omits optional use/key_ops; the key type and fixed verifier still bind usage.
    const { use: _edUse, ...edJwkWithoutUse } = publicJwks.get("ed-key-1")!;
    const { use: _rsaUse, ...rsaJwkWithoutUse } = publicJwks.get("rsa-key-1")!;
    jwksKeys = [edJwkWithoutUse, rsaJwkWithoutUse];
    activeAlgorithm = "EdDSA";
    activeKid = "ed-key-1";
    await expectTokenFlow(true);
    activeAlgorithm = "RS256";
    activeKid = "rsa-key-1";
    await expectTokenFlow(true);

    const rotatedPair = await crypto.subtle.generateKey({
      name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256",
    }, true, ["sign", "verify"]) as CryptoKeyPair;
    const rotatedJwk = { ...await crypto.subtle.exportKey("jwk", rotatedPair.publicKey), kid: "rsa-key-2", alg: "RS256", use: "sig" } as TestJwk;
    signingKeys.set(rotatedJwk.kid, rotatedPair.privateKey);
    publicJwks.set(rotatedJwk.kid, rotatedJwk);
    activeKid = rotatedJwk.kid;
    jwksKeys = [publicJwks.get("rsa-key-1"), rotatedJwk];
    await expectTokenFlow(true);

    // Once the old key leaves the issuer's current JWKS, its signed token is no longer trusted.
    activeKid = "rsa-key-1";
    jwksKeys = [rotatedJwk];
    await expectTokenFlow(false);

    // A valid signature with an unrecognized kid, duplicate kid, wrong kty, or conflicting JWK alg fails closed.
    activeKid = "rsa-key-2";
    jwksKeys = [rotatedJwk];
    tokenHeaderOverride = { kid: "unknown-rsa-key" };
    await expectTokenFlow(false);
    jwksKeys = [rotatedJwk, { ...rotatedJwk }];
    await expectTokenFlow(false);
    jwksKeys = [{ ...publicJwks.get("ed-key-1")!, kid: "rsa-key-2" }];
    await expectTokenFlow(false);
    jwksKeys = [{ ...rotatedJwk, alg: "EdDSA" }];
    await expectTokenFlow(false);
    jwksKeys = [{ ...rotatedJwk, use: "enc" }];
    await expectTokenFlow(false);
    jwksKeys = [{ ...rotatedJwk, key_ops: ["verify", "sign"] }];
    await expectTokenFlow(false);
    jwksKeys = [{ ...rotatedJwk, key_ops: "verify" }];
    await expectTokenFlow(false);

    // Header values cannot select another verifier or inject a key/critical extension.
    jwksKeys = [rotatedJwk];
    omitTokenSignature = true;
    await expectTokenFlow(false);
    for (const alg of ["none", "HS256", "PS256", "rs256"]) {
      tokenHeaderOverride = { alg };
      await expectTokenFlow(false);
    }
    tokenHeaderOverride = { jwk: rotatedJwk };
    await expectTokenFlow(false);
    tokenHeaderOverride = { crit: ["b64"] };
    await expectTokenFlow(false);

    // The header algorithm must also be declared by the fixed issuer's discovery document.
    discoveryOverride = { id_token_signing_alg_values_supported: ["EdDSA"] };
    await expectTokenFlow(false);
    activeAlgorithm = "EdDSA";
    activeKid = "ed-key-1";
    jwksKeys = [edJwkWithoutUse];
    await expectTokenFlow(true);
    discoveryOverride = { id_token_signing_alg_values_supported: ["none", "HS256"] };
    expect(await (await request("/v1/auth/providers")).json()).toEqual({ providers: [] });
    discoveryOverride = null;
  });
});
