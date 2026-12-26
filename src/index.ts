import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { authenticate, authenticateDeviceForRevocation, consumeActionResult, getAction, getContext, getWebhook, listContext, listWebhookDeliveries, nextAction, toPublicContext, touchDevice } from "./db.js";
import { ACTIONS, resultWithinLimit, validateActionRequest, validateActionResult, type DeviceAction } from "./actions.js";
import { decryptWebhookConfig, encryptWebhookConfig, signWebhookBody } from "./security.js";
import { handleDeviceIdUpdate, handleDevicePair } from "./device-pairing.js";
import { handleOAuthAuthorize, handleOAuthDeviceApprove, handleOAuthDeviceRequests, handleOAuthPoll, handleOAuthRegistration, handleOAuthToken, oauthMetadata, resourceMetadata } from "./oauth.js";
import { handleGitHubReauth, handleVoidNexusCallback, handleVoidNexusLinkConfirm, handleVoidNexusLinkStart, handleVoidNexusPairConfirm, handleVoidNexusPairStart, handleVoidNexusProviders, handleVoidNexusStatus } from "./voidnexus-auth.js";
import { isContextCategory, validateContextInput, validateWebhookConfiguration, validateWebhookMessage } from "./validation.js";
import { CONTEXT_CATEGORIES, type ContextCategory, type Env } from "./types.js";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store, private",
  "x-content-type-options": "nosniff",
};
const MAX_CONTEXT_BODY = 40 * 1024;
const MAX_WEBHOOK_CONFIG_BODY = 8 * 1024;
const MAX_ACTION_BODY = 8 * 1024;
const RETENTION_DAYS = 7;
const OAUTH_CLIENT_IDLE_DAYS = 180;

function json(data: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...extraHeaders } });
}

function actionPublic(row: { id: string; action: string; args_json: string | null; result_json: string | null; status: string; created_at: string; expires_at: string; completed_at: string | null; result_consumed_at: string | null }) {
  let args: unknown;
  let result: unknown;
  try { if (row.args_json !== null) args = JSON.parse(row.args_json); } catch { /* fail closed */ }
  try { if (row.result_json !== null) result = JSON.parse(row.result_json); } catch { /* fail closed */ }
  return { requestId: row.id, action: row.action, ...(args === undefined ? {} : { args }), status: row.status, createdAt: row.created_at, expiresAt: row.expires_at, completedAt: row.completed_at, resultConsumedAt: row.result_consumed_at, ...(result === undefined ? {} : { result }) };
}

function mcpOriginAllowed(request: Request, env: Env): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  const allowed = new Set([new URL(request.url).origin, "https://chatgpt.com"]);
  for (const value of (env.MCP_ALLOWED_ORIGINS ?? "").split(",")) {
    const candidate = value.trim();
    if (!candidate) continue;
    try { const url = new URL(candidate); if (url.protocol === "https:" || url.protocol === "http:") allowed.add(url.origin); } catch { /* ignore malformed configuration */ }
  }
  return allowed.has(origin);
}

function methodNotAllowed(allow: string): Response {
  return new Response(JSON.stringify({ error: "method_not_allowed" }), {
    status: 405,
    headers: { ...JSON_HEADERS, allow },
  });
}

async function readJsonBounded(request: Request, maxBytes: number): Promise<unknown> {
  const declaredLength = Number(request.headers.get("content-length") ?? 0);
  if (declaredLength > maxBytes) throw new RangeError("body_too_large");
  if (!request.body) throw new SyntaxError("missing_body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel();
      throw new RangeError("body_too_large");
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

const MAX_SCREENSHOT_BYTES = 1_048_576;
const SCREENSHOT_RETENTION_MS = 24 * 60 * 60_000;

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) { offset++; continue; }
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 1 >= bytes.length) break;
    const length = (bytes[offset] << 8) | bytes[offset + 1];
    if (length < 2 || offset + length > bytes.length) break;
    const sof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
    if (sof && length >= 7) {
      const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
      const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
      return width > 0 && height > 0 && width <= 4096 && height <= 4096 ? { width, height } : null;
    }
    offset += length;
  }
  return null;
}

async function readBinaryBounded(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (!Number.isInteger(declared) || declared <= 0 || declared > maxBytes) throw new RangeError("body_too_large");
  if (!request.body) throw new SyntaxError("missing_body");
  const reader = request.body.getReader(); const chunks: Uint8Array[] = []; let length = 0;
  while (true) { const { done, value } = await reader.read(); if (done) break; length += value.byteLength; if (length > maxBytes) { await reader.cancel(); throw new RangeError("body_too_large"); } chunks.push(value); }
  if (length !== declared) throw new RangeError("invalid_length");
  const bytes = new Uint8Array(length); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; } return bytes;
}

async function writeScreenshot(request: Request, env: Env, deviceId: string, id: string): Promise<Response> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(id)) return json({ error: "invalid_request_id" }, 400);
  if (request.headers.get("content-type")?.toLowerCase().split(";", 1)[0] !== "image/jpeg") return json({ error: "invalid_content_type" }, 415);
  const row = await getAction(env, deviceId, id);
  if (!row || row.action !== "screen.capture" || row.status !== "pending" || row.expires_at <= new Date().toISOString()) return json({ error: "not_found" }, 404);
  let bytes: Uint8Array; try { bytes = await readBinaryBounded(request, MAX_SCREENSHOT_BYTES); } catch (error) { return json({ error: error instanceof RangeError ? "invalid_image_size" : "invalid_image" }, 400); }
  const dimensions = jpegDimensions(bytes); if (!dimensions) return json({ error: "invalid_jpeg" }, 400);
  const assetId = crypto.randomUUID(); const objectKey = crypto.randomUUID(); const now = new Date(); const expiresAt = new Date(now.getTime() + SCREENSHOT_RETENTION_MS).toISOString();
  try {
    await env.SCREENSHOTS!.put(objectKey, bytes, { httpMetadata: { contentType: "image/jpeg" } });
    const result = { assetId, uri: `r2://canary-mcp-screenshots/${assetId}`, mimeType: "image/jpeg", width: dimensions.width, height: dimensions.height, sizeBytes: bytes.byteLength };
    const batch = await env.DB.batch([
      env.DB.prepare("INSERT INTO screenshot_assets (asset_id, device_id, request_id, object_key, mime_type, width, height, size, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, 'image/jpeg', ?5, ?6, ?7, ?8, ?9)").bind(assetId, deviceId, id, objectKey, dimensions.width, dimensions.height, bytes.byteLength, now.toISOString(), expiresAt),
      env.DB.prepare("UPDATE device_action_requests SET status = 'completed', result_json = ?1, args_json = NULL, completed_at = ?2 WHERE id = ?3 AND device_id = ?4 AND status = 'pending'").bind(JSON.stringify(result), now.toISOString(), id, deviceId),
    ]);
    if (batch[1]?.meta.changes !== 1) {
      await env.DB.prepare("DELETE FROM screenshot_assets WHERE asset_id = ?1").bind(assetId).run();
      await env.SCREENSHOTS!.delete(objectKey);
      return json({ error: "already_closed" }, 409);
    }
    return json({ ok: true, status: "completed", result });
  } catch { await env.SCREENSHOTS!.delete(objectKey); return json({ error: "storage_failed" }, 503); }
}

async function getScreenshot(env: Env, deviceId: string, assetId: string): Promise<{ body: ArrayBuffer; mimeType: string } | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(assetId)) return null;
  const row = await env.DB.prepare("SELECT object_key, mime_type FROM screenshot_assets WHERE asset_id = ?1 AND device_id = ?2 AND expires_at > ?3").bind(assetId, deviceId, new Date().toISOString()).first<{ object_key: string; mime_type: string }>();
  if (!row) return null; const object = await env.SCREENSHOTS!.get(row.object_key); if (!object) return null;
  return { body: await object.arrayBuffer(), mimeType: row.mime_type };
}

async function writeContext(request: Request, env: Env, deviceId: string): Promise<Response> {
  let input: unknown;
  try {
    input = await readJsonBounded(request, MAX_CONTEXT_BODY);
  } catch (error) {
    return json({ error: error instanceof RangeError ? "body_too_large" : "invalid_json" }, 400);
  }
  const validated = validateContextInput(input);
  if (!validated) return json({ error: "invalid_context" }, 400);
  const expiresAt = new Date(Date.now() + RETENTION_DAYS * 24 * 60 * 60_000).toISOString();
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO context_latest (device_id, category, payload_json, captured_at, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(device_id, category) DO UPDATE SET
       payload_json = excluded.payload_json,
       captured_at = excluded.captured_at,
       expires_at = excluded.expires_at`,
  ).bind(deviceId, validated.category, JSON.stringify(validated.payload), validated.capturedAt, expiresAt).run();
  await touchDevice(env, deviceId);
  return json({ ok: true, category: validated.category, capturedAt: validated.capturedAt, expiresAt: expiresAt, storedAt: now }, 202);
}

async function configureWebhook(request: Request, env: Env, deviceId: string): Promise<Response> {
  if (!env.WEBHOOK_ENCRYPTION_KEY) return json({ error: "webhook_not_configured" }, 503);
  let input: unknown;
  try {
    input = await readJsonBounded(request, MAX_WEBHOOK_CONFIG_BODY);
  } catch (error) {
    return json({ error: error instanceof RangeError ? "body_too_large" : "invalid_json" }, 400);
  }
  const config = validateWebhookConfiguration(input);
  if (!config) return json({ error: "invalid_webhook_config" }, 400);
  const encrypted = await encryptWebhookConfig(JSON.stringify(config), env.WEBHOOK_ENCRYPTION_KEY, deviceId);
  const updatedAt = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO device_webhooks (device_id, encrypted_config, enabled, updated_at)
     VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(device_id) DO UPDATE SET
       encrypted_config = excluded.encrypted_config,
       enabled = excluded.enabled,
       updated_at = excluded.updated_at`,
  ).bind(deviceId, encrypted, config.enabled ? 1 : 0, updatedAt).run();
  return json({ ok: true, configured: true, enabled: config.enabled, updatedAt }, 200);
}

async function webhookStatus(env: Env, deviceId: string): Promise<Response> {
  const row = await getWebhook(env, deviceId);
  return json({
    configured: row !== null,
    enabled: row?.enabled === 1,
    updatedAt: row?.updated_at ?? null,
  });
}

async function deleteWebhook(env: Env, deviceId: string): Promise<Response> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM device_webhooks WHERE device_id = ?1").bind(deviceId),
    env.DB.prepare("DELETE FROM webhook_deliveries WHERE device_id = ?1").bind(deviceId),
    env.DB.prepare("DELETE FROM webhook_rate_limits WHERE device_id = ?1").bind(deviceId),
  ]);
  return json({ ok: true, deleted: true });
}

async function reserveWebhookLimit(env: Env, deviceId: string): Promise<boolean> {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const minuteStart = Math.floor(nowSeconds / 60) * 60;
  const hourStart = Math.floor(nowSeconds / 3600) * 3600;
  const reserved = await env.DB.prepare(
    `WITH current_counts AS (
       SELECT
         COALESCE((SELECT request_count FROM webhook_rate_limits WHERE device_id = ?1 AND window_seconds = 60 AND bucket_start = ?2), 0) AS minute_count,
         COALESCE((SELECT request_count FROM webhook_rate_limits WHERE device_id = ?1 AND window_seconds = 3600 AND bucket_start = ?3), 0) AS hour_count
     ), allowed AS (
       SELECT minute_count < 5 AND hour_count < 20 AS can_send FROM current_counts
     )
     INSERT INTO webhook_rate_limits (device_id, window_seconds, bucket_start, request_count)
     SELECT ?1, 60, ?2, 1 FROM allowed WHERE can_send
     UNION ALL
     SELECT ?1, 3600, ?3, 1 FROM allowed WHERE can_send
     ON CONFLICT(device_id, window_seconds, bucket_start) DO UPDATE SET
       request_count = request_count + 1
     WHERE request_count < CASE window_seconds WHEN 60 THEN 5 ELSE 20 END
     RETURNING window_seconds, request_count`,
  ).bind(deviceId, minuteStart, hourStart).all<{ window_seconds: number; request_count: number }>();
  return reserved.results.length === 2;
}

function webhookToolResult(text: string, structuredContent: Record<string, unknown>, isError = false) {
  return { content: [{ type: "text" as const, text }], structuredContent, isError };
}

async function sendConfiguredWebhook(
  env: Env,
  device: { id: string; label: string },
  messageInput: unknown,
) {
  const message = validateWebhookMessage(messageInput);
  if (!message) return webhookToolResult("Invalid message: provide only a short title and plain-text message.", { delivered: false }, true);
  const row = await getWebhook(env, device.id);
  if (!row || row.enabled !== 1) {
    return webhookToolResult("Webhook sending is not enabled by the paired device owner.", { delivered: false, enabled: false }, true);
  }
  if (!env.WEBHOOK_ENCRYPTION_KEY) {
    return webhookToolResult("Webhook delivery is unavailable because server encryption is not configured.", { delivered: false }, true);
  }
  let config: ReturnType<typeof validateWebhookConfiguration>;
  try {
    config = validateWebhookConfiguration(JSON.parse(await decryptWebhookConfig(row.encrypted_config, env.WEBHOOK_ENCRYPTION_KEY, device.id)));
  } catch {
    config = null;
  }
  if (!config?.enabled) {
    return webhookToolResult("Webhook configuration is unavailable; update it in the paired Android app.", { delivered: false }, true);
  }
  if (!(await reserveWebhookLimit(env, device.id))) {
    return webhookToolResult("Webhook rate limit reached (maximum 5 per minute and 20 per hour per device).", { delivered: false, rateLimited: true }, true);
  }

  const deliveryId = crypto.randomUUID();
  const sentAt = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO webhook_deliveries (id, device_id, created_at, status_code, success) VALUES (?1, ?2, ?3, 0, 0)",
  ).bind(deliveryId, device.id, sentAt).run();

  const body = JSON.stringify({
    event: "canarymcp.message",
    deliveryId,
    sentAt,
    message,
  });
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-canarymcp-event": "message",
  });
  if (config.signingSecret) headers.set("x-canarymcp-signature", await signWebhookBody(body, config.signingSecret));

  let statusCode = 0;
  let delivered = false;
  try {
    const response = await fetch(config.url, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
    });
    statusCode = response.status;
    delivered = statusCode >= 200 && statusCode < 300;
    try { await response.body?.cancel(); } catch { /* discard upstream response bodies */ }
  } catch {
    statusCode = 0;
    delivered = false;
  }
  await env.DB.prepare(
    "UPDATE webhook_deliveries SET status_code = ?1, success = ?2 WHERE id = ?3 AND device_id = ?4",
  ).bind(statusCode, delivered ? 1 : 0, deliveryId, device.id).run();
  const result = { deliveryId, delivered, httpStatus: statusCode || null, sentAt };
  const text = delivered
    ? `Webhook delivered (HTTP ${statusCode}).`
    : statusCode === 0
      ? "Webhook delivery failed or timed out; the destination URL and response body were not exposed."
      : `Webhook destination returned HTTP ${statusCode}; redirects are not followed.`;
  return webhookToolResult(text, result, !delivered);
}

async function enqueueAction(request: Request, env: Env, deviceId: string): Promise<Response> {
  let input: unknown;
  try { input = await readJsonBounded(request, MAX_ACTION_BODY); } catch (error) {
    return json({ error: error instanceof RangeError ? "body_too_large" : "invalid_json" }, 400);
  }
  const validated = validateActionRequest(input);
  if (!validated) return json({ error: "invalid_action" }, 400);
  const now = new Date();
  const row = { id: crypto.randomUUID(), createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + 2 * 60_000).toISOString() };
  try {
    await env.DB.prepare("UPDATE device_action_requests SET status = 'expired', args_json = NULL, completed_at = ?1 WHERE device_id = ?2 AND status = 'pending' AND expires_at <= ?1")
      .bind(row.createdAt, deviceId).run();
    await env.DB.prepare("INSERT INTO device_action_requests (id, device_id, action, args_json, status, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6)")
      .bind(row.id, deviceId, validated.action, JSON.stringify(validated.args), row.createdAt, row.expiresAt).run();
  } catch (error) {
    if (String(error).toLowerCase().includes("unique")) return json({ error: "action_pending" }, 409);
    throw error;
  }
  return json({ requestId: row.id, action: validated.action, status: "pending", createdAt: row.createdAt, expiresAt: row.expiresAt }, 202);
}

async function readActionResult(env: Env, deviceId: string, id: string): Promise<Response> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(id)) return json({ error: "invalid_request_id" }, 400);
  const row = await consumeActionResult(env, deviceId, id);
  return row ? json(actionPublic(row)) : json({ error: "not_found" }, 404);
}

function deviceActionFilter(url: URL): DeviceAction[] | null | undefined {
  const raw = url.searchParams.get("actions");
  if (raw === null) return undefined;
  const actions = raw.split(",");
  if (actions.length === 0 || actions.some((action) => !(ACTIONS as readonly string[]).includes(action)) || new Set(actions).size !== actions.length) return null;
  return actions as DeviceAction[];
}

async function getDeviceAction(env: Env, deviceId: string, allowedActions?: readonly DeviceAction[]): Promise<Response> {
  const row = await nextAction(env, deviceId, allowedActions);
  if (!row) return json({ request: null });
  let args: unknown = {};
  try { args = row.args_json === null ? {} : JSON.parse(row.args_json); } catch { return json({ request: null }); }
  return json({ request: { requestId: row.id, action: row.action, args, status: row.status, createdAt: row.created_at, expiresAt: row.expires_at } });
}

async function writeDeviceActionResult(request: Request, env: Env, deviceId: string, id: string): Promise<Response> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(id)) return json({ error: "invalid_request_id" }, 400);
  let input: unknown;
  try { input = await readJsonBounded(request, 32 * 1024 + 2048); } catch (error) {
    return json({ error: error instanceof RangeError ? "body_too_large" : "invalid_json" }, 400);
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) return json({ error: "invalid_result" }, 400);
  const body = input as Record<string, unknown>;
  if (Object.keys(body).some((key) => !["status", "result"].includes(key)) || !["completed", "denied", "failed"].includes(String(body.status))) return json({ error: "invalid_result" }, 400);
  const row = await getAction(env, deviceId, id);
  if (!row) return json({ error: "not_found" }, 404);
  const status = body.status as "completed" | "denied" | "failed";
  const result = body.result === undefined ? {} : body.result;
  const validated = validateActionResult(row.action as DeviceAction, result);
  if (status === "completed" && (!validated || !resultWithinLimit(result))) return json({ error: "invalid_result" }, 400);
  if (status === "completed" && row.action === "screen.capture") {
    const assetId = String(validated!.assetId);
    const asset = await env.DB.prepare("SELECT mime_type, width, height, size FROM screenshot_assets WHERE asset_id = ?1 AND device_id = ?2 AND request_id = ?3 AND expires_at > ?4")
      .bind(assetId, deviceId, id, new Date().toISOString())
      .first<{ mime_type: string; width: number; height: number; size: number }>();
    if (!asset || validated!.uri !== `r2://canary-mcp-screenshots/${assetId}` || validated!.mimeType !== asset.mime_type || validated!.width !== asset.width || validated!.height !== asset.height || validated!.sizeBytes !== asset.size) return json({ error: "invalid_result" }, 400);
  }
  if (status !== "completed" && body.result !== undefined && (!validateActionResult(row.action as DeviceAction, result) || !resultWithinLimit(result))) return json({ error: "invalid_result" }, 400);
  const stored = body.result === undefined ? null : JSON.stringify(result);
  const completedAt = new Date().toISOString();
  const updated = await env.DB.prepare("UPDATE device_action_requests SET status = ?1, result_json = ?2, args_json = NULL, completed_at = ?3 WHERE id = ?4 AND device_id = ?5 AND status = 'pending'")
    .bind(status, stored, completedAt, id, deviceId).run();
  if (!updated.meta.changes) return json({ error: "already_closed" }, 409);
  return json({ ok: true, status }, 200);
}

async function handleMcp(request: Request, env: Env, device: { id: string; label: string }) {
  const server = new McpServer({ name: "CanaryMCP", version: "0.2.1" });
  const queue = async (action: string, args: Record<string, unknown>) => {
    const id = crypto.randomUUID();
    const now = new Date();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + 2 * 60_000).toISOString();
    try {
      await env.DB.prepare("UPDATE device_action_requests SET status = 'expired', args_json = NULL, completed_at = ?1 WHERE device_id = ?2 AND status = 'pending' AND expires_at <= ?1")
        .bind(createdAt, device.id).run();
      await env.DB.prepare("INSERT INTO device_action_requests (id, device_id, action, args_json, status, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6)")
        .bind(id, device.id, action, JSON.stringify(args), createdAt, expiresAt).run();
    } catch (error) {
      if (String(error).toLowerCase().includes("unique")) return webhookToolResult("A phone action is already pending.", { error: "action_pending" }, true);
      throw error;
    }
    return webhookToolResult("The action was queued for phone-side authorization and handling under the device's local approval mode.", { requestId: id, action, status: "pending", createdAt, expiresAt });
  };
  server.registerTool(
    "request_screen_read",
    {
      description: "Queue a screen accessibility snapshot request only when the user explicitly asks. The phone's screen-reading toggle and local approval mode govern execution; MCP cannot change either setting.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async () => queue("screen.read", {}),
  );
  server.registerTool("request_screen_capture", {
    description: "Queue a screen JPEG capture only when explicitly requested. The Android app's screen-capture toggle and local approval mode still govern execution; MCP cannot change or bypass them.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async () => queue("screen.capture", {}));
  server.registerTool("request_screen_action", {
    description: "Queue one screen action only when the user explicitly asks. The phone's local approval mode determines whether an in-app confirmation appears; MCP cannot change or bypass that setting.",
    inputSchema: z.object({
      action: z.enum(["screen.tap", "screen.swipe", "screen.gesture", "screen.back", "screen.home", "screen.type"]),
      x: z.number().int().min(0).max(10000).optional(),
      y: z.number().int().min(0).max(10000).optional(),
      startX: z.number().int().min(0).max(10000).optional(),
      startY: z.number().int().min(0).max(10000).optional(),
      endX: z.number().int().min(0).max(10000).optional(),
      endY: z.number().int().min(0).max(10000).optional(),
      durationMs: z.number().int().min(100).max(1500).optional(),
      points: z.array(z.object({ x: z.number().int().min(0).max(10000), y: z.number().int().min(0).max(10000), tMs: z.number().int().min(0).max(2000) }).strict()).min(2).max(32).optional(),
      text: z.string().min(1).max(500).optional(),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async (input) => {
    const { action, ...args } = input;
    const checked = validateActionRequest({ action, args });
    return checked
      ? queue(action, checked.args)
      : webhookToolResult("Invalid screen action parameters.", { error: "invalid_action" }, true);
  });
  server.registerTool(
    "request_sms_read",
    {
      description: "Queue an SMS read request only when the user explicitly asks. SMS permission and approval mode are enforced on the phone; MCP cannot change local settings.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(20), address: z.string().max(40).optional() }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      const checked = validateActionRequest({ action: "sms.read", args: input });
      return checked ? queue("sms.read", checked.args) : webhookToolResult("Invalid SMS read parameters.", { error: "invalid_action" }, true);
    },
  );
  server.registerTool(
    "request_sms_send",
    {
      description: "Queue an SMS send request only when the user explicitly asks. The phone's local approval mode determines whether an in-app prompt appears; no MCP parameter can change or bypass that setting, and Android's SMS permission remains required.",
      inputSchema: z.object({ address: z.string().min(5).max(40), text: z.string().min(1).max(1600) }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      const checked = validateActionRequest({ action: "sms.send", args: input });
      return checked ? queue("sms.send", checked.args) : webhookToolResult("Invalid SMS send parameters.", { error: "invalid_action" }, true);
    },
  );
  server.registerTool(
    "request_phone_file_read",
    {
      description: "Queue one text-file read only when the user explicitly asks. The phone must have file reading enabled and the owner must choose a single file in Android's system picker; only up to 12 KiB of text is returned through the paired Worker. No path or directory browsing is accepted.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async () => queue("file.read", {}),
  );
  server.registerTool(
    "request_phone_file_write",
    {
      description: "Queue one bounded text write only when the user explicitly asks. Android must have file writing enabled; the system Save As picker requires the owner to choose the destination, and the request cannot name a device path. Existing-file handling is controlled by the document provider.",
      inputSchema: z.object({
        fileName: z.string().min(1).max(80),
        content: z.string().max(4000).refine((value) => new TextEncoder().encode(value).byteLength <= 4000),
      }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      const checked = validateActionRequest({ action: "file.write", args: input });
      return checked ? queue("file.write", checked.args) : webhookToolResult("Invalid phone file write parameters.", { error: "invalid_action" }, true);
    },
  );
  server.registerTool(
    "request_phone_camera_capture",
    {
      description: "Queue a photo preview only when the user explicitly asks. The phone must have camera capture enabled and the owner must use Android's system camera UI; only a compressed thumbnail is returned, not a saved original photo.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async () => queue("camera.capture", {}),
  );
  server.registerTool(
    "run_phone_javascript",
    {
      description: "Run a short inline JavaScript snippet only when the user explicitly asks. The paired phone runs it in a constrained Rhino interpreter with no Android/Java, file, network, or native bridge access and instruction, time, and output limits; it has no separate hard memory quota. This does not read or execute a phone file; the local code toggle and approval mode govern it.",
      inputSchema: z.object({
        code: z.string().min(1).max(4000).refine((value) => new TextEncoder().encode(value).byteLength <= 4000),
      }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ code }) => {
      const checked = validateActionRequest({ action: "code.run", args: { code } });
      return checked ? queue("code.run", checked.args) : webhookToolResult("Invalid JavaScript input.", { error: "invalid_action" }, true);
    },
  );
  server.registerTool(
    "get_phone_action_result",
    {
      description: "Read the status of a queued phone action. A terminal result is atomically consumed and returned only once.",
      inputSchema: z.object({ requestId: z.string().uuid() }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ requestId }) => {
      const response = await consumeActionResult(env, device.id, requestId);
      if (!response) return webhookToolResult("Phone action request not found.", { error: "not_found" }, true);
      return webhookToolResult(JSON.stringify(actionPublic(response)), actionPublic(response));
    },
  );
  server.registerTool("get_phone_screenshot", {
    description: "Retrieve a private screenshot asset belonging to this paired device for up to 24 hours. The asset URI is never a public URL.",
    inputSchema: z.object({ assetId: z.string().uuid() }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ assetId }) => {
    const image = await getScreenshot(env, device.id, assetId);
    if (!image) return webhookToolResult("Screenshot not found or expired.", { error: "not_found" }, true);
    const bytes = new Uint8Array(image.body); let binary = ""; for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { content: [{ type: "image" as const, data: btoa(binary), mimeType: image.mimeType }] };
  });
  server.tool(
    "read_device_context",
    "Read one context category that this paired device owner explicitly enabled and manually synced. Each category contains at most one latest snapshot and expires after seven days. Choose only the category needed; never infer missing categories.",
    { category: z.enum(CONTEXT_CATEGORIES) },
    async ({ category }: { category: ContextCategory }) => {
      const record = await getContext(env, device.id, category);
      const snapshot = record ? toPublicContext(record) : null;
      const snapshots = snapshot ? [snapshot] : [];
      return {
        content: [{ type: "text", text: JSON.stringify({ device: device.label, snapshots }) }],
        structuredContent: { device: device.label, snapshots },
      };
    },
  );
  server.tool(
    "get_device_status",
    "Return the paired device label and which context categories currently have a non-expired snapshot. Does not return the context values.",
    async () => {
      const records = (await listContext(env, device.id)).filter((record) => toPublicContext(record) !== null);
      const status = {
        device: device.label,
        availableCategories: records.map((record) => record.category),
        expiresAt: Object.fromEntries(records.map((record) => [record.category, record.expires_at])),
      };
      return {
        content: [{ type: "text", text: JSON.stringify(status) }],
        structuredContent: status,
      };
    },
  );
  server.registerTool(
    "get_webhook_status",
    { description: "Return only whether the paired device owner configured and enabled a webhook. Never returns its URL or signing secret." },
    async () => {
      const row = await getWebhook(env, device.id);
      const status = { configured: row !== null, enabled: row?.enabled === 1, updatedAt: row?.updated_at ?? null };
      return { content: [{ type: "text", text: JSON.stringify(status) }], structuredContent: status };
    },
  );
  server.registerTool(
    "send_webhook_message",
    {
      title: "Send a user-approved webhook message",
      description: "Send a short plain-text title and message to the single HTTPS webhook destination explicitly configured and enabled in the paired Android app. Call only when the user has explicitly asked you to send this message. Never call proactively, never choose or accept a destination URL, and never include device context, credentials, or unrelated personal data.",
      inputSchema: z.object({
        title: z.string().trim().min(1).max(120).refine((value) => new TextEncoder().encode(value).byteLength <= 240 && !/[\u0000-\u001f\u007f]/u.test(value)),
        message: z.string().trim().min(1).max(1600).refine((value) => new TextEncoder().encode(value).byteLength <= 3000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)),
      }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ title, message }: { title: string; message: string }) => sendConfiguredWebhook(env, device, { title, message }),
  );
  server.registerTool(
    "get_webhook_delivery_history",
    { description: "Return the latest ten webhook delivery timestamps and HTTP outcomes for this paired device. Message bodies and destination details are never stored or returned." },
    async () => {
      const records = await listWebhookDeliveries(env, device.id);
      const deliveries = records.map((record) => ({
        id: record.id,
        sentAt: record.created_at,
        delivered: record.success === 1,
        httpStatus: record.status_code || null,
      }));
      return { content: [{ type: "text", text: JSON.stringify({ deliveries }) }], structuredContent: { deliveries } };
    },
  );
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}

async function fetchHandler(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/health") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    try {
      await env.DB.prepare("SELECT 1 AS ok").first();
      return json({ ok: true, service: "canary-mcp" });
    } catch {
      return json({ error: "database_unavailable" }, 503);
    }
  }
  if (url.pathname === "/v1/auth/providers") return handleVoidNexusProviders(request, env);
  if (url.pathname === "/v1/auth/github/reauth") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    return handleGitHubReauth(request, env);
  }
  if (url.pathname === "/v1/auth/github" || url.pathname.startsWith("/v1/auth/github/")) {
    return json({ error: "github_auth_disabled" }, 410);
  }
  if (url.pathname === "/v1/auth/voidnexus/link/start") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    return handleVoidNexusLinkStart(request, env);
  }
  if (url.pathname === "/v1/auth/voidnexus/pair/start") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    return handleVoidNexusPairStart(request, env);
  }
  if (url.pathname === "/v1/auth/voidnexus/callback") return handleVoidNexusCallback(request, env);
  if (url.pathname === "/v1/auth/voidnexus/status") return handleVoidNexusStatus(request, env);
  if (url.pathname === "/v1/auth/voidnexus/link/confirm") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    return handleVoidNexusLinkConfirm(request, env);
  }
  if (url.pathname === "/v1/auth/voidnexus/pair/confirm") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    return handleVoidNexusPairConfirm(request, env);
  }
  if (url.pathname === "/v1/pair") return handleDevicePair(request, env);
  if (url.pathname === "/v1/device/id") return handleDeviceIdUpdate(request, env);
  if (url.pathname === "/.well-known/oauth-authorization-server") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return oauthMetadata(url);
  }
  if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return resourceMetadata(url);
  }
  if (url.pathname === "/oauth/register") return handleOAuthRegistration(request, env);
  if (url.pathname === "/oauth/authorize") return handleOAuthAuthorize(request, env);
  if (url.pathname === "/oauth/device-approve") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    return handleOAuthDeviceApprove(request, env);
  }
  if (url.pathname === "/oauth/device-requests") return handleOAuthDeviceRequests(request, env);
  if (url.pathname === "/oauth/poll") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    return handleOAuthPoll(request, env);
  }
  if (url.pathname === "/oauth/token") return handleOAuthToken(request, env);
  if (url.pathname === "/mcp") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    if (!mcpOriginAllowed(request, env)) return json({ error: "forbidden_origin" }, 403);
    const device = await authenticate(request, env, "oauth-mcp", `${url.origin}/mcp`);
    if (!device) return json({ error: "unauthorized" }, 401, { "www-authenticate": `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource"` });
    await touchDevice(env, device.id);
    return handleMcp(request, env, device);
  }
  if (url.pathname === "/v1/actions" || url.pathname.startsWith("/v1/actions/")) {
    if (!["GET", "POST"].includes(request.method)) return methodNotAllowed("GET, POST");
    const device = await authenticate(request, env, "read");
    if (!device) return json({ error: "unauthorized" }, 401);
    await touchDevice(env, device.id);
    if (url.pathname === "/v1/actions" && request.method === "POST") return enqueueAction(request, env, device.id);
    if (url.pathname.startsWith("/v1/actions/") && request.method === "GET") return readActionResult(env, device.id, url.pathname.slice("/v1/actions/".length));
    return methodNotAllowed("GET, POST");
  }
  if (url.pathname === "/v1/device/actions/next") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    const device = await authenticate(request, env, "write");
    if (!device) return json({ error: "unauthorized" }, 401);
    await touchDevice(env, device.id);
    const allowedActions = deviceActionFilter(url);
    if (allowedActions === null) return json({ error: "invalid_action_filter" }, 400);
    return getDeviceAction(env, device.id, allowedActions);
  }
  if (url.pathname.startsWith("/v1/device/actions/") && url.pathname.endsWith("/screenshot")) {
    if (request.method !== "POST") return methodNotAllowed("POST");
    const device = await authenticate(request, env, "write");
    if (!device) return json({ error: "unauthorized" }, 401);
    await touchDevice(env, device.id);
    return writeScreenshot(request, env, device.id, url.pathname.slice("/v1/device/actions/".length, -"/screenshot".length));
  }
  if (url.pathname.startsWith("/v1/device/actions/") && url.pathname.endsWith("/result")) {
    if (request.method !== "POST") return methodNotAllowed("POST");
    const device = await authenticate(request, env, "write");
    if (!device) return json({ error: "unauthorized" }, 401);
    await touchDevice(env, device.id);
    const id = url.pathname.slice("/v1/device/actions/".length, -"/result".length);
    return writeDeviceActionResult(request, env, device.id, id);
  }
  if (url.pathname === "/v1/webhook") {
    if (!["GET", "PUT", "DELETE"].includes(request.method)) return methodNotAllowed("GET, PUT, DELETE");
    const device = request.method === "GET"
      ? (await authenticate(request, env, "write")) ?? (await authenticate(request, env, "read"))
      : await authenticate(request, env, "write");
    if (!device) return json({ error: "unauthorized" }, 401);
    await touchDevice(env, device.id);
    if (request.method === "GET") return webhookStatus(env, device.id);
    if (request.method === "PUT") return configureWebhook(request, env, device.id);
    return deleteWebhook(env, device.id);
  }
  if (url.pathname === "/v1/context" || url.pathname.startsWith("/v1/context/")) {
    if (!["GET", "POST", "DELETE"].includes(request.method)) return methodNotAllowed("GET, POST, DELETE");
    const scope = request.method === "GET" ? "read" : "write";
    const device = await authenticate(request, env, scope);
    if (!device) return json({ error: "unauthorized" }, 401);
    await touchDevice(env, device.id);
    if (url.pathname === "/v1/context" && request.method === "POST") {
      return writeContext(request, env, device.id);
    }
    if (url.pathname === "/v1/context" && request.method === "GET") {
      const records = await listContext(env, device.id);
      const snapshots = records.flatMap((record) => {
        const snapshot = toPublicContext(record);
        return snapshot ? [snapshot] : [];
      });
      return json({ snapshots });
    }
    if (url.pathname === "/v1/context" && request.method === "DELETE") {
      await env.DB.prepare("DELETE FROM context_latest WHERE device_id = ?1").bind(device.id).run();
      return json({ ok: true, deleted: true });
    }
    const categoryName = url.pathname.slice("/v1/context/".length);
    if (request.method === "DELETE" && isContextCategory(categoryName)) {
      await env.DB.prepare("DELETE FROM context_latest WHERE device_id = ?1 AND category = ?2")
        .bind(device.id, categoryName).run();
      return json({ ok: true, deleted: categoryName });
    }
    return methodNotAllowed("GET, POST, DELETE");
  }
  if (url.pathname === "/v1/device") {
    if (request.method !== "DELETE") return methodNotAllowed("DELETE");
    const device = await authenticateDeviceForRevocation(request, env);
    if (!device) return json({ error: "unauthorized" }, 401);
    const screenshots = await env.DB.prepare("SELECT object_key FROM screenshot_assets WHERE device_id = ?1").bind(device.id).all<{ object_key: string }>();
    if (screenshots.results.length && !env.SCREENSHOTS) return json({ error: "screenshot_storage_unavailable" }, 503);
    try { await Promise.all(screenshots.results.map((asset) => env.SCREENSHOTS!.delete(asset.object_key))); }
    catch { return json({ error: "screenshot_cleanup_failed" }, 503); }
    await env.DB.prepare("DELETE FROM context_latest WHERE device_id = ?1").bind(device.id).run();
    await env.DB.prepare("DELETE FROM devices WHERE id = ?1").bind(device.id).run();
    return json({ ok: true, revoked: true });
  }
  return json({ error: "not_found" }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await fetchHandler(request, env);
    } catch {
      return json({ error: "internal_error" }, 500);
    }
  },
  async scheduled(_controller: ScheduledController, env: Env, context: ExecutionContext): Promise<void> {
    const now = new Date().toISOString();
    context.waitUntil(
      Promise.all([
        (async () => {
          const expired = await env.DB.prepare("SELECT object_key FROM screenshot_assets WHERE expires_at <= ?1").bind(now).all<{ object_key: string }>();
          await Promise.all(expired.results.map((row) => env.SCREENSHOTS!.delete(row.object_key)));
          await env.DB.prepare("DELETE FROM screenshot_assets WHERE expires_at <= ?1").bind(now).run();
        })(),
        env.DB.prepare("DELETE FROM context_latest WHERE expires_at <= ?1")
          .bind(now).run(),
        env.DB.prepare("UPDATE device_action_requests SET status = 'expired', args_json = NULL, completed_at = ?1 WHERE status = 'pending' AND expires_at <= ?1")
          .bind(now).run(),
        env.DB.prepare("UPDATE device_action_requests SET result_json = NULL WHERE status IN ('completed', 'denied', 'failed') AND completed_at <= ?1 AND result_json IS NOT NULL")
          .bind(new Date(Date.now() - 10 * 60_000).toISOString()).run(),
        env.DB.prepare("DELETE FROM device_action_requests WHERE status IN ('completed', 'denied', 'failed', 'expired') AND COALESCE(completed_at, expires_at) <= ?1")
          .bind(new Date(Date.now() - 24 * 60 * 60_000).toISOString()).run(),
        env.DB.prepare("DELETE FROM webhook_deliveries WHERE created_at <= ?1")
          .bind(new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString()).run(),
        env.DB.prepare("DELETE FROM webhook_rate_limits WHERE bucket_start <= ?1")
          .bind(Math.floor(Date.now() / 1000) - 24 * 60 * 60).run(),
        env.DB.prepare("DELETE FROM github_auth_sessions WHERE expires_at <= ?1")
          .bind(now).run(),
        env.DB.prepare("DELETE FROM github_reauth_proofs WHERE expires_at <= ?1")
          .bind(now).run(),
        env.DB.prepare("DELETE FROM voidnexus_auth_sessions WHERE expires_at <= ?1")
          .bind(now).run(),
        env.DB.prepare("DELETE FROM github_auth_rate_limits WHERE bucket_start <= ?1")
          .bind(Math.floor(Date.now() / 1000) - 24 * 60 * 60).run(),
        env.DB.prepare("DELETE FROM device_mcp_tokens WHERE expires_at <= ?1")
          .bind(now).run(),
        env.DB.prepare(
          `DELETE FROM oauth_clients
           WHERE COALESCE(last_used_at, created_at) <= ?1
             AND NOT EXISTS (SELECT 1 FROM oauth_sessions WHERE oauth_sessions.client_id = oauth_clients.client_id AND oauth_sessions.expires_at > ?2)
             AND NOT EXISTS (SELECT 1 FROM oauth_codes WHERE oauth_codes.client_id = oauth_clients.client_id AND oauth_codes.expires_at > ?2)`,
        ).bind(new Date(Date.now() - OAUTH_CLIENT_IDLE_DAYS * 24 * 60 * 60_000).toISOString(), now).run(),
        env.DB.prepare("DELETE FROM oauth_sessions WHERE expires_at <= ?1").bind(now).run(),
        env.DB.prepare("DELETE FROM oauth_codes WHERE expires_at <= ?1").bind(now).run(),
        env.DB.prepare("DELETE FROM oauth_rate_limits WHERE bucket_start <= ?1")
          .bind(Math.floor(Date.now() / 1000) - 24 * 60 * 60).run(),
      ]),
    );
  },
};
