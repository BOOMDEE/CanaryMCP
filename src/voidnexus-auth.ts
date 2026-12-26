import { authenticate } from "./db.js";
import { verifyGitHubPat } from "./github-auth.js";
import { constantTimeSecretMatch, createBearerToken, sha256Base64Url } from "./security.js";
import type { DeviceRecord, Env } from "./types.js";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store, private",
  "x-content-type-options": "nosniff",
};
const SESSION_TTL_SECONDS = 5 * 60;
const REAUTH_TTL_SECONDS = 5 * 60;
const PROVIDER_TIMEOUT_MS = 3_000;
const OIDC_TIMEOUT_MS = 8_000;
const MAX_JSON_BYTES = 8 * 1024;
const SUPPORTED_ID_TOKEN_ALGS = ["RS256", "EdDSA"] as const;
const EXPECTED_ISSUER = "https://account.boomdee.dpdns.org/api/auth";
const EXPECTED_HEALTH_URL = "https://account.boomdee.dpdns.org/api/health";
const CALLBACK_PATH = "/v1/auth/voidnexus/callback";

type OidcMetadata = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint: string;
  jwks_uri: string;
  response_types_supported: string[];
  grant_types_supported: string[];
  token_endpoint_auth_methods_supported: string[];
  code_challenge_methods_supported: string[];
  id_token_signing_alg_values_supported: string[];
};

type PublicProvider = {
  id: "voidnexus";
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint: string;
  clientId: string;
  redirectUri: string;
  scopes: ["openid", "profile", "email"];
};

type ProviderCheck = {
  provider: PublicProvider;
  metadata: OidcMetadata;
  clientSecret: string;
};

type OidcIdentity = {
  subject: string;
  displayName: string | null;
  email: string | null;
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function html(status: number, title: string, message: string): Response {
  const safeTitle = title.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const safeMessage = message.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${safeTitle}</title><body><main><h1>${safeTitle}</h1><p>${safeMessage}</p><p>You can return to CanaryMCP.</p></main></body></html>`, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store, private",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}

async function readJson(request: Request): Promise<unknown> {
  const declaredLength = Number(request.headers.get("content-length") ?? 0);
  if (!request.body || declaredLength > MAX_JSON_BYTES) throw new Error("invalid_json");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_JSON_BYTES) {
      await reader.cancel();
      throw new Error("invalid_json");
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

function onlyKeys(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function validUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function fromBase64Url(value: string): Uint8Array {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
}

function toBase64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function formEncode(value: string): string {
  return new URLSearchParams({ value }).toString().slice("value=".length);
}

function decodeJsonSegment(value: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error("invalid_oidc_token");
  return JSON.parse(new TextDecoder().decode(fromBase64Url(value))) as unknown;
}

function noControl(value: string, maxLength: number): boolean {
  return value.length > 0 && value.length <= maxLength && !/[\u0000-\u001f\u007f]/u.test(value);
}

function isHttpsEndpoint(value: unknown, origin: string): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === origin && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

function validRedirectUri(value: string | undefined, requestOrigin: string): string | null {
  if (!value || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.origin !== requestOrigin || url.username || url.password || url.search || url.hash || url.pathname !== CALLBACK_PATH) return null;
    return url.toString();
  } catch {
    return null;
  }
}

async function fetchJson(url: string, init: RequestInit, timeoutMs: number): Promise<{ ok: boolean; status: number; data: unknown }> {
  try {
    const response = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok || response.status !== 200) return { ok: false, status: response.status, data: null };
    const declaredLength = Number(response.headers.get("content-length") ?? 0);
    if (declaredLength > 64 * 1024 || !response.body) return { ok: false, status: response.status, data: null };
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 64 * 1024) {
        await reader.cancel();
        return { ok: false, status: response.status, data: null };
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return { ok: true, status: response.status, data: JSON.parse(new TextDecoder().decode(bytes)) as unknown };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

async function checkProvider(env: Env, requestOrigin: string): Promise<ProviderCheck | null> {
  const issuer = env.VOIDNEXUS_ISSUER?.trim();
  const healthUrl = env.VOIDNEXUS_HEALTH_URL?.trim();
  const clientId = env.VOIDNEXUS_CLIENT_ID?.trim();
  const clientSecret = env.VOIDNEXUS_CLIENT_SECRET;
  const configuredRedirect = validRedirectUri(env.VOIDNEXUS_REDIRECT_URI?.trim(), requestOrigin);
  if (
    !env.DB || !env.PAIRING_SECRET || env.PAIRING_SECRET.length < 32 ||
    issuer !== EXPECTED_ISSUER || healthUrl !== EXPECTED_HEALTH_URL ||
    !clientId || clientId.length > 255 || !/^[A-Za-z0-9._~-]+$/u.test(clientId) ||
    !clientSecret || clientSecret.length < 20 || clientSecret.length > 4096 ||
    !configuredRedirect
  ) return null;

  const discoveryUrl = `${issuer}/.well-known/openid-configuration`;
  const [health, discovery] = await Promise.all([
    fetchJson(healthUrl, { method: "GET", headers: { accept: "application/json", "cache-control": "no-cache" } }, PROVIDER_TIMEOUT_MS),
    fetchJson(discoveryUrl, { method: "GET", headers: { accept: "application/json", "cache-control": "no-cache" } }, PROVIDER_TIMEOUT_MS),
  ]);
  if (!health.ok || !isObject(health.data) || health.data.ok !== true || health.data.service !== "VoidNexus" || health.data.identity !== "VoidID") return null;
  if (!discovery.ok || !isObject(discovery.data)) return null;
  const metadata = discovery.data as Partial<OidcMetadata>;
  let issuerOrigin: string;
  try { issuerOrigin = new URL(issuer).origin; } catch { return null; }
  if (
    metadata.issuer !== issuer ||
    !isHttpsEndpoint(metadata.authorization_endpoint, issuerOrigin) ||
    !isHttpsEndpoint(metadata.token_endpoint, issuerOrigin) ||
    !isHttpsEndpoint(metadata.userinfo_endpoint, issuerOrigin) ||
    !isHttpsEndpoint(metadata.jwks_uri, issuerOrigin) ||
    !Array.isArray(metadata.response_types_supported) || !metadata.response_types_supported.includes("code") ||
    !Array.isArray(metadata.grant_types_supported) || !metadata.grant_types_supported.includes("authorization_code") ||
    !Array.isArray(metadata.token_endpoint_auth_methods_supported) || !metadata.token_endpoint_auth_methods_supported.includes("client_secret_basic") ||
    !Array.isArray(metadata.code_challenge_methods_supported) || !metadata.code_challenge_methods_supported.includes("S256") ||
    !Array.isArray(metadata.id_token_signing_alg_values_supported) ||
    !metadata.id_token_signing_alg_values_supported.some((alg) => SUPPORTED_ID_TOKEN_ALGS.includes(alg as (typeof SUPPORTED_ID_TOKEN_ALGS)[number]))
  ) return null;

  return {
    provider: {
      id: "voidnexus",
      issuer,
      authorizationEndpoint: metadata.authorization_endpoint,
      tokenEndpoint: metadata.token_endpoint,
      userinfoEndpoint: metadata.userinfo_endpoint,
      clientId,
      redirectUri: configuredRedirect,
      scopes: ["openid", "profile", "email"],
    },
    metadata: metadata as OidcMetadata,
    clientSecret,
  };
}

export async function handleVoidNexusProviders(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
  const origin = new URL(request.url).origin;
  const checked = await checkProvider(env, origin);
  return json({ providers: checked ? [checked.provider] : [] });
}

async function sealVerifier(value: string, secret: string, sessionId: string): Promise<string> {
  const material = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`canarymcp:voidnexus:pkce:v1:${secret}`));
  const key = await crypto.subtle.importKey("raw", material, { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode(`canarymcp:voidnexus-session:v1:${sessionId}`);
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, new TextEncoder().encode(value));
  const output = new Uint8Array(iv.length + cipher.byteLength);
  output.set(iv);
  output.set(new Uint8Array(cipher), iv.length);
  return `v1.${base64Url(output)}`;
}

async function openVerifier(value: string, secret: string, sessionId: string): Promise<string> {
  if (!value.startsWith("v1.")) throw new Error("invalid_pkce_verifier");
  const combined = fromBase64Url(value.slice(3));
  if (combined.length < 29) throw new Error("invalid_pkce_verifier");
  const material = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`canarymcp:voidnexus:pkce:v1:${secret}`));
  const key = await crypto.subtle.importKey("raw", material, { name: "AES-GCM" }, false, ["decrypt"]);
  const aad = new TextEncoder().encode(`canarymcp:voidnexus-session:v1:${sessionId}`);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: combined.slice(0, 12), additionalData: aad }, key, combined.slice(12));
  return new TextDecoder().decode(plain);
}

async function createOidcSession(
  env: Env,
  checked: ProviderCheck,
  requestOrigin: string,
  input: { purpose: "pair" | "link"; deviceId: string | null; githubUserId: string | null; githubLogin: string | null; deviceLabel: string | null },
  proof?: { tokenHash: string; deviceId: string; githubUserId: string },
): Promise<{ sessionId: string; authorizationUrl: string; expiresAt: string } | null> {
  const sessionId = crypto.randomUUID();
  const state = createBearerToken();
  const nonce = createBearerToken();
  const verifier = createBearerToken();
  const challenge = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const stateHash = await sha256Base64Url(state);
  const encryptedVerifier = await sealVerifier(verifier, env.PAIRING_SECRET, sessionId);
  const now = new Date();
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000).toISOString();
  const sessionValues = [sessionId, stateHash, input.purpose, input.deviceId, input.githubUserId, input.githubLogin, input.deviceLabel, nonce, encryptedVerifier, createdAt, expiresAt] as const;
  if (proof) {
    const results = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO voidnexus_auth_sessions
           (id, state_hash, purpose, device_id, github_user_id, github_login, device_label, nonce, pkce_verifier_encrypted, status, created_at, expires_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'pending', ?10, ?11
         WHERE EXISTS (SELECT 1 FROM github_reauth_proofs WHERE token_hash = ?12 AND device_id = ?13 AND github_user_id = ?14 AND expires_at > ?10)`,
      ).bind(...sessionValues, proof.tokenHash, proof.deviceId, proof.githubUserId),
      env.DB.prepare(
        `DELETE FROM github_reauth_proofs WHERE token_hash = ?1 AND device_id = ?2
         AND EXISTS (SELECT 1 FROM voidnexus_auth_sessions WHERE id = ?3 AND status = 'pending')`,
      ).bind(proof.tokenHash, proof.deviceId, sessionId),
    ]);
    if (!results[0]?.meta.changes) return null;
  } else {
    await env.DB.prepare(
      `INSERT INTO voidnexus_auth_sessions
         (id, state_hash, purpose, device_id, github_user_id, github_login, device_label, nonce, pkce_verifier_encrypted, status, created_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'pending', ?10, ?11)`,
    ).bind(...sessionValues).run();
  }

  const authorizationUrl = new URL(checked.provider.authorizationEndpoint);
  authorizationUrl.searchParams.set("client_id", checked.provider.clientId);
  authorizationUrl.searchParams.set("redirect_uri", checked.provider.redirectUri);
  authorizationUrl.searchParams.set("response_type", "code");
  authorizationUrl.searchParams.set("scope", checked.provider.scopes.join(" "));
  authorizationUrl.searchParams.set("state", state);
  authorizationUrl.searchParams.set("nonce", nonce);
  authorizationUrl.searchParams.set("code_challenge", challenge);
  authorizationUrl.searchParams.set("code_challenge_method", "S256");
  authorizationUrl.searchParams.set("prompt", "select_account");
  if (authorizationUrl.origin !== new URL(checked.provider.issuer).origin || new URL(requestOrigin).protocol !== "https:") {
    await env.DB.prepare("DELETE FROM voidnexus_auth_sessions WHERE id = ?1").bind(sessionId).run();
    throw new Error("voidnexus_configuration_invalid");
  }
  return { sessionId, authorizationUrl: authorizationUrl.toString(), expiresAt };
}

export async function handleGitHubReauth(request: Request, env: Env): Promise<Response> {
  const device = await authenticate(request, env, "write");
  if (!device || !device.github_user_id || !/^[1-9][0-9]{0,19}$/u.test(device.github_user_id)) return json({ error: "unauthorized" }, 401);
  let input: unknown;
  try { input = await readJson(request); } catch { return json({ error: "invalid_json" }, 400); }
  if (!isObject(input) || !onlyKeys(input, ["githubPat"]) || typeof input.githubPat !== "string" || input.githubPat.length < 20 || input.githubPat.length > 512 || /[\u0000-\u0020\u007f]/u.test(input.githubPat)) {
    return json({ error: "invalid_github_pat" }, 400);
  }
  const verification = await verifyGitHubPat(input.githubPat);
  if (verification.kind === "invalid") return json({ error: "github_pat_invalid" }, 401);
  if (verification.kind !== "verified") return json({ error: "github_identity_unavailable" }, 502);
  const githubUserId = String(verification.profile.id);
  if (githubUserId !== device.github_user_id) return json({ error: "github_identity_mismatch" }, 403);

  const token = createBearerToken();
  const tokenHash = await sha256Base64Url(token);
  const expiresAt = new Date(Date.now() + REAUTH_TTL_SECONDS * 1000).toISOString();
  await env.DB.prepare(
    `INSERT INTO github_reauth_proofs (token_hash, device_id, github_user_id, expires_at)
     VALUES (?1, ?2, ?3, ?4)`,
  ).bind(tokenHash, device.id, githubUserId, expiresAt).run();
  return json({ reauthToken: token, githubUser: { id: githubUserId, login: verification.profile.login }, expiresAt }, 201);
}

export async function handleVoidNexusLinkStart(request: Request, env: Env): Promise<Response> {
  const device = await authenticate(request, env, "write");
  if (!device || !device.github_user_id || !device.github_login) return json({ error: "unauthorized" }, 401);
  let input: unknown;
  try { input = await readJson(request); } catch { return json({ error: "invalid_json" }, 400); }
  if (!isObject(input) || !onlyKeys(input, ["reauthToken"]) || typeof input.reauthToken !== "string" || !/^[A-Za-z0-9_-]{32,128}$/u.test(input.reauthToken)) {
    return json({ error: "invalid_reauthentication" }, 400);
  }
  const checked = await checkProvider(env, new URL(request.url).origin);
  if (!checked) return json({ error: "voidnexus_unavailable" }, 503);
  const proofHash = await sha256Base64Url(input.reauthToken);
  const proof = await env.DB.prepare(
    `SELECT token_hash FROM github_reauth_proofs
     WHERE token_hash = ?1 AND device_id = ?2 AND github_user_id = ?3 AND expires_at > ?4`,
  ).bind(proofHash, device.id, device.github_user_id, new Date().toISOString()).first<{ token_hash: string }>();
  if (!proof) return json({ error: "github_reauthentication_required" }, 401);
  const created = await createOidcSession(env, checked, new URL(request.url).origin, {
    purpose: "link", deviceId: device.id, githubUserId: device.github_user_id, githubLogin: device.github_login, deviceLabel: null,
  }, { tokenHash: proofHash, deviceId: device.id, githubUserId: device.github_user_id });
  if (!created) return json({ error: "github_reauthentication_required" }, 401);
  return json(created, 201);
}

export async function handleVoidNexusPairStart(request: Request, env: Env): Promise<Response> {
  let input: unknown;
  try { input = await readJson(request); } catch { return json({ error: "invalid_json" }, 400); }
  if (!isObject(input) || !onlyKeys(input, ["pairingSecret", "label"]) || typeof input.pairingSecret !== "string" || typeof input.label !== "string") {
    return json({ error: "invalid_pair_request" }, 400);
  }
  const label = input.label.trim();
  if (!env.PAIRING_SECRET || env.PAIRING_SECRET.length < 32 || !await constantTimeSecretMatch(input.pairingSecret, env.PAIRING_SECRET)) return json({ error: "invalid_credentials" }, 401);
  if (!label || label.length > 80 || /[\u0000-\u001f\u007f]/u.test(label)) return json({ error: "invalid_label" }, 400);
  const checked = await checkProvider(env, new URL(request.url).origin);
  if (!checked) return json({ error: "voidnexus_unavailable" }, 503);
  try {
    return json(await createOidcSession(env, checked, new URL(request.url).origin, {
      purpose: "pair", deviceId: null, githubUserId: null, githubLogin: null, deviceLabel: label,
    }), 201);
  } catch {
    return json({ error: "voidnexus_unavailable" }, 503);
  }
}

interface OidcSession {
  id: string;
  state_hash: string;
  purpose: "pair" | "link";
  device_id: string | null;
  github_user_id: string | null;
  github_login: string | null;
  device_label: string | null;
  nonce: string;
  pkce_verifier_encrypted: string;
  status: "pending" | "processing" | "authenticated" | "unlinked" | "failed";
  oidc_subject: string | null;
  oidc_display_name: string | null;
  oidc_email: string | null;
  created_at: string;
  expires_at: string;
}

function callbackPage(ok: boolean): Response {
  return ok
    ? html(200, "VoidID verified", "Your identity was verified successfully.")
    : html(400, "VoidID sign-in incomplete", "The sign-in could not be completed. Return to CanaryMCP and try again.");
}

function isVerificationJwk(value: unknown, alg: (typeof SUPPORTED_ID_TOKEN_ALGS)[number]): value is Record<string, unknown> & JsonWebKey {
  if (!isObject(value) || (value.alg !== undefined && value.alg !== alg) ||
    (value.use !== undefined && value.use !== "sig") ||
    (value.key_ops !== undefined && (!Array.isArray(value.key_ops) || value.key_ops.length !== 1 || value.key_ops[0] !== "verify")) ||
    ["d", "p", "q", "dp", "dq", "qi", "oth", "k"].some((field) => field in value)) return false;

  if (alg === "EdDSA") {
    if (value.kty !== "OKP" || value.crv !== "Ed25519" || typeof value.x !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(value.x)) return false;
    try { return fromBase64Url(value.x).byteLength === 32; } catch { return false; }
  }

  if (value.kty !== "RSA" || typeof value.n !== "string" || typeof value.e !== "string" || value.e !== "AQAB" ||
    !/^[A-Za-z0-9_-]+$/u.test(value.n) || value.n.length > 1366) return false;
  try {
    const modulusBytes = fromBase64Url(value.n).byteLength;
    return modulusBytes >= 256 && modulusBytes <= 1024;
  } catch {
    return false;
  }
}

async function verifyIdToken(idToken: string, checked: ProviderCheck, nonce: string): Promise<OidcIdentity | null> {
  if (idToken.length > 16 * 1024) return null;
  const parts = idToken.split(".");
  if (parts.length !== 3) return null;
  let header: unknown;
  let claims: unknown;
  try {
    header = decodeJsonSegment(parts[0]!);
    claims = decodeJsonSegment(parts[1]!);
  } catch {
    return null;
  }
  if (!isObject(header) || !isObject(claims) || !onlyKeys(header, ["alg", "kid", "typ"]) ||
    (header.typ !== undefined && header.typ !== "JWT") ||
    (header.alg !== "RS256" && header.alg !== "EdDSA") ||
    !checked.metadata.id_token_signing_alg_values_supported.includes(header.alg) ||
    typeof header.kid !== "string" || !noControl(header.kid, 256)) return null;
  const alg = header.alg;
  const keysResponse = await fetchJson(checked.metadata.jwks_uri, { method: "GET", headers: { accept: "application/json", "cache-control": "no-cache" } }, OIDC_TIMEOUT_MS);
  if (!keysResponse.ok || !isObject(keysResponse.data) || !Array.isArray(keysResponse.data.keys)) return null;
  const matchingKids = keysResponse.data.keys.filter((key: unknown) => isObject(key) && key.kid === header.kid);
  if (matchingKids.length !== 1 || !isVerificationJwk(matchingKids[0], alg)) return null;
  const jwk = matchingKids[0];
  let validSignature = false;
  try {
    const importAlgorithm = alg === "RS256"
      ? { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
      : { name: "Ed25519" };
    const publicKey = await crypto.subtle.importKey("jwk", jwk as JsonWebKey, importAlgorithm, false, ["verify"]);
    const modulusLength = alg === "RS256" ? (publicKey.algorithm as { modulusLength?: unknown }).modulusLength : undefined;
    const signatureBytes = fromBase64Url(parts[2]!);
    if (alg === "RS256") {
      if (typeof modulusLength !== "number" || !Number.isInteger(modulusLength) || modulusLength < 2048 || modulusLength > 8192 ||
        signatureBytes.byteLength !== Math.ceil(modulusLength / 8)) return null;
    }
    const signature = new Uint8Array(signatureBytes.byteLength);
    signature.set(signatureBytes);
    const message = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    validSignature = await crypto.subtle.verify(
      alg === "RS256" ? { name: "RSASSA-PKCS1-v1_5" } : { name: "Ed25519" },
      publicKey,
      signature as unknown as BufferSource,
      message as unknown as BufferSource,
    );
  } catch {
    return null;
  }
  if (!validSignature) return null;
  const audience = claims.aud;
  const audienceMatches = audience === checked.provider.clientId || (Array.isArray(audience) && audience.includes(checked.provider.clientId));
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (
    claims.iss !== checked.provider.issuer || !audienceMatches ||
    (Array.isArray(audience) && audience.length > 1 && claims.azp !== checked.provider.clientId) ||
    (claims.azp !== undefined && claims.azp !== checked.provider.clientId) ||
    typeof claims.sub !== "string" || !noControl(claims.sub, 255) || claims.nonce !== nonce ||
    typeof claims.exp !== "number" || !Number.isSafeInteger(claims.exp) || claims.exp <= nowSeconds ||
    typeof claims.iat !== "number" || !Number.isSafeInteger(claims.iat) || claims.exp <= claims.iat || claims.exp - claims.iat > 60 * 60 || claims.iat > nowSeconds + 60 || claims.iat < nowSeconds - 10 * 60 ||
    (claims.nbf !== undefined && (typeof claims.nbf !== "number" || !Number.isSafeInteger(claims.nbf) || claims.nbf > nowSeconds + 60))
  ) return null;
  return {
    subject: claims.sub,
    displayName: typeof claims.name === "string" && noControl(claims.name, 200) ? claims.name : null,
    email: typeof claims.email === "string" && noControl(claims.email, 320) ? claims.email : null,
  };
}

async function fetchUserInfo(checked: ProviderCheck, accessToken: string, expectedSubject: string): Promise<OidcIdentity | null> {
  if (accessToken.length < 20 || accessToken.length > 4096 || /[\u0000-\u0020\u007f]/u.test(accessToken)) return null;
  const result = await fetchJson(checked.metadata.userinfo_endpoint, {
    method: "GET",
    headers: { accept: "application/json", authorization: `Bearer ${accessToken}` },
  }, OIDC_TIMEOUT_MS);
  if (!result.ok || !isObject(result.data) || typeof result.data.sub !== "string" || result.data.sub !== expectedSubject || !noControl(result.data.sub, 255)) return null;
  return {
    subject: result.data.sub,
    displayName: typeof result.data.name === "string" && noControl(result.data.name, 200) ? result.data.name : null,
    email: typeof result.data.email === "string" && noControl(result.data.email, 320) ? result.data.email : null,
  };
}

async function completeOidcCallback(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  const providerError = url.searchParams.get("error");
  if (!/^[A-Za-z0-9_-]{32,128}$/u.test(state)) return callbackPage(false);
  const stateHash = await sha256Base64Url(state);
  const session = await env.DB.prepare(
    `SELECT * FROM voidnexus_auth_sessions
     WHERE state_hash = ?1 AND status = 'pending' AND expires_at > ?2`,
  ).bind(stateHash, new Date().toISOString()).first<OidcSession>();
  if (!session) return callbackPage(false);
  const claimed = await env.DB.prepare(
    `UPDATE voidnexus_auth_sessions SET status = 'processing'
     WHERE id = ?1 AND state_hash = ?2 AND status = 'pending' AND expires_at > ?3`,
  ).bind(session.id, stateHash, new Date().toISOString()).run();
  if (!claimed.meta.changes) return callbackPage(false);
  const fail = async (): Promise<Response> => {
    await env.DB.prepare("UPDATE voidnexus_auth_sessions SET status = 'failed' WHERE id = ?1 AND status = 'processing'").bind(session.id).run().catch(() => undefined);
    return callbackPage(false);
  };
  if (providerError || !/^[A-Za-z0-9._~-]{8,2048}$/u.test(code)) return fail();
  const checked = await checkProvider(env, url.origin);
  if (!checked) return fail();
  let verifier: string;
  try { verifier = await openVerifier(session.pkce_verifier_encrypted, env.PAIRING_SECRET, session.id); } catch { return fail(); }

  const basicCredentials = toBase64Utf8(`${formEncode(checked.provider.clientId)}:${formEncode(checked.clientSecret)}`);
  const tokenResponse = await fetchJson(checked.metadata.token_endpoint, {
    method: "POST",
    headers: {
      accept: "application/json",
      authorization: `Basic ${basicCredentials}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: checked.provider.redirectUri, code_verifier: verifier }).toString(),
  }, OIDC_TIMEOUT_MS);
  if (!tokenResponse.ok || !isObject(tokenResponse.data) || typeof tokenResponse.data.access_token !== "string" || typeof tokenResponse.data.id_token !== "string") return fail();
  const verifiedIdentity = await verifyIdToken(tokenResponse.data.id_token, checked, session.nonce);
  if (!verifiedIdentity) return fail();
  const identity = await fetchUserInfo(checked, tokenResponse.data.access_token, verifiedIdentity.subject);
  if (!identity) return fail();

  let status: OidcSession["status"] = "authenticated";
  let githubUserId = session.github_user_id;
  let githubLogin = session.github_login;
  if (session.purpose === "pair") {
    const link = await env.DB.prepare(
      "SELECT github_user_id, github_login FROM voidnexus_identity_links WHERE issuer = ?1 AND subject = ?2",
    ).bind(checked.provider.issuer, identity.subject).first<{ github_user_id: string; github_login: string }>();
    if (!link) {
      status = "unlinked";
      githubUserId = null;
      githubLogin = null;
    } else {
      githubUserId = link.github_user_id;
      githubLogin = link.github_login;
    }
  }
  const saved = await env.DB.prepare(
    `UPDATE voidnexus_auth_sessions
     SET status = ?1, oidc_subject = ?2, oidc_display_name = ?3, oidc_email = ?4, github_user_id = ?5, github_login = ?6
     WHERE id = ?7 AND status = 'processing' AND expires_at > ?8`,
  ).bind(status, identity.subject, identity.displayName, identity.email, githubUserId, githubLogin, session.id, new Date().toISOString()).run();
  return saved.meta.changes === 1 ? callbackPage(true) : callbackPage(false);
}

export async function handleVoidNexusCallback(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return html(405, "Method not allowed", "This callback accepts GET requests only.");
  return completeOidcCallback(request, env).catch(() => callbackPage(false));
}

export async function handleVoidNexusStatus(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
  const sessionId = new URL(request.url).searchParams.get("sessionId");
  if (!validUuid(sessionId)) return json({ error: "not_found" }, 404);
  const session = await env.DB.prepare(
    `SELECT id, purpose, device_id, github_user_id, github_login, status, oidc_subject, oidc_display_name, oidc_email
     FROM voidnexus_auth_sessions WHERE id = ?1 AND expires_at > ?2`,
  ).bind(sessionId, new Date().toISOString()).first<Pick<OidcSession, "id" | "purpose" | "device_id" | "github_user_id" | "github_login" | "status" | "oidc_subject" | "oidc_display_name" | "oidc_email">>();
  if (!session) return json({ error: "not_found" }, 404);
  if (session.status === "pending" || session.status === "processing") return json({ status: "pending" });
  if (session.status === "failed" || !session.oidc_subject) return json({ status: "error" });
  if (session.status === "unlinked") return json({
    status: "unlinked",
    identity: { sub: session.oidc_subject, displayName: session.oidc_display_name, email: session.oidc_email },
    githubUser: null,
  });
  return json({
    status: "authenticated",
    identity: { sub: session.oidc_subject, displayName: session.oidc_display_name, email: session.oidc_email },
    githubUser: session.github_user_id ? { id: session.github_user_id, login: session.github_login } : null,
  });
}

async function sessionForConfirmation(request: Request, env: Env, sessionId: string): Promise<{ session: OidcSession; device: DeviceRecord } | null> {
  const device = await authenticate(request, env, "write");
  if (!device || !device.github_user_id) return null;
  const session = await env.DB.prepare(
    `SELECT * FROM voidnexus_auth_sessions
     WHERE id = ?1 AND purpose = 'link' AND status = 'authenticated' AND device_id = ?2 AND expires_at > ?3`,
  ).bind(sessionId, device.id, new Date().toISOString()).first<OidcSession>();
  if (!session) return null;
  return { session, device };
}

export async function handleVoidNexusLinkConfirm(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  let input: unknown;
  try { input = await readJson(request); } catch { return json({ error: "invalid_json" }, 400); }
  if (!isObject(input) || !onlyKeys(input, ["sessionId", "confirmed"]) || !validUuid(input.sessionId) || typeof input.confirmed !== "boolean") return json({ error: "invalid_confirmation" }, 400);
  const device = await authenticate(request, env, "write");
  if (!device || !device.github_user_id) return json({ error: "unauthorized" }, 401);
  if (!input.confirmed) {
    await env.DB.prepare("DELETE FROM voidnexus_auth_sessions WHERE id = ?1 AND purpose = 'link' AND device_id = ?2").bind(input.sessionId, device.id).run();
    return json({ cancelled: true });
  }
  const pending = await sessionForConfirmation(request, env, input.sessionId);
  if (!pending) return json({ error: "identity_confirmation_expired" }, 410);
  const { session } = pending;
  if (session.github_user_id !== device.github_user_id || !session.oidc_subject) return json({ error: "github_identity_mismatch" }, 403);
  const checked = await checkProvider(env, new URL(request.url).origin);
  if (!checked) return json({ error: "voidnexus_unavailable" }, 503);
  const existing = await env.DB.prepare(
    "SELECT github_user_id FROM voidnexus_identity_links WHERE issuer = ?1 AND subject = ?2",
  ).bind(checked.provider.issuer, session.oidc_subject).first<{ github_user_id: string }>();
  if (existing && existing.github_user_id !== device.github_user_id) return json({ error: "identity_owner_conflict" }, 409);
  if (!existing) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO voidnexus_identity_links (issuer, subject, github_user_id, github_login, linked_at, linked_by_device_id)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6
       WHERE EXISTS (SELECT 1 FROM devices WHERE id = ?6 AND github_user_id = ?3)
         AND EXISTS (
           SELECT 1 FROM voidnexus_auth_sessions
           WHERE id = ?7 AND purpose = 'link' AND status = 'authenticated' AND expires_at > ?5
             AND device_id = ?6 AND github_user_id = ?3 AND oidc_subject = ?2
         )`,
    ).bind(checked.provider.issuer, session.oidc_subject, device.github_user_id, device.github_login ?? "", new Date().toISOString(), device.id, session.id).run();
    const saved = await env.DB.prepare(
      "SELECT github_user_id FROM voidnexus_identity_links WHERE issuer = ?1 AND subject = ?2",
    ).bind(checked.provider.issuer, session.oidc_subject).first<{ github_user_id: string }>();
    if (!saved || saved.github_user_id !== device.github_user_id) return json({ error: "identity_owner_conflict" }, 409);
  }
  const consumed = await env.DB.prepare(
    `DELETE FROM voidnexus_auth_sessions
     WHERE id = ?1 AND purpose = 'link' AND status = 'authenticated' AND device_id = ?2
       AND github_user_id = ?3 AND oidc_subject = ?4 AND expires_at > ?5`,
  ).bind(session.id, device.id, device.github_user_id, session.oidc_subject, new Date().toISOString()).run();
  if (!consumed.meta.changes) return json({ error: "identity_confirmation_expired" }, 410);
  return json({ ok: true, githubUser: { id: device.github_user_id, login: device.github_login } });
}

export async function handleVoidNexusPairConfirm(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  let input: unknown;
  try { input = await readJson(request); } catch { return json({ error: "invalid_json" }, 400); }
  if (!isObject(input) || !onlyKeys(input, ["sessionId", "pairingSecret", "confirmed"]) || !validUuid(input.sessionId) || typeof input.pairingSecret !== "string" || typeof input.confirmed !== "boolean") return json({ error: "invalid_confirmation" }, 400);
  if (!env.PAIRING_SECRET || env.PAIRING_SECRET.length < 32 || !await constantTimeSecretMatch(input.pairingSecret, env.PAIRING_SECRET)) return json({ error: "invalid_credentials" }, 401);
  if (!input.confirmed) {
    await env.DB.prepare("DELETE FROM voidnexus_auth_sessions WHERE id = ?1 AND purpose = 'pair'").bind(input.sessionId).run();
    return json({ cancelled: true });
  }
  const session = await env.DB.prepare(
    `SELECT * FROM voidnexus_auth_sessions
     WHERE id = ?1 AND purpose = 'pair' AND status = 'authenticated' AND expires_at > ?2`,
  ).bind(input.sessionId, new Date().toISOString()).first<OidcSession>();
  if (!session || !session.oidc_subject || !session.github_user_id || !session.github_login || !session.device_label) return json({ error: "identity_confirmation_expired" }, 410);
  const checked = await checkProvider(env, new URL(request.url).origin);
  if (!checked) return json({ error: "voidnexus_unavailable" }, 503);
  const link = await env.DB.prepare(
    "SELECT github_user_id, github_login FROM voidnexus_identity_links WHERE issuer = ?1 AND subject = ?2",
  ).bind(checked.provider.issuer, session.oidc_subject).first<{ github_user_id: string; github_login: string }>();
  if (!link || link.github_user_id !== session.github_user_id) return json({ error: "identity_not_linked" }, 409);
  const deviceId = crypto.randomUUID();
  const deviceToken = createBearerToken();
  const [writeTokenHash, unusedLegacyReadHash] = await Promise.all([
    sha256Base64Url(deviceToken),
    sha256Base64Url(createBearerToken()),
  ]);
  const now = new Date().toISOString();
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE voidnexus_auth_sessions SET status = 'processing'
       WHERE id = ?1 AND purpose = 'pair' AND status = 'authenticated' AND expires_at > ?2
         AND github_user_id = ?3 AND oidc_subject = ?4
         AND EXISTS (SELECT 1 FROM voidnexus_identity_links WHERE issuer = ?5 AND subject = ?4 AND github_user_id = ?3)`,
    ).bind(session.id, now, link.github_user_id, session.oidc_subject, checked.provider.issuer),
    env.DB.prepare(
      `INSERT INTO devices (id, label, write_token_hash, read_token_hash, created_at, last_seen_at, github_user_id, github_login)
       SELECT ?1, ?2, ?3, ?4, ?5, ?5, ?6, ?7
       WHERE EXISTS (SELECT 1 FROM voidnexus_auth_sessions WHERE id = ?8 AND purpose = 'pair' AND status = 'processing' AND expires_at > ?5)
         AND EXISTS (SELECT 1 FROM voidnexus_identity_links WHERE issuer = ?9 AND subject = ?10 AND github_user_id = ?6)`,
    ).bind(deviceId, session.device_label, writeTokenHash, unusedLegacyReadHash, now, link.github_user_id, link.github_login, session.id, checked.provider.issuer, session.oidc_subject),
    env.DB.prepare("DELETE FROM voidnexus_auth_sessions WHERE id = ?1 AND status = 'processing' AND EXISTS (SELECT 1 FROM devices WHERE id = ?2 AND write_token_hash = ?3)").bind(session.id, deviceId, writeTokenHash),
  ]);
  if (!results[0]?.meta.changes || !results[1]?.meta.changes || !results[2]?.meta.changes) return json({ error: "identity_confirmation_expired" }, 410);
  return json({ status: "authorized", purpose: "pair", deviceId, deviceToken, githubUser: { id: link.github_user_id, login: link.github_login }, mcpUrl: "/mcp" }, 201);
}
