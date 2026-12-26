import { authenticate } from "./db.js";
import { createBearerToken, sha256Base64Url } from "./security.js";
import type { Env } from "./types.js";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store, private",
  "x-content-type-options": "nosniff",
};
const DEVICE_ID_PATTERN = /^[A-Z2-7]{6}$/u;
const MAX_BODY_BYTES = 4 * 1024;
const RATE_WINDOW_SECONDS = 15 * 60;
const MAX_PAIR_ATTEMPTS = 8;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}
function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
async function boundedJson(request: Request): Promise<unknown> {
  const declaredLength = Number(request.headers.get("content-length") ?? 0);
  if (declaredLength > MAX_BODY_BYTES || !request.body) throw new Error("invalid_body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new Error("body_too_large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}
export function normalizedDeviceId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toUpperCase();
  return DEVICE_ID_PATTERN.test(normalized) ? normalized : null;
}
function configuredWhitelist(env: Env): { enabled: boolean; ids: Set<string> } | null {
  const text = env.WHITELIST?.trim();
  if (!text) return { enabled: false, ids: new Set() };
  const entries = text.split(/[\s,;]+/u).filter(Boolean).map((value) => value.toUpperCase());
  if (entries.length === 0 || entries.some((value) => !DEVICE_ID_PATTERN.test(value))) return null;
  return { enabled: true, ids: new Set(entries) };
}
export function deviceIdAllowed(env: Env, deviceId: string): "allowed" | "denied" | "invalid_config" {
  const whitelist = configuredWhitelist(env);
  if (!whitelist) return "invalid_config";
  return !whitelist.enabled || whitelist.ids.has(deviceId) ? "allowed" : "denied";
}
async function reservePairAttempt(request: Request, env: Env): Promise<boolean> {
  const ip = request.headers.get("cf-connecting-ip")?.trim().slice(0, 128) || "local-development";
  const ipHash = await sha256Base64Url(`${env.PAIRING_SECRET}\u0000pair\u0000${ip}`);
  const bucketStart = Math.floor(Date.now() / (RATE_WINDOW_SECONDS * 1000)) * RATE_WINDOW_SECONDS;
  const row = await env.DB.prepare(
    `INSERT INTO github_auth_rate_limits (ip_hash, bucket_start, request_count)
     VALUES (?1, ?2, 1)
     ON CONFLICT(ip_hash, bucket_start) DO UPDATE SET request_count = request_count + 1
     WHERE request_count < ?3
     RETURNING request_count`,
  ).bind(ipHash, bucketStart, MAX_PAIR_ATTEMPTS).first<{ request_count: number }>();
  return row !== null;
}
function labelValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const label = value.trim();
  return label.length > 0 && label.length <= 80 && !/[\u0000-\u001f\u007f]/u.test(label) ? label : null;
}

export async function handleDevicePair(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...JSON_HEADERS, allow: "POST" } });
  if (!env.PAIRING_SECRET || env.PAIRING_SECRET.length < 32) return json({ error: "pairing_not_configured" }, 503);
  if (!await reservePairAttempt(request, env)) return json({ error: "rate_limited", retryAfterSeconds: RATE_WINDOW_SECONDS }, 429);
  let input: unknown;
  try {
    input = await boundedJson(request);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }
  if (!isObject(input) || Object.keys(input).some((key) => !["deviceId", "label"].includes(key))) return json({ error: "invalid_request" }, 400);
  const deviceId = normalizedDeviceId(input.deviceId);
  const label = labelValue(input.label);
  if (!deviceId || !label) return json({ error: "invalid_request" }, 400);
  const allowlist = deviceIdAllowed(env, deviceId);
  if (allowlist === "invalid_config") return json({ error: "whitelist_misconfigured" }, 503);
  if (allowlist === "denied") return json({ error: "device_id_not_allowed" }, 403);

  const id = crypto.randomUUID();
  const deviceToken = createBearerToken();
  const unusedReadToken = createBearerToken();
  const [writeHash, readHash] = await Promise.all([sha256Base64Url(deviceToken), sha256Base64Url(unusedReadToken)]);
  const now = new Date().toISOString();
  try {
    const inserted = await env.DB.prepare(
      `INSERT INTO devices (id, public_id, label, write_token_hash, read_token_hash, created_at, last_seen_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
    ).bind(id, deviceId, label, writeHash, readHash, now).run();
    if (!inserted.meta.changes) return json({ error: "pairing_failed" }, 500);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/unique|constraint/iu.test(message)) return json({ error: "device_id_in_use" }, 409);
    return json({ error: "pairing_failed" }, 500);
  }
  return json({ deviceId, deviceToken }, 201);
}

export async function handleDeviceIdUpdate(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...JSON_HEADERS, allow: "POST" } });
  const device = await authenticate(request, env, "write");
  if (!device) return json({ error: "unauthorized" }, 401);
  let input: unknown;
  try {
    input = await boundedJson(request);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }
  if (!isObject(input) || Object.keys(input).some((key) => key !== "deviceId")) return json({ error: "invalid_request" }, 400);
  const deviceId = normalizedDeviceId(input.deviceId);
  if (!deviceId) return json({ error: "invalid_device_id" }, 400);
  const allowlist = deviceIdAllowed(env, deviceId);
  if (allowlist === "invalid_config") return json({ error: "whitelist_misconfigured" }, 503);
  if (allowlist === "denied") return json({ error: "device_id_not_allowed" }, 403);
  const current = await env.DB.prepare("SELECT public_id FROM devices WHERE id = ?1").bind(device.id).first<{ public_id: string | null }>();
  if (!current) return json({ error: "device_not_found" }, 404);
  if (current.public_id === deviceId) return json({ deviceId });
  try {
    const results = await env.DB.batch([
      env.DB.prepare(
        `UPDATE devices SET public_id = ?1, last_seen_at = ?4
         WHERE id = ?2 AND public_id IS ?3
           AND NOT EXISTS (SELECT 1 FROM devices AS other WHERE other.public_id = ?1 AND other.id <> ?2)`,
      ).bind(deviceId, device.id, current.public_id, new Date().toISOString()),
      env.DB.prepare(
        `DELETE FROM oauth_sessions WHERE requested_device_id = ?1
         AND EXISTS (SELECT 1 FROM devices WHERE id = ?1 AND public_id = ?2 AND public_id IS NOT ?3)`,
      ).bind(device.id, deviceId, current.public_id),
    ]);
    if (!results[0]?.meta?.changes) {
      const duplicate = await env.DB.prepare("SELECT id FROM devices WHERE public_id = ?1 AND id <> ?2").bind(deviceId, device.id).first<{ id: string }>();
      if (duplicate) return json({ error: "device_id_in_use" }, 409);
      const latest = await env.DB.prepare("SELECT public_id FROM devices WHERE id = ?1").bind(device.id).first<{ public_id: string | null }>();
      return latest?.public_id === deviceId ? json({ deviceId }) : json({ error: "device_not_found" }, 404);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/unique|constraint/iu.test(message)) return json({ error: "device_id_in_use" }, 409);
    return json({ error: "device_id_update_failed" }, 500);
  }
  return json({ deviceId });
}
