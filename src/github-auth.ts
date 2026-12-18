import { constantTimeSecretMatch, createBearerToken, sha256Base64Url } from "./security.js";
import type { Env } from "./types.js";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store, private",
  "x-content-type-options": "nosniff",
};
const SESSION_TTL_SECONDS = 15 * 60;
const MCP_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const MAX_STARTS_PER_IP_WINDOW = 8;
const IP_WINDOW_SECONDS = 15 * 60;
const GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_USER_URL = "https://api.github.com/user";
const GITHUB_VERIFICATION_URI = "https://github.com/login/device";
const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

interface GitHubAuthSession {
  id: string;
  purpose: "pair" | "claim" | "mcp";
  device_code_encrypted: string;
  device_id: string | null;
  device_label: string | null;
  created_at: string;
  expires_at: string;
  next_poll_at: string;
  interval_seconds: number;
}

interface GitHubProfile {
  id: number;
  login: string;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

async function readJsonBounded(request: Request, maxBytes: number): Promise<unknown> {
  const declaredLength = Number(request.headers.get("content-length") ?? 0);
  if (declaredLength > maxBytes || !request.body) throw new Error("invalid_body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel();
      throw new Error("body_too_large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function onlyKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function validUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}

function authConfigured(env: Env): boolean {
  return Boolean(
    env.GITHUB_OAUTH_CLIENT_ID?.trim() &&
    env.PAIRING_SECRET && env.PAIRING_SECRET.length >= 32,
  );
}

function patAuthConfigured(env: Env): boolean {
  return Boolean(env.PAIRING_SECRET && env.PAIRING_SECRET.length >= 32);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function base64UrlToBytes(value: string): Uint8Array {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function deviceCodeKey(pairingSecret: string, usage: KeyUsage[]): Promise<CryptoKey> {
  const material = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`canarymcp:github-device-code:v1:${pairingSecret}`),
  );
  const raw = Uint8Array.from(new Uint8Array(material)).buffer as ArrayBuffer;
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, usage);
}

async function encryptDeviceCode(value: string, pairingSecret: string, sessionId: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = new TextEncoder().encode(`canarymcp:github-session:v1:${sessionId}`);
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData },
    await deviceCodeKey(pairingSecret, ["encrypt"]),
    new TextEncoder().encode(value),
  );
  const combined = new Uint8Array(iv.length + encrypted.byteLength);
  combined.set(iv);
  combined.set(new Uint8Array(encrypted), iv.length);
  return `v1.${bytesToBase64Url(combined)}`;
}

async function decryptDeviceCode(value: string, pairingSecret: string, sessionId: string): Promise<string> {
  if (!value.startsWith("v1.")) throw new Error("invalid_github_session");
  const combined = base64UrlToBytes(value.slice(3));
  if (combined.length < 29) throw new Error("invalid_github_session");
  const iv = combined.slice(0, 12);
  const ciphertext = combined.slice(12);
  const additionalData = new TextEncoder().encode(`canarymcp:github-session:v1:${sessionId}`);
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData },
    await deviceCodeKey(pairingSecret, ["decrypt"]),
    ciphertext,
  );
  return new TextDecoder().decode(decrypted);
}

async function applyStartRateLimit(request: Request, env: Env): Promise<boolean> {
  const sourceIp = request.headers.get("cf-connecting-ip")?.slice(0, 128) || "local-development";
  const ipHash = await sha256Base64Url(`${env.PAIRING_SECRET}\u0000${sourceIp}`);
  const bucketStart = Math.floor(Date.now() / (IP_WINDOW_SECONDS * 1000)) * IP_WINDOW_SECONDS;
  const row = await env.DB.prepare(
    `INSERT INTO github_auth_rate_limits (ip_hash, bucket_start, request_count)
     VALUES (?1, ?2, 1)
     ON CONFLICT(ip_hash, bucket_start) DO UPDATE SET request_count = request_count + 1
     WHERE request_count < ?3
     RETURNING request_count`,
  ).bind(ipHash, bucketStart, MAX_STARTS_PER_IP_WINDOW).first<{ request_count: number }>();
  return row !== null;
}

async function requestGitHubDeviceCode(clientId: string): Promise<{
  deviceCode: string;
  userCode: string;
  expiresIn: number;
  interval: number;
}> {
  const response = await fetch(GITHUB_DEVICE_CODE_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "user-agent": "CanaryMCP",
    },
    body: JSON.stringify({ client_id: clientId, scope: "read:user" }),
    redirect: "manual",
    signal: AbortSignal.timeout(8_000),
  });
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok || !isObject(data) || typeof data.device_code !== "string" || data.device_code.length < 20 || data.device_code.length > 256 || typeof data.user_code !== "string" || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/u.test(data.user_code)) {
    const error = isObject(data) && typeof data.error === "string" ? data.error : "";
    throw new Error(error === "device_flow_disabled" ? "github_device_flow_disabled" : "github_provider_unavailable");
  }
  const expiresIn = Number.isInteger(data.expires_in) ? Math.min(1800, Math.max(60, Number(data.expires_in))) : SESSION_TTL_SECONDS;
  const interval = Number.isInteger(data.interval) ? Math.min(60, Math.max(5, Number(data.interval))) : 5;
  return { deviceCode: data.device_code, userCode: data.user_code, expiresIn, interval };
}

async function reservePoll(env: Env, sessionId: string, now: Date, intervalSeconds: number): Promise<GitHubAuthSession | null> {
  const nowText = now.toISOString();
  return env.DB.prepare(
    `UPDATE github_auth_sessions
     SET next_poll_at = ?1
     WHERE id = ?2 AND expires_at > ?3 AND next_poll_at <= ?3
     RETURNING id, purpose, device_code_encrypted, device_id, device_label, created_at, expires_at, next_poll_at, interval_seconds`,
  ).bind(new Date(now.getTime() + intervalSeconds * 1000).toISOString(), sessionId, nowText).first<GitHubAuthSession>();
}

async function deleteSession(env: Env, sessionId: string): Promise<void> {
  await env.DB.prepare("DELETE FROM github_auth_sessions WHERE id = ?1").bind(sessionId).run();
}

async function pollGitHubForAccessToken(clientId: string, deviceCode: string): Promise<
  | { kind: "pending" }
  | { kind: "slow_down"; interval?: number }
  | { kind: "authorized"; accessToken: string }
  | { kind: "error"; code: string }
> {
  let response: Response;
  let data: unknown;
  try {
    response = await fetch(GITHUB_TOKEN_URL, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": "CanaryMCP",
      },
      body: JSON.stringify({
        client_id: clientId,
        device_code: deviceCode,
        grant_type: DEVICE_GRANT_TYPE,
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
    });
    data = await response.json().catch(() => null);
  } catch {
    return { kind: "error", code: "github_provider_unavailable" };
  }
  if (!isObject(data)) return { kind: "error", code: "github_provider_unavailable" };
  if (data.error === "authorization_pending") return { kind: "pending" };
  if (data.error === "slow_down") return { kind: "slow_down", interval: Number.isInteger(data.interval) ? Number(data.interval) : undefined };
  if (typeof data.error === "string") return { kind: "error", code: data.error };
  if (!response.ok || typeof data.access_token !== "string" || data.access_token.length < 20 || data.access_token.length > 1024 || /[\u0000-\u0020\u007f]/u.test(data.access_token)) {
    return { kind: "error", code: "github_provider_unavailable" };
  }
  return { kind: "authorized", accessToken: data.access_token };
}

async function verifyGitHubProfile(accessToken: string): Promise<GitHubProfile | null> {
  try {
    const response = await fetch(GITHUB_USER_URL, {
      method: "GET",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${accessToken}`,
        "user-agent": "CanaryMCP",
        "x-github-api-version": "2022-11-28",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return null;
    const data: unknown = await response.json();
    if (!isObject(data) || !Number.isSafeInteger(data.id) || Number(data.id) <= 0 || typeof data.login !== "string" || !/^[A-Za-z0-9-]{1,39}$/u.test(data.login)) return null;
    return { id: Number(data.id), login: data.login };
  } catch {
    return null;
  }
}

export type GitHubPatVerification =
  | { kind: "verified"; profile: GitHubProfile }
  | { kind: "invalid" }
  | { kind: "unavailable" };

export async function verifyGitHubPat(accessToken: string): Promise<GitHubPatVerification> {
  try {
    const response = await fetch(GITHUB_USER_URL, {
      method: "GET",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${accessToken}`,
        "user-agent": "CanaryMCP",
        "x-github-api-version": "2022-11-28",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
    });
    if (response.status === 401 || response.status === 403) return { kind: "invalid" };
    if (!response.ok) return { kind: "unavailable" };
    const data: unknown = await response.json();
    if (!isObject(data) || !Number.isSafeInteger(data.id) || Number(data.id) <= 0 || typeof data.login !== "string" || !/^[A-Za-z0-9-]{1,39}$/u.test(data.login)) {
      return { kind: "unavailable" };
    }
    return { kind: "verified", profile: { id: Number(data.id), login: data.login } };
  } catch {
    return { kind: "unavailable" };
  }
}

function providerErrorResponse(error: unknown): Response {
  const code = error instanceof Error ? error.message : "";
  if (code === "github_device_flow_disabled") return json({ error: code }, 503);
  return json({ error: "github_provider_unavailable" }, 502);
}

async function createGitHubSession(request: Request, env: Env): Promise<Response> {
  if (!authConfigured(env)) return json({ error: "github_auth_not_configured" }, 503);
  if (!await applyStartRateLimit(request, env)) return json({ error: "rate_limited", retryAfterSeconds: IP_WINDOW_SECONDS }, 429);
  let input: unknown;
  try {
    input = await readJsonBounded(request, 4 * 1024);
  } catch (error) {
    return json({ error: error instanceof Error && error.message === "body_too_large" ? "body_too_large" : "invalid_json" }, 400);
  }
  if (!isObject(input) || typeof input.mode !== "string") return json({ error: "invalid_request" }, 400);

  let purpose: GitHubAuthSession["purpose"];
  let deviceId: string | null = null;
  let deviceLabel: string | null = null;
  if (input.mode === "pair") {
    if (!onlyKeys(input, ["mode", "pairingSecret", "label"]) || typeof input.pairingSecret !== "string" || input.pairingSecret.length > 512) return json({ error: "invalid_request" }, 400);
    if (!await constantTimeSecretMatch(input.pairingSecret, env.PAIRING_SECRET)) return json({ error: "invalid_credentials" }, 401);
    const label = typeof input.label === "string" ? input.label.trim() : "";
    if (!label || label.length > 80 || /[\u0000-\u001f\u007f]/u.test(label)) return json({ error: "invalid_label" }, 400);
    purpose = "pair";
    deviceLabel = label;
  } else if (input.mode === "claim") {
    if (!onlyKeys(input, ["mode"])) return json({ error: "invalid_request" }, 400);
    const authorization = request.headers.get("authorization")?.match(/^Bearer\s+([A-Za-z0-9_-]{32,128})$/u);
    if (!authorization) return json({ error: "unauthorized" }, 401);
    const tokenHash = await sha256Base64Url(authorization[1]!);
    const existing = await env.DB.prepare(
      "SELECT id, github_user_id FROM devices WHERE write_token_hash = ?1",
    ).bind(tokenHash).first<{ id: string; github_user_id: string | null }>();
    if (!existing) return json({ error: "unauthorized" }, 401);
    if (existing.github_user_id !== null) return json({ error: "device_already_linked" }, 409);
    purpose = "claim";
    deviceId = existing.id;
  } else if (input.mode === "mcp") {
    if (!onlyKeys(input, ["mode", "deviceId"]) || !validUuid(input.deviceId)) return json({ error: "invalid_request" }, 400);
    const authorization = request.headers.get("authorization")?.match(/^Bearer\s+([A-Za-z0-9_-]{32,128})$/u);
    if (!authorization) return json({ error: "unauthorized" }, 401);
    const tokenHash = await sha256Base64Url(authorization[1]!);
    const device = await env.DB.prepare(
      "SELECT id FROM devices WHERE id = ?1 AND github_user_id IS NOT NULL AND write_token_hash = ?2",
    ).bind(input.deviceId, tokenHash).first<{ id: string }>();
    if (!device) return json({ error: "device_not_found" }, 404);
    purpose = "mcp";
    deviceId = device.id;
  } else {
    return json({ error: "invalid_request" }, 400);
  }

  let provider: Awaited<ReturnType<typeof requestGitHubDeviceCode>>;
  try {
    provider = await requestGitHubDeviceCode(env.GITHUB_OAUTH_CLIENT_ID!.trim());
  } catch (error) {
    return providerErrorResponse(error);
  }

  const sessionId = crypto.randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + provider.expiresIn * 1000).toISOString();
  const encryptedDeviceCode = await encryptDeviceCode(provider.deviceCode, env.PAIRING_SECRET, sessionId);
  await env.DB.prepare(
    `INSERT INTO github_auth_sessions (id, purpose, device_code_encrypted, device_id, device_label, created_at, expires_at, next_poll_at, interval_seconds)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
  ).bind(
    sessionId,
    purpose,
    encryptedDeviceCode,
    deviceId,
    deviceLabel,
    now.toISOString(),
    expiresAt,
    new Date(now.getTime() + provider.interval * 1000).toISOString(),
    provider.interval,
  ).run();

  return json({
    sessionId,
    userCode: provider.userCode,
    verificationUri: GITHUB_VERIFICATION_URI,
    expiresIn: provider.expiresIn,
    intervalSeconds: provider.interval,
    purpose,
  }, 201);
}

async function completeAuthorization(env: Env, session: GitHubAuthSession, profile: GitHubProfile): Promise<Response> {
  const githubUserId = String(profile.id);
  const sessionId = session.id;
  const now = new Date();
  const nowText = now.toISOString();
  if (!/^[1-9][0-9]{0,19}$/u.test(githubUserId)) {
    await deleteSession(env, sessionId);
    return json({ error: "github_identity_unavailable" }, 502);
  }

  if (session.purpose === "pair") {
    if (!session.device_label) {
      await deleteSession(env, sessionId);
      return json({ error: "invalid_github_session" }, 400);
    }
    const deviceId = crypto.randomUUID();
    const deviceToken = createBearerToken();
    const [writeTokenHash, unusedLegacyReadHash] = await Promise.all([
      sha256Base64Url(deviceToken),
      sha256Base64Url(createBearerToken()),
    ]);
    const label = session.device_label;
    const inserted = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO devices (id, label, write_token_hash, read_token_hash, created_at, last_seen_at, github_user_id, github_login)
         SELECT ?1, ?2, ?3, ?4, ?5, ?5, ?6, ?7
         WHERE EXISTS (SELECT 1 FROM github_auth_sessions WHERE id = ?8 AND purpose = 'pair' AND expires_at > ?5)`,
      ).bind(deviceId, label, writeTokenHash, unusedLegacyReadHash, nowText, githubUserId, profile.login, sessionId),
      env.DB.prepare(
        "DELETE FROM github_auth_sessions WHERE id = ?1 AND EXISTS (SELECT 1 FROM devices WHERE id = ?2 AND write_token_hash = ?3)",
      ).bind(sessionId, deviceId, writeTokenHash),
    ]);
    if (!inserted[0]?.meta.changes) return json({ error: "github_session_expired" }, 410);
    return json({
      status: "authorized",
      purpose: "pair",
      deviceId,
      deviceToken,
      githubUser: { id: githubUserId, login: profile.login },
      mcpUrl: "/mcp",
    }, 201);
  }

  if (!session.device_id) {
    await deleteSession(env, sessionId);
    return json({ error: "invalid_github_session" }, 400);
  }

  if (session.purpose === "claim") {
    const deviceToken = createBearerToken();
    const deviceTokenHash = await sha256Base64Url(deviceToken);
    const results = await env.DB.batch([
      env.DB.prepare(
        `UPDATE devices SET github_user_id = ?1, github_login = ?2, write_token_hash = ?3
         WHERE id = ?4 AND github_user_id IS NULL
           AND EXISTS (SELECT 1 FROM github_auth_sessions WHERE id = ?5 AND purpose = 'claim' AND expires_at > ?6)`,
      ).bind(githubUserId, profile.login, deviceTokenHash, session.device_id, sessionId, nowText),
      env.DB.prepare(
        "DELETE FROM github_auth_sessions WHERE id = ?1 AND EXISTS (SELECT 1 FROM devices WHERE id = ?2 AND github_user_id = ?3 AND write_token_hash = ?4)",
      ).bind(sessionId, session.device_id, githubUserId, deviceTokenHash),
    ]);
    if (!results[0]?.meta.changes) {
      const stillExists = await env.DB.prepare("SELECT id FROM github_auth_sessions WHERE id = ?1").bind(sessionId).first<{ id: string }>();
      if (!stillExists) return json({ error: "github_session_expired" }, 410);
      await deleteSession(env, sessionId);
      return json({ error: "device_already_linked" }, 409);
    }
    return json({
      status: "authorized",
      purpose: "claim",
      deviceId: session.device_id,
      deviceToken,
      githubUser: { id: githubUserId, login: profile.login },
    });
  }

  const device = await env.DB.prepare(
    "SELECT id FROM devices WHERE id = ?1 AND github_user_id = ?2",
  ).bind(session.device_id, githubUserId).first<{ id: string }>();
  if (!device) {
    await deleteSession(env, sessionId);
    return json({ error: "device_identity_mismatch" }, 403);
  }
  const mcpToken = createBearerToken();
  const tokenHash = await sha256Base64Url(mcpToken);
  const expiresAt = new Date(now.getTime() + MCP_TOKEN_TTL_SECONDS * 1000).toISOString();
  const results = await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM device_mcp_tokens WHERE device_id = ?1
       AND EXISTS (SELECT 1 FROM github_auth_sessions WHERE id = ?2 AND purpose = 'mcp' AND expires_at > ?3)`,
    ).bind(session.device_id, sessionId, nowText),
    env.DB.prepare(
      `INSERT INTO device_mcp_tokens (token_hash, device_id, github_user_id, created_at, expires_at)
       SELECT ?1, ?2, ?3, ?4, ?5
       WHERE EXISTS (SELECT 1 FROM github_auth_sessions WHERE id = ?6 AND purpose = 'mcp' AND expires_at > ?4)`,
    ).bind(tokenHash, session.device_id, githubUserId, nowText, expiresAt, sessionId),
    env.DB.prepare(
      "DELETE FROM github_auth_sessions WHERE id = ?1 AND EXISTS (SELECT 1 FROM device_mcp_tokens WHERE token_hash = ?2)",
    ).bind(sessionId, tokenHash),
  ]);
  if (!results[1]?.meta.changes) return json({ error: "github_session_expired" }, 410);
  return json({
    status: "authorized",
    purpose: "mcp",
    mcpToken,
    expiresAt,
    githubUser: { id: githubUserId, login: profile.login },
  }, 201);
}

async function completePatAuthorization(
  env: Env,
  purpose: GitHubAuthSession["purpose"],
  deviceId: string | null,
  deviceLabel: string | null,
  profile: GitHubProfile,
): Promise<Response> {
  const sessionId = crypto.randomUUID();
  const now = new Date();
  const nowText = now.toISOString();
  const session: GitHubAuthSession = {
    id: sessionId,
    purpose,
    device_code_encrypted: await encryptDeviceCode("pat-verified", env.PAIRING_SECRET, sessionId),
    device_id: deviceId,
    device_label: deviceLabel,
    created_at: nowText,
    expires_at: new Date(now.getTime() + 60_000).toISOString(),
    next_poll_at: nowText,
    interval_seconds: 1,
  };
  await env.DB.prepare(
    `INSERT INTO github_auth_sessions (id, purpose, device_code_encrypted, device_id, device_label, created_at, expires_at, next_poll_at, interval_seconds)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
  ).bind(
    session.id,
    session.purpose,
    session.device_code_encrypted,
    session.device_id,
    session.device_label,
    session.created_at,
    session.expires_at,
    session.next_poll_at,
    session.interval_seconds,
  ).run();
  try {
    return await completeAuthorization(env, session, profile);
  } finally {
    await deleteSession(env, sessionId).catch(() => undefined);
  }
}

async function authorizeWithGitHubPat(request: Request, env: Env): Promise<Response> {
  if (!patAuthConfigured(env)) return json({ error: "github_auth_not_configured" }, 503);
  if (!await applyStartRateLimit(request, env)) return json({ error: "rate_limited", retryAfterSeconds: IP_WINDOW_SECONDS }, 429);

  let input: unknown;
  try {
    input = await readJsonBounded(request, 4 * 1024);
  } catch (error) {
    return json({ error: error instanceof Error && error.message === "body_too_large" ? "body_too_large" : "invalid_json" }, 400);
  }
  if (!isObject(input) || typeof input.mode !== "string") return json({ error: "invalid_request" }, 400);
  const githubPat = input.githubPat;
  if (typeof githubPat !== "string" || !/^[\x21-\x7e]{20,256}$/u.test(githubPat)) return json({ error: "invalid_request" }, 400);

  let purpose: GitHubAuthSession["purpose"];
  let deviceId: string | null = null;
  let deviceLabel: string | null = null;
  if (input.mode === "pair") {
    if (!onlyKeys(input, ["mode", "githubPat", "pairingSecret", "label"]) || typeof input.pairingSecret !== "string" || input.pairingSecret.length > 512) return json({ error: "invalid_request" }, 400);
    if (!await constantTimeSecretMatch(input.pairingSecret, env.PAIRING_SECRET)) return json({ error: "invalid_credentials" }, 401);
    const label = typeof input.label === "string" ? input.label.trim() : "";
    if (!label || label.length > 80 || /[\u0000-\u001f\u007f]/u.test(label)) return json({ error: "invalid_label" }, 400);
    purpose = "pair";
    deviceLabel = label;
  } else if (input.mode === "claim") {
    if (!onlyKeys(input, ["mode", "githubPat"])) return json({ error: "invalid_request" }, 400);
    const authorization = request.headers.get("authorization")?.match(/^Bearer\s+([A-Za-z0-9_-]{32,128})$/u);
    if (!authorization) return json({ error: "unauthorized" }, 401);
    const tokenHash = await sha256Base64Url(authorization[1]!);
    const existing = await env.DB.prepare(
      "SELECT id, github_user_id FROM devices WHERE write_token_hash = ?1",
    ).bind(tokenHash).first<{ id: string; github_user_id: string | null }>();
    if (!existing) return json({ error: "unauthorized" }, 401);
    if (existing.github_user_id !== null) return json({ error: "device_already_linked" }, 409);
    purpose = "claim";
    deviceId = existing.id;
  } else if (input.mode === "mcp") {
    if (!onlyKeys(input, ["mode", "githubPat", "deviceId"]) || !validUuid(input.deviceId)) return json({ error: "invalid_request" }, 400);
    const authorization = request.headers.get("authorization")?.match(/^Bearer\s+([A-Za-z0-9_-]{32,128})$/u);
    if (!authorization) return json({ error: "unauthorized" }, 401);
    const tokenHash = await sha256Base64Url(authorization[1]!);
    const device = await env.DB.prepare(
      "SELECT id FROM devices WHERE id = ?1 AND github_user_id IS NOT NULL AND write_token_hash = ?2",
    ).bind(input.deviceId, tokenHash).first<{ id: string }>();
    if (!device) return json({ error: "device_not_found" }, 404);
    purpose = "mcp";
    deviceId = device.id;
  } else {
    return json({ error: "invalid_request" }, 400);
  }

  const verification = await verifyGitHubPat(githubPat);
  if (verification.kind === "invalid") return json({ error: "github_pat_invalid" }, 401);
  if (verification.kind === "unavailable") return json({ error: "github_identity_unavailable" }, 502);
  return completePatAuthorization(env, purpose, deviceId, deviceLabel, verification.profile);
}

async function pollGitHubSession(request: Request, env: Env): Promise<Response> {
  if (!authConfigured(env)) return json({ error: "github_auth_not_configured" }, 503);
  let input: unknown;
  try {
    input = await readJsonBounded(request, 2 * 1024);
  } catch (error) {
    return json({ error: error instanceof Error && error.message === "body_too_large" ? "body_too_large" : "invalid_json" }, 400);
  }
  if (!isObject(input) || !onlyKeys(input, ["sessionId"]) || !validUuid(input.sessionId)) return json({ error: "invalid_request" }, 400);
  const sessionId = input.sessionId;
  const initial = await env.DB.prepare(
    "SELECT id, purpose, device_code_encrypted, device_id, device_label, created_at, expires_at, next_poll_at, interval_seconds FROM github_auth_sessions WHERE id = ?1",
  ).bind(sessionId).first<GitHubAuthSession>();
  if (!initial) return json({ error: "github_session_not_found" }, 404);
  const now = new Date();
  if (initial.expires_at <= now.toISOString()) {
    await deleteSession(env, sessionId);
    return json({ error: "github_session_expired" }, 410);
  }
  const reserved = await reservePoll(env, sessionId, now, initial.interval_seconds);
  if (!reserved) {
    const remaining = Math.max(1, Math.ceil((Date.parse(initial.next_poll_at) - now.getTime()) / 1000));
    return json({ error: "poll_too_soon", retryAfterSeconds: remaining }, 429);
  }

  let deviceCode: string;
  try {
    deviceCode = await decryptDeviceCode(reserved.device_code_encrypted, env.PAIRING_SECRET, sessionId);
  } catch {
    await deleteSession(env, sessionId);
    return json({ error: "invalid_github_session" }, 400);
  }
  const tokenResult = await pollGitHubForAccessToken(env.GITHUB_OAUTH_CLIENT_ID!.trim(), deviceCode);
  if (tokenResult.kind === "pending") return json({ status: "pending", intervalSeconds: reserved.interval_seconds }, 202);
  if (tokenResult.kind === "slow_down") {
    const interval = Math.min(60, Math.max(reserved.interval_seconds + 5, tokenResult.interval ?? 0));
    await env.DB.prepare(
      "UPDATE github_auth_sessions SET interval_seconds = ?1, next_poll_at = ?2 WHERE id = ?3",
    ).bind(interval, new Date(Date.now() + interval * 1000).toISOString(), sessionId).run();
    return json({ status: "pending", intervalSeconds: interval }, 202);
  }
  if (tokenResult.kind === "error") {
    if (["access_denied", "expired_token", "incorrect_device_code", "device_flow_disabled", "bad_verification_code"].includes(tokenResult.code)) {
      await deleteSession(env, sessionId);
      const status = tokenResult.code === "access_denied" ? 403 : tokenResult.code === "expired_token" ? 410 : tokenResult.code === "device_flow_disabled" ? 503 : 400;
      const error = tokenResult.code === "access_denied" ? "github_authorization_denied" : tokenResult.code === "expired_token" ? "github_session_expired" : tokenResult.code === "device_flow_disabled" ? "github_device_flow_disabled" : "invalid_github_session";
      return json({ error }, status);
    }
    return json({ error: "github_provider_unavailable" }, 502);
  }

  const profile = await verifyGitHubProfile(tokenResult.accessToken);
  if (!profile) {
    await deleteSession(env, sessionId);
    return json({ error: "github_identity_unavailable" }, 502);
  }
  return completeAuthorization(env, reserved, profile);
}

export async function handleGitHubAuthStart(request: Request, env: Env): Promise<Response> {
  return createGitHubSession(request, env);
}

export async function handleGitHubAuthPoll(request: Request, env: Env): Promise<Response> {
  return pollGitHubSession(request, env);
}

export async function handleGitHubPatAuth(request: Request, env: Env): Promise<Response> {
  return authorizeWithGitHubPat(request, env);
}

export async function handleLegacyPairEndpoint(): Promise<Response> {
  return json({ error: "github_login_required", loginEndpoint: "/v1/auth/github/device" }, 410);
}
