import { createLocalJWKSet, jwtVerify } from "jose";
import { createBearerToken, sha256Base64Url } from "./security.js";
import type { Env } from "./types.js";

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store, private", "x-content-type-options": "nosniff" };
const MAX_ISSUER_LENGTH = 512;
const FETCH_TIMEOUT_MS = 8_000;
const MAX_IAT_AGE_SECONDS = 5 * 60;
const ALLOWED_JWT_ALGORITHM = "RS256" as const;

type Discovery = { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string };
type Jwk = { kty?: unknown; use?: unknown; alg?: unknown; key_ops?: unknown; n?: unknown; e?: unknown };
function object(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function json(data: unknown, status = 200) { return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS }); }
function configured(env: Env): boolean {
  return Boolean(env.VOIDNEXUS_OIDC_CLIENT_ID && env.VOIDNEXUS_OIDC_CLIENT_ID.length <= 512 && issuer(env) && exactHttpsUrl(env.VOIDNEXUS_OIDC_REDIRECT_URI) && env.PAIRING_SECRET && env.PAIRING_SECRET.length >= 32);
}
function issuer(env: Env): string | null {
  const value = env.VOIDNEXUS_OIDC_ISSUER?.trim();
  if (!value || value.length > MAX_ISSUER_LENGTH) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
    return url.toString().replace(/\/$/u, "");
  } catch { return null; }
}
function sameIssuerOrigin(value: unknown, configuredIssuer: string): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const candidate = new URL(value);
    const base = new URL(configuredIssuer);
    return candidate.protocol === "https:" && !candidate.username && !candidate.password && !candidate.search && !candidate.hash && candidate.origin === base.origin;
  } catch { return false; }
}
function exactHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try { const u = new URL(value); return u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash; } catch { return false; }
}
function callbackMatches(requestUrl: URL, configuredRedirect: string): boolean {
  try {
    const expected = new URL(configuredRedirect);
    return expected.protocol === "https:" && !expected.search && !expected.hash && expected.origin === requestUrl.origin && expected.pathname === requestUrl.pathname;
  } catch { return false; }
}
async function secureFetch(url: string, init: RequestInit): Promise<Response> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error("oidc_endpoint_invalid");
  return fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
}
async function boundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const declaredLength = Number(response.headers.get("content-length") ?? 0);
  if (declaredLength > maxBytes || !response.body) {
    try { await response.body?.cancel(); } catch { /* discard oversized or absent body */ }
    return null;
  }
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) { await reader.cancel(); return null; }
      chunks.push(part.value);
    }
  } catch {
    try { await reader.cancel(); } catch { /* discard unread provider body */ }
    return null;
  }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder().decode(bytes)) as unknown; } catch { return null; }
}
async function discover(env: Env): Promise<Discovery> {
  const configuredIssuer = issuer(env);
  if (!configured(env) || !configuredIssuer || !env.VOIDNEXUS_OIDC_CLIENT_ID) throw new Error("oidc_not_configured");
  const response = await secureFetch(`${configuredIssuer}/.well-known/openid-configuration`, { headers: { accept: "application/json" } });
  const data: unknown = await boundedJson(response, 16 * 1024);
  if (!response.ok || !object(data) || data.issuer !== configuredIssuer || !sameIssuerOrigin(data.authorization_endpoint, configuredIssuer) || !sameIssuerOrigin(data.token_endpoint, configuredIssuer) || !sameIssuerOrigin(data.jwks_uri, configuredIssuer)) throw new Error("oidc_discovery_invalid");
  return { issuer: configuredIssuer, authorization_endpoint: data.authorization_endpoint, token_endpoint: data.token_endpoint, jwks_uri: data.jwks_uri };
}
function randomVerifier() { return `${createBearerToken()}${createBearerToken()}`.slice(0, 96); }
async function challenge(verifier: string) { return sha256Base64Url(verifier); }
function html(message: string, status = 200) { return new Response(`<!doctype html><meta charset="utf-8"><title>CanaryMCP VoidNexus</title><h1>VoidNexus authorization</h1><p>${message}</p>`, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none';style-src 'unsafe-inline'" } }); }

export function oidcStatus(env: Env) { return configured(env) && issuer(env) ? { configured: true, issuer: issuer(env) } : { configured: false, issuer: null }; }

export async function handleOidcStart(request: Request, env: Env) {
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { ...JSON_HEADERS, allow: "GET" } });
  if (!configured(env)) return json({ error: "voidnexus_oidc_not_configured" }, 503);
  const sessionId = new URL(request.url).searchParams.get("session_id");
  if (!sessionId || !/^[0-9a-f-]{36}$/iu.test(sessionId)) return json({ error: "invalid_session" }, 400);
  const now = new Date();
  const session = await env.DB.prepare("SELECT id, expires_at FROM oauth_sessions WHERE id = ?1 AND expires_at > ?2").bind(sessionId, now.toISOString()).first<{ id: string; expires_at: string }>();
  if (!session) return json({ error: "invalid_session" }, 410);
  let provider: Discovery;
  try { provider = await discover(env); } catch (error) { return json({ error: error instanceof Error && error.message === "oidc_not_configured" ? "voidnexus_oidc_not_configured" : "voidnexus_oidc_provider_unavailable" }, 503); }
  const state = randomVerifier(); const nonce = randomVerifier(); const verifier = randomVerifier();
  const stateHash = await sha256Base64Url(state); const nonceHash = await sha256Base64Url(nonce); const redirectUri = env.VOIDNEXUS_OIDC_REDIRECT_URI!;
  const encoded = new URLSearchParams({ client_id: env.VOIDNEXUS_OIDC_CLIENT_ID!, redirect_uri: redirectUri, response_type: "code", scope: "openid profile", state, nonce, code_challenge: await challenge(verifier), code_challenge_method: "S256" });
  const updated = await env.DB.prepare("UPDATE oauth_sessions SET oidc_state_hash = ?1, oidc_nonce_hash = ?2, oidc_code_verifier_encrypted = ?3, oidc_issuer = ?4, oidc_subject = NULL, oidc_callback_consumed_at = NULL, oauth_identity_provider = 'oidc' WHERE id = ?5 AND expires_at > ?6 AND oidc_subject IS NULL AND ((oidc_state_hash IS NULL AND oauth_identity_provider = 'github') OR (oauth_identity_provider = 'oidc' AND oidc_callback_consumed_at IS NOT NULL))")
    .bind(stateHash, nonceHash, await encryptForOidc(verifier, env.PAIRING_SECRET, sessionId), provider.issuer, sessionId, now.toISOString()).run();
  if (!updated.meta.changes) return json({ error: "oidc_already_started" }, 409);
  return Response.redirect(`${provider.authorization_endpoint}?${encoded}`, 302);
}

export async function handleOidcCallback(request: Request, env: Env) {
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { ...JSON_HEADERS, allow: "GET" } });
  const url = new URL(request.url); const state = url.searchParams.get("state"); const code = url.searchParams.get("code");
  if (!env.VOIDNEXUS_OIDC_REDIRECT_URI || !callbackMatches(url, env.VOIDNEXUS_OIDC_REDIRECT_URI)) return html("OIDC callback is not the exact administrator-registered redirect.", 400);
  if (!state || !code || state.length > 512 || code.length > 4096 || url.searchParams.has("error")) return html("VoidNexus denied or returned an invalid authorization response.", 400);
  const stateHash = await sha256Base64Url(state); const now = new Date().toISOString();
  const candidate = await env.DB.prepare("SELECT * FROM oauth_sessions WHERE oidc_state_hash = ?1 AND expires_at > ?2").bind(stateHash, now).first<any>();
  if (!candidate || !candidate.oidc_code_verifier_encrypted || !candidate.oidc_issuer) return html("This OIDC session is invalid or expired.", 410);
  if (!candidate.device_id || !candidate.device_approved_at) return html("Approve this session on the paired phone, then reload this callback.", 409);
  const claimed = await env.DB.prepare("UPDATE oauth_sessions SET oidc_callback_consumed_at = ?1 WHERE id = ?2 AND oidc_state_hash = ?3 AND oidc_callback_consumed_at IS NULL AND expires_at > ?1 RETURNING *")
    .bind(now, candidate.id, stateHash).first<any>();
  if (!claimed) return html("This OIDC response was already consumed or is no longer valid.", 410);
  let provider: Discovery; let verifier: string;
  try { provider = await discover(env); verifier = await decryptForOidc(claimed.oidc_code_verifier_encrypted, env.PAIRING_SECRET, claimed.id); } catch { return html("VoidNexus configuration or session verification failed.", 503); }
  if (provider.issuer !== claimed.oidc_issuer) return html("OIDC issuer mismatch.", 400);
  let tokenResponse: Response;
  try { tokenResponse = await secureFetch(provider.token_endpoint, { method: "POST", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: env.VOIDNEXUS_OIDC_CLIENT_ID!, redirect_uri: env.VOIDNEXUS_OIDC_REDIRECT_URI!, code_verifier: verifier }) }); } catch { return html("VoidNexus token exchange failed.", 502); }
  const tokens: unknown = await boundedJson(tokenResponse, 64 * 1024);
  if (!tokenResponse.ok || !object(tokens) || typeof tokens.id_token !== "string") return html("VoidNexus token exchange failed.", 502);
  try {
    const jwksResponse = await secureFetch(provider.jwks_uri, { headers: { accept: "application/json" } });
    const jwks: unknown = await boundedJson(jwksResponse, 128 * 1024);
    if (!jwksResponse.ok || !object(jwks) || !Array.isArray(jwks.keys) || !jwks.keys.length || jwks.keys.length > 32) throw new Error("jwks_invalid");
    const usableKeys = jwks.keys.filter((key: unknown) => {
      if (!object(key)) return false; const item = key as Jwk;
      return item.kty === "RSA" && item.alg === ALLOWED_JWT_ALGORITHM && (item.use === undefined || item.use === "sig") && (item.key_ops === undefined || (Array.isArray(item.key_ops) && item.key_ops.length === 1 && item.key_ops[0] === "verify")) && typeof item.n === "string" && typeof item.e === "string" && !["d", "p", "q", "dp", "dq", "qi", "oth"].some((name) => name in item);
    });
    if (!usableKeys.length) throw new Error("jwks_invalid");
    const verified = await jwtVerify(tokens.id_token, createLocalJWKSet({ keys: usableKeys as JsonWebKey[] }), { issuer: provider.issuer, audience: env.VOIDNEXUS_OIDC_CLIENT_ID!, algorithms: [ALLOWED_JWT_ALGORITHM], clockTolerance: 5 });
    const claims = verified.payload; const nowSeconds = Math.floor(Date.now() / 1000);
    if (typeof claims.sub !== "string" || claims.sub.length < 1 || claims.sub.length > 255 || typeof claims.exp !== "number" || claims.exp <= nowSeconds - 5 || typeof claims.iat !== "number" || claims.iat < nowSeconds - MAX_IAT_AGE_SECONDS || claims.iat > nowSeconds + 5 || typeof claims.nonce !== "string" || await sha256Base64Url(claims.nonce) !== claimed.oidc_nonce_hash) throw new Error("claim_mismatch");
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (audiences.length > 1 && claims.azp !== env.VOIDNEXUS_OIDC_CLIENT_ID) throw new Error("azp_mismatch");
    if (claims.azp !== undefined && claims.azp !== env.VOIDNEXUS_OIDC_CLIENT_ID) throw new Error("azp_mismatch");
    const otherBinding = await env.DB.prepare("SELECT id FROM devices WHERE oidc_issuer = ?1 AND oidc_subject = ?2 AND id <> ?3").bind(provider.issuer, claims.sub, claimed.device_id).first<{ id: string }>();
    if (otherBinding) return html("This VoidNexus identity is already bound to another device.", 403);
    const sessionIdentity = await env.DB.prepare("UPDATE oauth_sessions SET oidc_issuer = ?1, oidc_subject = ?2 WHERE id = ?3 AND oidc_state_hash = ?4 AND oidc_callback_consumed_at IS NOT NULL AND oidc_subject IS NULL AND device_id = ?5 AND device_approved_at IS NOT NULL AND expires_at > ?6")
      .bind(provider.issuer, claims.sub, claimed.id, stateHash, claimed.device_id, new Date().toISOString()).run();
    if (!sessionIdentity.meta.changes) return html("This OIDC session expired or was switched to another sign-in method.", 410);
    let bound: { meta: { changes: number } };
    try {
      bound = await env.DB.prepare("UPDATE devices SET oidc_issuer = ?1, oidc_subject = ?2 WHERE id = ?3 AND ((oidc_issuer IS NULL AND github_user_id IS NOT NULL) OR (oidc_issuer = ?1 AND oidc_subject = ?2)) AND EXISTS (SELECT 1 FROM oauth_sessions WHERE id = ?4 AND oidc_state_hash = ?5 AND oidc_callback_consumed_at IS NOT NULL AND oidc_issuer = ?1 AND oidc_subject = ?2 AND expires_at > ?6)").bind(provider.issuer, claims.sub, claimed.device_id, claimed.id, stateHash, new Date().toISOString()).run();
    } catch (error) {
      if (String(error).toLowerCase().includes("unique")) { await env.DB.prepare("DELETE FROM oauth_sessions WHERE id = ?1 AND oidc_state_hash = ?2").bind(claimed.id, stateHash).run(); return html("This VoidNexus identity is already bound to another device.", 403); }
      await env.DB.prepare("DELETE FROM oauth_sessions WHERE id = ?1 AND oidc_state_hash = ?2").bind(claimed.id, stateHash).run();
      throw error;
    }
    if (!bound.meta.changes) { await env.DB.prepare("DELETE FROM oauth_sessions WHERE id = ?1 AND oidc_state_hash = ?2").bind(claimed.id, stateHash).run(); return html("This VoidNexus identity is already bound to another device or does not match the paired GitHub device.", 403); }
    return html("VoidNexus identity verified and safely bound. Return to the original authorization tab; it will finish automatically.");
  } catch { return html("VoidNexus identity verification failed (issuer, signature, audience, nonce, or time claim).", 401); }
}

async function key(secret: string, usage: KeyUsage[]) { const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`canarymcp:voidnexus-oidc:v1:${secret}`)); return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, usage); }
async function encryptForOidc(value: string, secret: string, id: string) { const iv = crypto.getRandomValues(new Uint8Array(12)); const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(id) }, await key(secret, ["encrypt"]), new TextEncoder().encode(value)); const out = new Uint8Array(iv.length + encrypted.byteLength); out.set(iv); out.set(new Uint8Array(encrypted), iv.length); return btoa(String.fromCharCode(...out)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, ""); }
async function decryptForOidc(value: string, secret: string, id: string) { const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - value.length % 4) % 4)), c => c.charCodeAt(0)); return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: new TextEncoder().encode(id) }, await key(secret, ["decrypt"]), bytes.slice(12))); }
