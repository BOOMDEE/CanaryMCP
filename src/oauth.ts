import { authenticate } from "./db.js";
import { createBearerToken, decryptOAuthPairingCode, encryptOAuthPairingCode, sha256Base64Url } from "./security.js";
import { deviceIdAllowed, normalizedDeviceId } from "./device-pairing.js";
import type { Env } from "./types.js";

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store, private", "x-content-type-options": "nosniff" };
const AUTH_TTL = 10 * 60;
const TOKEN_TTL = 30 * 24 * 60 * 60;
const MAX_BODY = 16 * 1024;
const MCP_RESOURCE_PATH = "/mcp";
const OAUTH_WINDOW_SECONDS = 15 * 60;
const MAX_REGISTRATIONS_PER_IP_WINDOW = 10;
const MAX_AUTHORIZATIONS_PER_IP_WINDOW = 20;
const MAX_POLLS_PER_IP_WINDOW = 240;
const MAX_ACTIVE_SESSIONS_PER_IP = 5;
const MAX_DEVICE_CODE_ATTEMPTS = 10;
const DEVICE_CODE_WINDOW_SECONDS = 15 * 60;

export function json(data: unknown, status = 200, headers?: HeadersInit) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...headers } });
}
function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
function validClient(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._~-]{8,128}$/u.test(value);
}
function validRedirect(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash;
  } catch { return false; }
}
function validChallenge(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._~-]{43,128}$/u.test(value);
}
function validResource(value: unknown, base: URL): value is string {
  return typeof value === "string" && value === `${base.origin}${MCP_RESOURCE_PATH}`;
}
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026");
}
type OAuthRateAction = "register" | "authorize" | "poll";
function sourceIp(request: Request): string {
  return request.headers.get("cf-connecting-ip")?.trim().slice(0, 128) || "local-development";
}
async function reserveOAuthRateLimit(request: Request, env: Env, action: OAuthRateAction, limit: number): Promise<boolean> {
  const ipHash = await sha256Base64Url(`${env.PAIRING_SECRET}\u0000${sourceIp(request)}`);
  const bucketStart = Math.floor(Date.now() / (OAUTH_WINDOW_SECONDS * 1000)) * OAUTH_WINDOW_SECONDS;
  const row = await env.DB.prepare(
    `INSERT INTO oauth_rate_limits (ip_hash, action, bucket_start, request_count)
     VALUES (?1, ?2, ?3, 1)
     ON CONFLICT(ip_hash, action, bucket_start) DO UPDATE SET request_count = request_count + 1
     WHERE request_count < ?4 RETURNING request_count`,
  ).bind(ipHash, action, bucketStart, limit).first<{ request_count: number }>();
  return row !== null;
}
async function hasActiveSessionCapacity(env: Env, ipHash: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM oauth_sessions WHERE ip_hash = ?1 AND expires_at > ?2")
    .bind(ipHash, new Date().toISOString()).first<{ count: number }>();
  return row !== null && Number(row.count) < MAX_ACTIVE_SESSIONS_PER_IP;
}
async function boundedJson(request: Request): Promise<unknown> {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_BODY || !request.body) throw new RangeError("invalid_body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > MAX_BODY) { await reader.cancel(); throw new RangeError("body_too_large"); }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}
async function readForm(request: Request): Promise<FormData | null> {
  return request.formData().catch(() => null);
}
async function generateSixDigitCode(): Promise<string> {
  const range = 0x1_0000_0000;
  const limit = Math.floor(range / 1_000_000) * 1_000_000;
  while (true) {
    const value = crypto.getRandomValues(new Uint32Array(1))[0]!;
    if (value < limit) return String(value % 1_000_000).padStart(6, "0");
  }
}
async function hashPairingCode(env: Env, code: string): Promise<string> {
  return sha256Base64Url(`${env.PAIRING_SECRET}\u0000oauth-approval\u0000${code}`);
}
async function verifyOAuthClient(env: Env, clientId: string, redirectUri: string): Promise<boolean> {
  const client = await env.DB.prepare("SELECT redirect_uris FROM oauth_clients WHERE client_id = ?1").bind(clientId).first<{ redirect_uris: string }>();
  if (!client) return false;
  let redirectUris: unknown;
  try { redirectUris = JSON.parse(client.redirect_uris); } catch { redirectUris = null; }
  if (!Array.isArray(redirectUris) || !redirectUris.includes(redirectUri)) return false;
  await env.DB.prepare("UPDATE oauth_clients SET last_used_at = ?1 WHERE client_id = ?2").bind(new Date().toISOString(), clientId).run();
  return true;
}
interface AuthorizationInput {
  clientId: string;
  redirectUri: string;
  challenge: string;
  state: string;
  resource: string;
  deviceId: string;
}
function validAuthorizationFields(input: Record<string, unknown>, base: URL): AuthorizationInput | null {
  const deviceId = normalizedDeviceId(input.deviceId);
  if (!validClient(input.clientId) || !validRedirect(input.redirectUri) || !validChallenge(input.codeChallenge) ||
      typeof input.state !== "string" || input.state.length < 1 || input.state.length > 512 || !validResource(input.resource, base) || !deviceId) return null;
  return { clientId: input.clientId, redirectUri: input.redirectUri, challenge: input.codeChallenge, state: input.state, resource: input.resource, deviceId };
}
function htmlPage(fields: { clientId: string; redirectUri: string; codeChallenge: string; state: string; resource: string }): Response {
  const initial = scriptJson(fields);
  const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect CanaryMCP</title><style>body{font:16px system-ui,sans-serif;max-width:36rem;margin:12vh auto;padding:0 1.25rem;color:#171717;background:#fafafa}main{border:1px solid #ddd;border-radius:16px;padding:1.5rem;background:#fff}input,button{font:inherit;padding:.8rem;border-radius:9px;width:100%;box-sizing:border-box}input{border:1px solid #aaa;margin:.4rem 0 1rem;text-transform:uppercase;letter-spacing:.12em}button{border:0;background:#111;color:#fff;font-weight:600;cursor:pointer}button:disabled{opacity:.55}#code{font-size:2.3rem;letter-spacing:.25em;font-weight:700;margin:.75rem 0;color:#1256a0}#status{color:#444;min-height:1.5rem}</style></head><body><main><h1>Connect CanaryMCP</h1><section id="entry"><p>Enter the six-character Base32 DeviceID shown in your CanaryMCP Android app. It identifies the phone to authorize; it is not a password.</p><label for="deviceId">DeviceID</label><input id="deviceId" autocomplete="off" autocapitalize="characters" maxlength="6" pattern="[A-Za-z2-7]{6}" placeholder="ABC234"/><button id="start">Continue</button></section><section id="approval" hidden><p>Review this request and its one-time code in your CanaryMCP Android app, then explicitly approve or reject this ChatGPT connection:</p><p id="code"></p><p>The six-digit code is also shown in the app's pending-request inbox. It expires in 10 minutes and can be used once.</p></section><p id="status" role="status">Waiting for DeviceID.</p></main><script>const fields=${initial};const statusEl=document.getElementById('status');const startBtn=document.getElementById('start');const entry=document.getElementById('entry');const approval=document.getElementById('approval');const codeEl=document.getElementById('code');let sessionId='';let interval=5;function show(v){statusEl.textContent=v}document.getElementById('deviceId').addEventListener('input',e=>{e.target.value=e.target.value.toUpperCase().replace(/[^A-Z2-7]/g,'').slice(0,6)});startBtn.addEventListener('click',async()=>{const deviceId=document.getElementById('deviceId').value.trim().toUpperCase();if(!/^[A-Z2-7]{6}$/.test(deviceId)){show('Enter exactly six Base32 characters (A–Z, 2–7).');return}startBtn.disabled=true;show('Checking DeviceID and creating a one-time code…');try{const r=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...fields,deviceId})});const j=await r.json();if(!r.ok){const errors={device_id_not_allowed:'This DeviceID is not in this Worker’s allowlist.',device_id_not_found:'DeviceID not found. Check the six characters in your CanaryMCP app.',rate_limited:'Too many attempts. Wait and try again.'};show(errors[j.error]||'Could not start authorization: '+(j.error||'request failed'));startBtn.disabled=false;return}sessionId=j.sessionId;interval=Math.max(2,Number(j.intervalSeconds)||5);codeEl.textContent=j.pairingCode;entry.hidden=true;approval.hidden=false;show('Waiting for approval in the Android app…');poll()}catch{show('Could not reach the Worker. Try again.');startBtn.disabled=false}});async function poll(){try{const r=await fetch('/oauth/poll',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sessionId})});const j=await r.json();if(j.redirect){location.href=j.redirect;return}if(r.status===429){show('Worker is busy; waiting before checking again…');setTimeout(poll,Math.max(interval,Number(j.retryAfterSeconds)||interval)*1000);return}if(j.error==='access_denied'){show('You rejected this connection in the CanaryMCP app.');return}if(!r.ok||j.error){show('Authorization ended: '+(j.error||'request failed'));return}show(j.status==='pending'?'Waiting for approval in the Android app…':'Authorization is ready.');setTimeout(poll,Math.max(interval,Number(j.retryAfterSeconds)||interval)*1000)}catch{show('Network issue; retrying…');setTimeout(poll,Math.min(30,interval*2)*1000)}}</script></body></html>`;
  return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline';connect-src 'self'" } });
}

export async function handleOAuthRegistration(request: Request, env: Env) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...JSON_HEADERS, allow: "POST" } });
  if (!await reserveOAuthRateLimit(request, env, "register", MAX_REGISTRATIONS_PER_IP_WINDOW)) return json({ error: "rate_limited", retryAfterSeconds: OAUTH_WINDOW_SECONDS }, 429);
  let body: unknown;
  try { body = await boundedJson(request); } catch { return json({ error: "invalid_client_metadata" }, 400); }
  if (!object(body) || !Array.isArray(body.redirect_uris) || body.redirect_uris.length < 1 || body.redirect_uris.length > 10 || body.redirect_uris.some((value) => !validRedirect(value))) return json({ error: "invalid_client_metadata" }, 400);
  const clientId = createBearerToken();
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO oauth_clients (client_id, redirect_uris, created_at, last_used_at) VALUES (?1, ?2, ?3, ?3)").bind(clientId, JSON.stringify(body.redirect_uris), now).run();
  return json({ client_id: clientId, client_id_issued_at: Math.floor(Date.now() / 1000), redirect_uris: body.redirect_uris, grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" }, 201);
}
export function oauthMetadata(base: URL) {
  return json({ issuer: base.origin, authorization_endpoint: `${base.origin}/oauth/authorize`, token_endpoint: `${base.origin}/oauth/token`, registration_endpoint: `${base.origin}/oauth/register`, response_types_supported: ["code"], grant_types_supported: ["authorization_code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], resource_indicators_supported: true });
}
export function resourceMetadata(base: URL) {
  return json({ resource: `${base.origin}${MCP_RESOURCE_PATH}`, authorization_servers: [base.origin], bearer_methods_supported: ["header"] });
}

async function authorizeGet(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const fields = {
    clientId: url.searchParams.get("client_id"),
    redirectUri: url.searchParams.get("redirect_uri"),
    codeChallenge: url.searchParams.get("code_challenge"),
    state: url.searchParams.get("state"),
    resource: url.searchParams.get("resource"),
  };
  if (url.searchParams.get("response_type") !== "code" || url.searchParams.get("code_challenge_method") !== "S256") return json({ error: "invalid_request" }, 400);
  const validated = validAuthorizationFields({ ...fields, deviceId: "AAAAAA" }, url);
  if (!validated) return json({ error: "invalid_request" }, 400);
  if (!await verifyOAuthClient(env, validated.clientId, validated.redirectUri)) return json({ error: "invalid_client_or_redirect_uri" }, 400);
  if (!env.PAIRING_SECRET || env.PAIRING_SECRET.length < 32) return json({ error: "oauth_not_configured" }, 503);
  const ipHash = await sha256Base64Url(`${env.PAIRING_SECRET}\u0000${sourceIp(request)}`);
  if (!await hasActiveSessionCapacity(env, ipHash)) return json({ error: "rate_limited", retryAfterSeconds: OAUTH_WINDOW_SECONDS }, 429);
  const pageFields = { clientId: validated.clientId, redirectUri: validated.redirectUri, codeChallenge: validated.challenge, state: validated.state, resource: validated.resource };
  return htmlPage(pageFields);
}
async function authorizePost(request: Request, env: Env): Promise<Response> {
  if (!await reserveOAuthRateLimit(request, env, "authorize", MAX_AUTHORIZATIONS_PER_IP_WINDOW)) return json({ error: "rate_limited", retryAfterSeconds: OAUTH_WINDOW_SECONDS }, 429);
  let body: unknown;
  try { body = await boundedJson(request); } catch { return json({ error: "invalid_request" }, 400); }
  if (!object(body) || Object.keys(body).some((key) => !["clientId", "redirectUri", "codeChallenge", "state", "resource", "deviceId"].includes(key))) return json({ error: "invalid_request" }, 400);
  const fields = validAuthorizationFields(body, new URL(request.url));
  if (!fields) return json({ error: "invalid_request" }, 400);
  if (!env.PAIRING_SECRET || env.PAIRING_SECRET.length < 32) return json({ error: "oauth_not_configured" }, 503);
  const allowlist = deviceIdAllowed(env, fields.deviceId);
  if (allowlist === "invalid_config") return json({ error: "whitelist_misconfigured" }, 503);
  if (allowlist === "denied") return json({ error: "device_id_not_allowed" }, 403);
  if (!await verifyOAuthClient(env, fields.clientId, fields.redirectUri)) return json({ error: "invalid_client_or_redirect_uri" }, 400);
  const target = await env.DB.prepare("SELECT id FROM devices WHERE public_id = ?1").bind(fields.deviceId).first<{ id: string }>();
  if (!target) return json({ error: "device_id_not_found" }, 404);
  const ipHash = await sha256Base64Url(`${env.PAIRING_SECRET}\u0000${sourceIp(request)}`);
  if (!await hasActiveSessionCapacity(env, ipHash)) return json({ error: "rate_limited", retryAfterSeconds: OAUTH_WINDOW_SECONDS }, 429);

  const now = new Date();
  const expiresAt = new Date(now.getTime() + AUTH_TTL * 1000).toISOString();
  const intervalSeconds = 5;
  const nextPollAt = new Date(now.getTime() + intervalSeconds * 1000).toISOString();
  const sessionId = crypto.randomUUID();
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const pairingCode = await generateSixDigitCode();
    const pairingCodeHash = await hashPairingCode(env, pairingCode);
    const pairingCodeEncrypted = await encryptOAuthPairingCode(pairingCode, env.PAIRING_SECRET, sessionId);
    const inserted = await env.DB.prepare(
      `INSERT INTO oauth_sessions (id, client_id, redirect_uri, state, code_challenge, resource, ip_hash, device_code_encrypted, expires_at, next_poll_at, interval_seconds, requested_device_id, pairing_code_hash, pairing_code_encrypted)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, '', ?8, ?9, ?10, ?11, ?12, ?13
       WHERE NOT EXISTS (SELECT 1 FROM oauth_sessions WHERE pairing_code_hash = ?12)`,
    ).bind(sessionId, fields.clientId, fields.redirectUri, fields.state, fields.challenge, fields.resource, ipHash, expiresAt, nextPollAt, intervalSeconds, target.id, pairingCodeHash, pairingCodeEncrypted).run();
    if (inserted.meta.changes) return json({ sessionId, pairingCode, expiresIn: AUTH_TTL, intervalSeconds }, 201);
  }
  return json({ error: "pairing_code_unavailable" }, 503);
}
export async function handleOAuthAuthorize(request: Request, env: Env) {
  if (request.method === "GET") {
    if (!await reserveOAuthRateLimit(request, env, "authorize", MAX_AUTHORIZATIONS_PER_IP_WINDOW)) return json({ error: "rate_limited", retryAfterSeconds: OAUTH_WINDOW_SECONDS }, 429);
    return authorizeGet(request, env);
  }
  if (request.method === "POST") return authorizePost(request, env);
  return new Response(null, { status: 405, headers: { ...JSON_HEADERS, allow: "GET, POST" } });
}
async function reserveDeviceApprovalAttempt(env: Env, deviceId: string): Promise<boolean> {
  const bucketStart = Math.floor(Date.now() / (DEVICE_CODE_WINDOW_SECONDS * 1000)) * DEVICE_CODE_WINDOW_SECONDS;
  const row = await env.DB.prepare(
    `INSERT INTO oauth_device_pair_limits (device_id, bucket_start, request_count)
     VALUES (?1, ?2, 1)
     ON CONFLICT(device_id, bucket_start) DO UPDATE SET request_count = request_count + 1
     WHERE request_count < ?3 RETURNING request_count`,
  ).bind(deviceId, bucketStart, MAX_DEVICE_CODE_ATTEMPTS).first<{ request_count: number }>();
  return row !== null;
}
async function reserveDeviceRequestList(env: Env, deviceId: string): Promise<boolean> {
  const bucketStart = Math.floor(Date.now() / 60_000) * 60;
  await env.DB.prepare("DELETE FROM oauth_device_request_limits WHERE bucket_start < ?1").bind(bucketStart - 120).run();
  const row = await env.DB.prepare(
    `INSERT INTO oauth_device_request_limits (device_id, bucket_start, request_count)
     VALUES (?1, ?2, 1)
     ON CONFLICT(device_id, bucket_start) DO UPDATE SET request_count = request_count + 1
     WHERE request_count < 30 RETURNING request_count`,
  ).bind(deviceId, bucketStart).first<{ request_count: number }>();
  return row !== null;
}
export async function handleOAuthDeviceApprove(request: Request, env: Env) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...JSON_HEADERS, allow: "POST" } });
  const device = await authenticate(request, env, "write");
  if (!device) return json({ error: "unauthorized" }, 401);
  let body: unknown;
  try { body = await boundedJson(request); } catch { return json({ error: "invalid_request" }, 400); }
  if (!object(body)) return json({ error: "invalid_request" }, 400);
  const legacy = Object.keys(body).length === 1 && typeof body.code === "string";
  const modern = Object.keys(body).every((key) => ["requestId", "code", "decision"].includes(key)) &&
    typeof body.requestId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(body.requestId) &&
    (body.decision === "approve" || body.decision === "reject") && typeof body.code === "string";
  if ((!legacy && !modern) || typeof body.code !== "string" || !/^\d{6}$/u.test(body.code)) return json({ error: "invalid_request" }, 400);
  if (!await reserveDeviceApprovalAttempt(env, device.id)) return json({ error: "rate_limited", retryAfterSeconds: DEVICE_CODE_WINDOW_SECONDS }, 429);
  const codeHash = await hashPairingCode(env, body.code);
  const now = new Date().toISOString();
  const where = modern ? "id = ?4 AND" : "";
  const binds = modern ? [device.id, now, codeHash, body.requestId] : [device.id, now, codeHash];
  if (modern && body.decision === "reject") {
    const rejected = await env.DB.prepare(
      `UPDATE oauth_sessions SET device_rejected_at = ?2, pairing_code_hash = NULL, pairing_code_encrypted = NULL
       WHERE ${where} pairing_code_hash = ?3 AND requested_device_id = ?1 AND device_id IS NULL AND device_approved_at IS NULL AND device_rejected_at IS NULL AND expires_at > ?2`,
    ).bind(...binds).run();
    return rejected.meta.changes ? json({ ok: true, rejected: true }) : json({ error: "invalid_or_expired_code" }, 410);
  }
  const updated = await env.DB.prepare(
    `UPDATE oauth_sessions SET device_id = ?1, device_approved_at = ?2, pairing_code_hash = NULL, pairing_code_encrypted = NULL
     WHERE ${where} pairing_code_hash = ?3 AND requested_device_id = ?1 AND device_id IS NULL AND device_approved_at IS NULL AND device_rejected_at IS NULL AND expires_at > ?2`,
  ).bind(...binds).run();
  return updated.meta.changes ? json({ ok: true, approved: true }) : json({ error: "invalid_or_expired_code" }, 410);
}

export async function handleOAuthDeviceRequests(request: Request, env: Env) {
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { ...JSON_HEADERS, allow: "GET" } });
  const device = await authenticate(request, env, "write");
  if (!device) return json({ error: "unauthorized" }, 401);
  if (!await reserveDeviceRequestList(env, device.id)) return json({ error: "rate_limited", retryAfterSeconds: 60 }, 429);
  const now = new Date().toISOString();
  const rows = await env.DB.prepare(
    `SELECT id, redirect_uri, expires_at, pairing_code_encrypted
     FROM oauth_sessions
     WHERE requested_device_id = ?1 AND device_id IS NULL AND device_approved_at IS NULL AND device_rejected_at IS NULL
       AND expires_at > ?2 AND pairing_code_encrypted IS NOT NULL AND pairing_code_hash IS NOT NULL
     ORDER BY expires_at ASC LIMIT 20`,
  ).bind(device.id, now).all<{ id: string; redirect_uri: string; expires_at: string; pairing_code_encrypted: string }>();
  const requests = [];
  for (const row of rows.results) {
    try {
      const code = await decryptOAuthPairingCode(row.pairing_code_encrypted, env.PAIRING_SECRET, row.id);
      requests.push({ requestId: row.id, clientHost: new URL(row.redirect_uri).hostname, code, expiresAt: row.expires_at });
    } catch { /* Never return a request whose ciphertext cannot be authenticated. */ }
  }
  return json({ requests });
}
export async function handleOAuthPoll(request: Request, env: Env) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...JSON_HEADERS, allow: "POST" } });
  if (!await reserveOAuthRateLimit(request, env, "poll", MAX_POLLS_PER_IP_WINDOW)) return json({ error: "rate_limited", retryAfterSeconds: OAUTH_WINDOW_SECONDS }, 429);
  let body: unknown;
  try { body = await boundedJson(request); } catch { return json({ error: "invalid_request" }, 400); }
  if (!object(body) || Object.keys(body).some((key) => key !== "sessionId") || typeof body.sessionId !== "string" || !/^[0-9a-f-]{36}$/iu.test(body.sessionId)) return json({ error: "invalid_request" }, 400);
  const now = new Date().toISOString();
  const existing = await env.DB.prepare("SELECT * FROM oauth_sessions WHERE id = ?1").bind(body.sessionId).first<any>();
  if (!existing) return json({ error: "invalid_session" }, 410);
  if (existing.expires_at <= now) {
    await env.DB.prepare("DELETE FROM oauth_sessions WHERE id = ?1 AND expires_at <= ?2").bind(body.sessionId, now).run();
    return json({ error: "session_expired" }, 410);
  }
  if (existing.device_rejected_at) {
    await env.DB.prepare("DELETE FROM oauth_sessions WHERE id = ?1 AND device_rejected_at IS NOT NULL").bind(body.sessionId).run();
    return json({ error: "access_denied" }, 403);
  }
  const session = await env.DB.prepare(
    `UPDATE oauth_sessions SET next_poll_at = strftime('%Y-%m-%dT%H:%M:%fZ', julianday(?1) + interval_seconds / 86400.0)
     WHERE id = ?2 AND expires_at > ?1 AND next_poll_at <= ?1 RETURNING *`,
  ).bind(now, body.sessionId).first<any>();
  if (!session) {
    const waiting = await env.DB.prepare("SELECT interval_seconds, next_poll_at, device_rejected_at FROM oauth_sessions WHERE id = ?1 AND expires_at > ?2").bind(body.sessionId, now).first<{ interval_seconds: number; next_poll_at: string; device_rejected_at: string | null }>();
    if (waiting?.device_rejected_at) {
      await env.DB.prepare("DELETE FROM oauth_sessions WHERE id = ?1 AND device_rejected_at IS NOT NULL").bind(body.sessionId).run();
      return json({ error: "access_denied" }, 403);
    }
    const retry = waiting?.next_poll_at ? Math.max(waiting.interval_seconds, Math.ceil((Date.parse(waiting.next_poll_at) - Date.parse(now)) / 1000)) : (waiting?.interval_seconds ?? 5);
    return json({ status: "pending", retryAfterSeconds: retry }, 202);
  }
  if (session.device_rejected_at) {
    await env.DB.prepare("DELETE FROM oauth_sessions WHERE id = ?1 AND device_rejected_at IS NOT NULL").bind(body.sessionId).run();
    return json({ error: "access_denied" }, 403);
  }
  if (!session.device_id || !session.device_approved_at) return json({ status: "pending", intervalSeconds: session.interval_seconds, retryAfterSeconds: session.interval_seconds }, 202);
  const verifier = createBearerToken();
  const hash = await sha256Base64Url(verifier);
  const codeExpires = new Date(Date.now() + 60_000).toISOString();
  const issued = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, resource, device_id, expires_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
       WHERE EXISTS (SELECT 1 FROM oauth_sessions WHERE id = ?8 AND device_id = ?6 AND device_approved_at IS NOT NULL AND expires_at > ?9)`,
    ).bind(hash, session.client_id, session.redirect_uri, session.code_challenge, session.resource, session.device_id, codeExpires, session.id, now),
    env.DB.prepare("DELETE FROM oauth_sessions WHERE id = ?1 AND device_id = ?2 AND device_approved_at IS NOT NULL").bind(session.id, session.device_id),
  ]);
  if (!issued[0]?.meta?.changes) return json({ error: "invalid_session" }, 410);
  const redirect = new URL(session.redirect_uri);
  redirect.searchParams.set("code", verifier);
  redirect.searchParams.set("state", session.state);
  return json({ redirect: redirect.toString() });
}
export async function handleOAuthToken(request: Request, env: Env) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...JSON_HEADERS, allow: "POST" } });
  const form = await readForm(request);
  if (!form || form.get("grant_type") !== "authorization_code") return json({ error: "invalid_request" }, 400);
  const clientId = form.get("client_id");
  const redirectUri = form.get("redirect_uri");
  const verifier = form.get("code");
  const challenge = form.get("code_verifier");
  const resource = form.get("resource");
  if (!validClient(clientId) || !validRedirect(redirectUri) || typeof verifier !== "string" || !validChallenge(challenge) || typeof resource !== "string") return json({ error: "invalid_request" }, 400);
  const hash = await sha256Base64Url(verifier);
  const row = await env.DB.prepare(
    "SELECT code_hash, client_id, redirect_uri, code_challenge, resource, device_id FROM oauth_codes WHERE code_hash = ?1 AND client_id = ?2 AND redirect_uri = ?3 AND resource = ?4 AND expires_at > ?5",
  ).bind(hash, clientId, redirectUri, resource, new Date().toISOString()).first<{ code_hash: string; client_id: string; redirect_uri: string; code_challenge: string; resource: string; device_id: string }>();
  if (!row || await sha256Base64Url(challenge) !== row.code_challenge) return json({ error: "invalid_grant" }, 400);
  const consumed = await env.DB.prepare(
    "DELETE FROM oauth_codes WHERE code_hash = ?1 AND client_id = ?2 AND redirect_uri = ?3 AND resource = ?4 AND code_challenge = ?5 RETURNING device_id",
  ).bind(hash, clientId, redirectUri, resource, row.code_challenge).first<{ device_id: string }>();
  if (!consumed) return json({ error: "invalid_grant" }, 400);
  const token = createBearerToken();
  const tokenHash = await sha256Base64Url(token);
  const expiresAt = new Date(Date.now() + TOKEN_TTL * 1000).toISOString();
  const issued = await env.DB.prepare(
    `INSERT INTO device_mcp_tokens (token_hash, device_id, github_user_id, created_at, expires_at, resource, oauth_issued)
     SELECT ?1, ?2, '', ?3, ?4, ?5, 1 FROM devices WHERE id = ?2`,
  ).bind(tokenHash, consumed.device_id, new Date().toISOString(), expiresAt, resource).run();
  if (!issued.meta.changes) return json({ error: "invalid_grant" }, 400);
  await env.DB.prepare("UPDATE oauth_clients SET last_used_at = ?1 WHERE client_id = ?2").bind(new Date().toISOString(), clientId).run();
  return json({ access_token: token, token_type: "Bearer", expires_in: TOKEN_TTL, scope: "mcp", resource });
}
