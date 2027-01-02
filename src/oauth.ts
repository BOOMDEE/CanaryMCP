import { authenticate } from "./db.js";
import { createBearerToken, sha256Base64Url } from "./security.js";
import { oidcStatus } from "./oidc.js";
import type { Env } from "./types.js";

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store, private", "x-content-type-options": "nosniff" };
const AUTH_TTL = 10 * 60;
const TOKEN_TTL = 30 * 24 * 60 * 60;
const MAX_BODY = 16 * 1024;
const MCP_RESOURCE_PATH = "/mcp";
const GITHUB_NOT_STARTED = "__github_device_flow_not_started__";
const GITHUB_DEVICE = "https://github.com/login/device/code";
const GITHUB_TOKEN = "https://github.com/login/oauth/access_token";
const GITHUB_USER = "https://api.github.com/user";
const GITHUB_VERIFY = "https://github.com/login/device";
const MAX_POLL_INTERVAL = 60;
const OAUTH_WINDOW_SECONDS = 15 * 60;
const MAX_REGISTRATIONS_PER_IP_WINDOW = 10;
const MAX_AUTHORIZATIONS_PER_IP_WINDOW = 20;
const MAX_POLLS_PER_IP_WINDOW = 240;
const MAX_ACTIVE_SESSIONS_PER_IP = 5;

export function json(data: unknown, status = 200, headers?: HeadersInit) { return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...headers } }); }
function object(v: unknown): v is Record<string, unknown> { return Boolean(v && typeof v === "object" && !Array.isArray(v)); }
function validClient(v: unknown): v is string { return typeof v === "string" && /^[A-Za-z0-9._~-]{8,128}$/u.test(v); }
function validRedirect(v: unknown): v is string { if (typeof v !== "string" || v.length > 2048) return false; try { const u = new URL(v); return u.protocol === "https:" && !u.username && !u.password && !u.hash; } catch { return false; } }
function validChallenge(v: unknown): v is string { return typeof v === "string" && /^[A-Za-z0-9._~-]{43,128}$/u.test(v); }
function validResource(v: unknown, base: URL): v is string { return typeof v === "string" && v === `${base.origin}${MCP_RESOURCE_PATH}`; }
function escapeHtml(v: string) { return v.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;"); }

type OAuthRateAction = "register" | "authorize" | "poll";

function sourceIp(request: Request): string {
  // Cloudflare sets this at the edge. Do not accept X-Forwarded-For or a proxy chain.
  return request.headers.get("cf-connecting-ip")?.trim().slice(0, 128) || "local-development";
}

async function reserveOAuthRateLimit(request: Request, env: Env, action: OAuthRateAction, limit: number): Promise<boolean> {
  const ipHash = await sha256Base64Url(`${env.PAIRING_SECRET}\u0000${sourceIp(request)}`);
  const bucketStart = Math.floor(Date.now() / (OAUTH_WINDOW_SECONDS * 1000)) * OAUTH_WINDOW_SECONDS;
  const statement = env.DB.prepare(
    `INSERT INTO oauth_rate_limits (ip_hash, action, bucket_start, request_count)
     VALUES (?1, ?2, ?3, 1)
     ON CONFLICT(ip_hash, action, bucket_start) DO UPDATE SET request_count = request_count + 1
     WHERE request_count < ?4
     RETURNING request_count`,
  ).bind(ipHash, action, bucketStart, limit);
  const row = await statement.first<{ request_count: number }>();
  return row !== null;
}

async function hasActiveSessionCapacity(env: Env, ipHash: string): Promise<boolean> {
  const statement = env.DB.prepare(
    "SELECT COUNT(*) AS count FROM oauth_sessions WHERE ip_hash = ?1 AND expires_at > ?2",
  ).bind(ipHash, new Date().toISOString());
  const row = await statement.first<{ count: number }>();
  return row !== null && Number(row.count) < MAX_ACTIVE_SESSIONS_PER_IP;
}
async function boundedJson(request: Request): Promise<unknown> { const n = Number(request.headers.get("content-length") ?? 0); if (n > MAX_BODY) throw new RangeError(); if (!request.body) throw new SyntaxError(); const reader = request.body.getReader(); const chunks: Uint8Array[] = []; let size = 0; for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > MAX_BODY) { await reader.cancel(); throw new RangeError(); } chunks.push(part.value); } const bytes = new Uint8Array(size); let at = 0; for (const c of chunks) { bytes.set(c, at); at += c.byteLength; } return JSON.parse(new TextDecoder().decode(bytes)); }

async function encrypt(value: string, secret: string, id: string) { const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`canarymcp:oauth:v1:${secret}`)); const key = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt"]); const iv = crypto.getRandomValues(new Uint8Array(12)); const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(id) }, key, new TextEncoder().encode(value)); const bytes = new Uint8Array(iv.length + ciphertext.byteLength); bytes.set(iv); bytes.set(new Uint8Array(ciphertext), iv.length); return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, ""); }
async function decrypt(value: string, secret: string, id: string) { const b64 = value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - value.length % 4) % 4); const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0)); if (bytes.length < 29) throw new Error("invalid"); const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`canarymcp:oauth:v1:${secret}`)); const key = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["decrypt"]); const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: new TextEncoder().encode(id) }, key, bytes.slice(12)); return new TextDecoder().decode(clear); }

export async function handleOAuthRegistration(request: Request, env: Env) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...JSON_HEADERS, allow: "POST" } });
  if (!await reserveOAuthRateLimit(request, env, "register", MAX_REGISTRATIONS_PER_IP_WINDOW)) return json({ error: "rate_limited", retryAfterSeconds: OAUTH_WINDOW_SECONDS }, 429);
  let body: unknown; try { body = await boundedJson(request); } catch { return json({ error: "invalid_client_metadata" }, 400); }
  if (!object(body) || !Array.isArray(body.redirect_uris) || body.redirect_uris.length < 1 || body.redirect_uris.length > 10 || body.redirect_uris.some(v => !validRedirect(v))) return json({ error: "invalid_client_metadata" }, 400);
  const clientId = createBearerToken(); const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO oauth_clients (client_id, redirect_uris, created_at, last_used_at) VALUES (?1, ?2, ?3, ?3)").bind(clientId, JSON.stringify(body.redirect_uris), now).run();
  return json({ client_id: clientId, client_id_issued_at: Math.floor(Date.now() / 1000), redirect_uris: body.redirect_uris, grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" }, 201);
}
export function oauthMetadata(base: URL) { return json({ issuer: base.origin, authorization_endpoint: `${base.origin}/oauth/authorize`, token_endpoint: `${base.origin}/oauth/token`, registration_endpoint: `${base.origin}/oauth/register`, response_types_supported: ["code"], grant_types_supported: ["authorization_code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], resource_indicators_supported: true }); }
export function resourceMetadata(base: URL) { return json({ resource: `${base.origin}${MCP_RESOURCE_PATH}`, authorization_servers: [base.origin], bearer_methods_supported: ["header"] }); }

async function authorizePage(env: Env, clientId: string, redirectUri: string, state: string, challenge: string, resource: string, ipHash: string) {
  const sessionId = crypto.randomUUID(); const now = new Date();
  const expiresAt = new Date(now.getTime() + AUTH_TTL * 1000).toISOString();
  const nextPollAt = new Date(now.getTime() + 5_000).toISOString();
  const inserted = await env.DB.prepare(
    `INSERT INTO oauth_sessions (id, client_id, redirect_uri, state, code_challenge, resource, ip_hash, device_code_encrypted, expires_at, next_poll_at, interval_seconds)
     SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11
     WHERE (SELECT COUNT(*) FROM oauth_sessions WHERE ip_hash = ?7 AND expires_at > ?13) < ?12`,
  ).bind(sessionId, clientId, redirectUri, state, challenge, resource, ipHash, await encrypt(GITHUB_NOT_STARTED, env.PAIRING_SECRET, sessionId), expiresAt, nextPollAt, 5, MAX_ACTIVE_SESSIONS_PER_IP, now.toISOString()).run();
  if (!inserted.meta.changes) return json({ error: "rate_limited", retryAfterSeconds: OAUTH_WINDOW_SECONDS }, 429);
  const oidcConfigured = oidcStatus(env).configured;
  const oidcEntry = oidcConfigured
    ? `<p><a href="/oauth/oidc/start?session_id=${encodeURIComponent(sessionId)}" target="_blank" rel="noopener noreferrer">Authorize with VoidNexus (OIDC)</a></p><p>VoidNexus is a separate identity. It is never merged by email and must be explicitly bound to this phone.</p>`
    : `<p><strong>VoidNexus (OIDC): not configured</strong> — an administrator must register the exact callback and configure the issuer/client before this can be used. GitHub remains an independent entry.</p>`;
  const html = `<!doctype html><meta charset="utf-8"><title>Authorize CanaryMCP</title><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline';connect-src 'self'"><h1>Authorize CanaryMCP</h1><h2>GitHub Device Flow</h2><p>GitHub remains available as an independent sign-in option. Start it here, then enter the one-time code at GitHub:</p><button id="github-start" type="button">Start GitHub authorization</button><p><a id="github-link" href="${GITHUB_VERIFY}" target="_blank" rel="noopener noreferrer" hidden>Open GitHub device authorization</a></p><p><strong id="github-code"></strong></p><p id="github-status">GitHub authorization has not been started.</p><h2>VoidNexus OIDC</h2>${oidcEntry}<p>To prove you control the paired phone, open CanaryMCP and approve this OAuth session using the session ID below. Phone approval is always required. Do not paste any device or MCP token into ChatGPT.</p><p><code>${escapeHtml(sessionId)}</code></p><p id="status">Waiting for provider selection and phone approval…</p><script>const s=${JSON.stringify(sessionId)},poll=5;const statusEl=document.getElementById('status'),githubButton=document.getElementById('github-start'),githubLink=document.getElementById('github-link'),githubCode=document.getElementById('github-code'),githubStatus=document.getElementById('github-status');let failures=0;const number=(v,fallback)=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:fallback;const show=(text)=>{statusEl.textContent=text};githubButton.addEventListener('click',async()=>{githubButton.disabled=true;githubStatus.textContent='Starting GitHub Device Flow…';try{const r=await fetch('/oauth/github/start',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sessionId:s})});const j=await r.json();if(!r.ok){githubStatus.textContent=j.error||'GitHub authorization could not be started.';githubButton.disabled=false;return}githubLink.hidden=false;githubCode.textContent=j.userCode;githubStatus.textContent='Enter this one-time code on GitHub. Then approve the session on your phone.';githubButton.textContent='Switch/restart with GitHub';githubButton.disabled=false}catch{githubStatus.textContent='Could not reach GitHub authorization. You can retry or choose VoidNexus.';githubButton.disabled=false}});function schedule(seconds){setTimeout(go,Math.max(0,number(seconds,poll))*1000)}async function go(){try{const r=await fetch('/oauth/poll',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sessionId:s})});let j;try{j=await r.json()}catch{failures++;show('The authorization service returned invalid data. Retrying…');if(failures<=3)schedule(Math.min(30,poll*failures));else show('Unable to continue: invalid response from authorization service.');return}failures=0;if(j.redirect){location.href=j.redirect;return}if(r.status===429){show('Authorization service is busy. Retrying…');schedule(number(j.retryAfterSeconds,poll));return}if(!r.ok||j.error){show(j.error||'Authorization failed.');return}if(j.status==='pending'){show(j.reason==='voidnexus_required'?'Waiting for VoidNexus verification and phone approval…':j.reason==='voidnexus_retry'?'VoidNexus did not finish. Retry it or switch to GitHub…':j.reason==='voidnexus_binding_in_progress'?'Finalizing the VoidNexus identity binding…':'Waiting for provider authorization and phone approval…');schedule(number(j.retryAfterSeconds??j.intervalSeconds,poll));return}show(j.error||j.status||'Authorization failed.')}catch{failures++;show('Network error while checking authorization. Retrying…');if(failures<=3)schedule(Math.min(30,poll*failures));else show('Unable to reach the authorization service. Please restart authorization.')}}go()</script>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline';connect-src 'self'" } });
}

export async function handleOAuthAuthorize(request: Request, env: Env) {
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { ...JSON_HEADERS, allow: "GET" } });
  if (!await reserveOAuthRateLimit(request, env, "authorize", MAX_AUTHORIZATIONS_PER_IP_WINDOW)) return json({ error: "rate_limited", retryAfterSeconds: OAUTH_WINDOW_SECONDS }, 429);
  const ipHash = await sha256Base64Url(`${env.PAIRING_SECRET}\u0000${sourceIp(request)}`);
  const u = new URL(request.url); const clientId = u.searchParams.get("client_id"); const redirectUri = u.searchParams.get("redirect_uri"); const challenge = u.searchParams.get("code_challenge"); const state = u.searchParams.get("state"); const resource = u.searchParams.get("resource"); const base = new URL(request.url);
  if (!validClient(clientId) || !validRedirect(redirectUri) || u.searchParams.get("response_type") !== "code" || u.searchParams.get("code_challenge_method") !== "S256" || !validChallenge(challenge) || !state || state.length > 512 || !validResource(resource, base)) return json({ error: "invalid_request" }, 400);
  if (!await hasActiveSessionCapacity(env, ipHash)) return json({ error: "rate_limited", retryAfterSeconds: OAUTH_WINDOW_SECONDS }, 429);
  const client = await env.DB.prepare("SELECT redirect_uris FROM oauth_clients WHERE client_id = ?1").bind(clientId).first<{ redirect_uris: string }>(); if (!client) return json({ error: "invalid_client" }, 400); let redirects: unknown; try { redirects = JSON.parse(client.redirect_uris); } catch { redirects = null; } if (!Array.isArray(redirects) || !redirects.includes(redirectUri)) return json({ error: "invalid_redirect_uri" }, 400); await env.DB.prepare("UPDATE oauth_clients SET last_used_at = ?1 WHERE client_id = ?2").bind(new Date().toISOString(), clientId).run(); if (!env.PAIRING_SECRET || env.PAIRING_SECRET.length < 32) return json({ error: "oauth_not_configured" }, 503); return authorizePage(env, clientId, redirectUri, state, challenge, resource, ipHash);
}

export async function handleOAuthGitHubStart(request: Request, env: Env) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...JSON_HEADERS, allow: "POST" } });
  if (!await reserveOAuthRateLimit(request, env, "authorize", MAX_AUTHORIZATIONS_PER_IP_WINDOW)) return json({ error: "rate_limited", retryAfterSeconds: OAUTH_WINDOW_SECONDS }, 429);
  if (!env.GITHUB_OAUTH_CLIENT_ID) return json({ error: "github_not_configured" }, 503);
  let body: unknown; try { body = await boundedJson(request); } catch { return json({ error: "invalid_request" }, 400); }
  if (!object(body) || typeof body.sessionId !== "string" || !/^[0-9a-f-]{36}$/iu.test(body.sessionId)) return json({ error: "invalid_request" }, 400);
  const now = new Date(); const nowIso = now.toISOString();
  const session = await env.DB.prepare("SELECT id, device_code_encrypted, expires_at, oauth_identity_provider, oidc_state_hash, oidc_subject FROM oauth_sessions WHERE id = ?1 AND expires_at > ?2").bind(body.sessionId, nowIso).first<{ id: string; device_code_encrypted: string; expires_at: string; oauth_identity_provider: string; oidc_state_hash: string | null; oidc_subject: string | null }>();
  if (!session) return json({ error: "invalid_session" }, 410);
  if (session.oidc_subject || !["github", "oidc"].includes(session.oauth_identity_provider)) return json({ error: "provider_already_selected" }, 409);
  let response: Response; try { response = await fetch(GITHUB_DEVICE, { method: "POST", headers: { accept: "application/json", "content-type": "application/json", "user-agent": "CanaryMCP" }, body: JSON.stringify({ client_id: env.GITHUB_OAUTH_CLIENT_ID, scope: "read:user" }), redirect: "manual", signal: AbortSignal.timeout(8_000) }); } catch { return json({ error: "github_provider_unavailable" }, 502); }
  const data = await response.json().catch(() => null) as Record<string, unknown>;
  if (!response.ok || !object(data) || typeof data.device_code !== "string" || typeof data.user_code !== "string") return json({ error: "github_provider_unavailable" }, 502);
  const expires = Math.min(900, Math.max(60, Number(data.expires_in) || 900)); const interval = Math.min(60, Math.max(5, Number(data.interval) || 5));
  const expiresAtMs = Math.min(Date.parse(session.expires_at), now.getTime() + expires * 1000);
  if (expiresAtMs <= now.getTime()) return json({ error: "invalid_session" }, 410);
  const expiresAt = new Date(expiresAtMs).toISOString();
  const effectiveExpires = Math.max(1, Math.floor((expiresAtMs - now.getTime()) / 1000));
  const nextPollAt = new Date(now.getTime() + interval * 1000).toISOString();
  const updated = await env.DB.prepare("UPDATE oauth_sessions SET device_code_encrypted = ?1, expires_at = ?2, next_poll_at = ?3, interval_seconds = ?4, oauth_identity_provider = 'github', oidc_state_hash = NULL, oidc_nonce_hash = NULL, oidc_code_verifier_encrypted = NULL, oidc_issuer = NULL, oidc_subject = NULL, oidc_callback_consumed_at = NULL WHERE id = ?5 AND expires_at > ?6 AND device_code_encrypted = ?7 AND oidc_subject IS NULL AND oauth_identity_provider IN ('github', 'oidc')")
    .bind(await encrypt(data.device_code, env.PAIRING_SECRET, session.id), expiresAt, nextPollAt, interval, session.id, nowIso, session.device_code_encrypted).run();
  if (!updated.meta.changes) return json({ error: "provider_already_selected" }, 409);
  return json({ userCode: data.user_code, verificationUri: GITHUB_VERIFY, expiresIn: effectiveExpires, intervalSeconds: interval });
}

export async function handleOAuthDeviceApprove(request: Request, env: Env) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...JSON_HEADERS, allow: "POST" } }); const device = await authenticate(request, env, "write"); if (!device) return json({ error: "unauthorized" }, 401); let body: unknown; try { body = await boundedJson(request); } catch { return json({ error: "invalid_request" }, 400); } if (!object(body) || typeof body.sessionId !== "string" || !/^[0-9a-f-]{36}$/iu.test(body.sessionId)) return json({ error: "invalid_request" }, 400); const updated = await env.DB.prepare("UPDATE oauth_sessions SET device_id = ?1, device_approved_at = ?2 WHERE id = ?3 AND expires_at > ?2 AND device_id IS NULL").bind(device.id, new Date().toISOString(), body.sessionId).run(); return updated.meta.changes ? json({ ok: true }) : json({ error: "invalid_session" }, 410);
}

export async function handleOAuthPoll(request: Request, env: Env) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...JSON_HEADERS, allow: "POST" } });
  if (!await reserveOAuthRateLimit(request, env, "poll", MAX_POLLS_PER_IP_WINDOW)) return json({ error: "rate_limited", retryAfterSeconds: OAUTH_WINDOW_SECONDS }, 429);
  let body: unknown; try { body = await boundedJson(request); } catch { return json({ error: "invalid_request" }, 400); } if (!object(body) || typeof body.sessionId !== "string") return json({ error: "invalid_request" }, 400); const now = new Date().toISOString();
  const existing = await env.DB.prepare("SELECT * FROM oauth_sessions WHERE id = ?1").bind(body.sessionId).first<any>();
  if (!existing) return json({ error: "invalid_session" }, 410);
  if (existing.expires_at <= now) { await env.DB.prepare("DELETE FROM oauth_sessions WHERE id = ?1 AND expires_at <= ?2").bind(body.sessionId, now).run(); return json({ error: "session_expired" }, 410); }
  const session = await env.DB.prepare("UPDATE oauth_sessions SET next_poll_at = strftime('%Y-%m-%dT%H:%M:%fZ', julianday(?1) + interval_seconds / 86400.0) WHERE id = ?2 AND expires_at > ?1 AND device_id IS NOT NULL AND device_approved_at IS NOT NULL AND next_poll_at <= ?1 RETURNING *").bind(now, body.sessionId).first<any>();
  if (!session) { const waiting = await env.DB.prepare("SELECT interval_seconds, next_poll_at FROM oauth_sessions WHERE id = ?1 AND expires_at > ?2").bind(body.sessionId, now).first<{ interval_seconds: number; next_poll_at: string }>(); const retry = waiting?.next_poll_at ? Math.max(waiting.interval_seconds, Math.ceil((Date.parse(waiting.next_poll_at) - Date.parse(now)) / 1000)) : (waiting?.interval_seconds ?? 5); return json({ status: "pending", retryAfterSeconds: retry }, 202); }
  let githubUserId: string;
  if (session.oauth_identity_provider === "oidc") {
    if (!session.oidc_issuer || !session.oidc_subject) return json({ status: "pending", reason: session.oidc_callback_consumed_at ? "voidnexus_retry" : "voidnexus_required", retryAfterSeconds: session.interval_seconds }, 202);
    const device = await env.DB.prepare("SELECT github_user_id, oidc_issuer, oidc_subject FROM devices WHERE id = ?1").bind(session.device_id).first<{ github_user_id: string | null; oidc_issuer: string | null; oidc_subject: string | null }>();
    if (!device?.github_user_id || !session.oidc_issuer || !session.oidc_subject || device.oidc_issuer !== session.oidc_issuer || device.oidc_subject !== session.oidc_subject) {
      if (session.oidc_callback_consumed_at && session.oidc_issuer && session.oidc_subject) return json({ status: "pending", reason: "voidnexus_binding_in_progress", retryAfterSeconds: session.interval_seconds }, 202);
      await env.DB.prepare("DELETE FROM oauth_sessions WHERE id = ?1").bind(session.id).run();
      return json({ error: "oidc_device_identity_mismatch" }, 403);
    }
    githubUserId = device.github_user_id;
  } else {
    let code: string; try { code = await decrypt(session.device_code_encrypted, env.PAIRING_SECRET, session.id); } catch { return json({ error: "invalid_session" }, 410); }
    if (code === GITHUB_NOT_STARTED) return json({ status: "pending", reason: "provider_not_started", retryAfterSeconds: session.interval_seconds }, 202);
    let tokenResponse: Response; try { tokenResponse = await fetch(GITHUB_TOKEN, { method: "POST", headers: { accept: "application/json", "content-type": "application/json", "user-agent": "CanaryMCP" }, body: JSON.stringify({ client_id: env.GITHUB_OAUTH_CLIENT_ID, device_code: code, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }), redirect: "manual" }); } catch { return json({ error: "github_provider_unavailable", retryAfterSeconds: session.interval_seconds }, 502); }
    const result = await tokenResponse.json().catch(() => null) as Record<string, unknown>;
    if (!object(result)) return json({ error: "github_provider_unavailable", retryAfterSeconds: session.interval_seconds }, 502);
    if (result.error === "authorization_pending") return json({ status: "pending", intervalSeconds: session.interval_seconds, retryAfterSeconds: session.interval_seconds }, 202); if (result.error === "slow_down") { const interval = Math.min(MAX_POLL_INTERVAL, Math.max(Number(session.interval_seconds) + 5, Number(result.interval) || 0)); const slowNow = new Date().toISOString(); await env.DB.prepare("UPDATE oauth_sessions SET interval_seconds = ?1, next_poll_at = CASE WHEN next_poll_at < strftime('%Y-%m-%dT%H:%M:%fZ', julianday(?2) + ?1 / 86400.0) THEN strftime('%Y-%m-%dT%H:%M:%fZ', julianday(?2) + ?1 / 86400.0) ELSE next_poll_at END WHERE id = ?3").bind(interval, slowNow, session.id).run(); return json({ status: "pending", intervalSeconds: interval, retryAfterSeconds: interval }, 202); } if (result.error) { await env.DB.prepare("DELETE FROM oauth_sessions WHERE id = ?1").bind(session.id).run(); return json({ error: result.error === "access_denied" ? "access_denied" : "github_provider_unavailable" }, result.error === "access_denied" ? 403 : 502); } if (typeof result.access_token !== "string") return json({ error: "github_provider_unavailable" }, 502);
    const profileResponse = await fetch(GITHUB_USER, { headers: { accept: "application/vnd.github+json", authorization: `Bearer ${result.access_token}`, "user-agent": "CanaryMCP" }, redirect: "manual" });
    const profile = await profileResponse.json().catch(() => null) as Record<string, unknown>;
    if (!object(profile) || !Number.isSafeInteger(profile.id) || Number(profile.id) <= 0 || typeof profile.login !== "string" || !/^[A-Za-z0-9-]{1,39}$/u.test(profile.login)) { await env.DB.prepare("DELETE FROM oauth_sessions WHERE id = ?1").bind(session.id).run(); return json({ error: "github_identity_unavailable" }, 502); }
    githubUserId = String(profile.id);
  }
  const device = typeof session.device_id === "string"
    ? await env.DB.prepare("SELECT github_user_id FROM devices WHERE id = ?1").bind(session.device_id).first<{ github_user_id: string | null }>()
    : null;
  if (!device?.github_user_id || device.github_user_id !== githubUserId) {
    await env.DB.prepare("DELETE FROM oauth_sessions WHERE id = ?1").bind(session.id).run();
    return json({ error: "github_device_identity_mismatch" }, 403);
  }
  const verifier = createBearerToken();
  const hash = await sha256Base64Url(verifier);
  const codeExpires = new Date(Date.now() + 60_000).toISOString();
  const issued = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, resource, device_id, expires_at, github_user_id, oidc_issuer, oidc_subject)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?9, ?10, ?11
       WHERE EXISTS (SELECT 1 FROM oauth_sessions WHERE id = ?8 AND device_id = ?6 AND ((oauth_identity_provider = 'github' AND oidc_state_hash IS NULL AND oidc_subject IS NULL) OR (oauth_identity_provider = 'oidc' AND oidc_issuer IS ?10 AND oidc_subject IS ?11)))`,
    ).bind(hash, session.client_id, session.redirect_uri, session.code_challenge, session.resource, session.device_id, codeExpires, session.id, githubUserId, session.oidc_issuer ?? null, session.oidc_subject ?? null),
    env.DB.prepare("DELETE FROM oauth_sessions WHERE id = ?1 AND EXISTS (SELECT 1 FROM oauth_codes WHERE code_hash = ?2)").bind(session.id, hash),
  ]);
  if (!issued[0]?.meta?.changes) return json({ error: "invalid_session" }, 410);
  const redirect = new URL(session.redirect_uri);
  redirect.searchParams.set("code", verifier);
  redirect.searchParams.set("state", session.state);
  return json({ redirect: redirect.toString() });
}

export async function handleOAuthToken(request: Request, env: Env) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...JSON_HEADERS, allow: "POST" } });
  const form = await request.formData().catch(() => null);
  if (!form || form.get("grant_type") !== "authorization_code") return json({ error: "invalid_request" }, 400);
  const clientId = form.get("client_id");
  const redirectUri = form.get("redirect_uri");
  const verifier = form.get("code");
  const challenge = form.get("code_verifier");
  const resource = form.get("resource");
  if (!validClient(clientId) || !validRedirect(redirectUri) || typeof verifier !== "string" || !validChallenge(challenge) || typeof resource !== "string") return json({ error: "invalid_request" }, 400);
  const hash = await sha256Base64Url(verifier);
  const row = await env.DB.prepare(
    "SELECT code_hash, client_id, redirect_uri, code_challenge, resource, device_id, github_user_id, oidc_issuer, oidc_subject FROM oauth_codes WHERE code_hash = ?1 AND client_id = ?2 AND redirect_uri = ?3 AND resource = ?4 AND expires_at > ?5",
  ).bind(hash, clientId, redirectUri, resource, new Date().toISOString()).first<{ code_hash: string; client_id: string; redirect_uri: string; code_challenge: string; resource: string; device_id: string; github_user_id: string | null; oidc_issuer: string | null; oidc_subject: string | null }>();
  if (!row || !row.github_user_id || await sha256Base64Url(challenge) !== row.code_challenge) return json({ error: "invalid_grant" }, 400);
  const consumed = await env.DB.prepare(
    "DELETE FROM oauth_codes WHERE code_hash = ?1 AND client_id = ?2 AND redirect_uri = ?3 AND resource = ?4 AND code_challenge = ?5 AND github_user_id = ?6 AND (oidc_issuer IS ?7 OR oidc_issuer = ?7) AND (oidc_subject IS ?8 OR oidc_subject = ?8) RETURNING device_id, github_user_id, oidc_issuer, oidc_subject",
  ).bind(hash, clientId, redirectUri, resource, row.code_challenge, row.github_user_id, row.oidc_issuer, row.oidc_subject).first<{ device_id: string; github_user_id: string; oidc_issuer: string | null; oidc_subject: string | null }>();
  if (!consumed) return json({ error: "invalid_grant" }, 400);
  const token = createBearerToken();
  const tokenHash = await sha256Base64Url(token);
  const expiresAt = new Date(Date.now() + TOKEN_TTL * 1000).toISOString();
  const writes = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO device_mcp_tokens (token_hash, device_id, github_user_id, created_at, expires_at, resource, oauth_issued, oidc_issuer, oidc_subject)
       SELECT ?1, ?2, ?6, ?3, ?4, ?5, 1, ?7, ?8 FROM devices
       WHERE id = ?2 AND github_user_id = ?6 AND ?6 IS NOT NULL
         AND (oidc_issuer IS ?7 OR (oidc_issuer = ?7 AND oidc_subject = ?8))`,
    ).bind(tokenHash, consumed.device_id, new Date().toISOString(), expiresAt, resource, consumed.github_user_id, consumed.oidc_issuer, consumed.oidc_subject),
  ]);
  if (!writes[0]?.meta?.changes) return json({ error: "invalid_grant" }, 400);
  await env.DB.prepare("UPDATE oauth_clients SET last_used_at = ?1 WHERE client_id = ?2").bind(new Date().toISOString(), clientId).run();
  return json({ access_token: token, token_type: "Bearer", expires_in: TOKEN_TTL, scope: "mcp", resource });
}
