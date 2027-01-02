import type { ContextRecord, DeviceActionRecord, DeviceRecord, Env, WebhookRecord } from "./types.js";
import { sha256Base64Url } from "./security.js";
import { validateContextInput } from "./validation.js";

export async function authenticate(request: Request, env: Env, scope: "read" | "write" | "oauth-mcp", resource?: string): Promise<DeviceRecord | null> {
  const authorization = request.headers.get("authorization");
  const match = authorization?.match(/^Bearer\s+([A-Za-z0-9_-]{32,128})$/u);
  if (!match) return null;
  const tokenHash = await sha256Base64Url(match[1]!);
  if (scope === "oauth-mcp") {
    if (!resource) return null;
    return env.DB.prepare(
      `SELECT d.id, d.label, d.created_at, d.last_seen_at, d.github_user_id, d.github_login
       FROM device_mcp_tokens AS t
       JOIN devices AS d ON d.id = t.device_id
       WHERE t.token_hash = ?1 AND t.expires_at > ?2
         AND t.github_user_id = d.github_user_id AND d.github_user_id IS NOT NULL
         AND ((t.oidc_issuer IS NULL AND t.oidc_subject IS NULL) OR (t.oidc_issuer = d.oidc_issuer AND t.oidc_subject = d.oidc_subject AND d.oidc_issuer IS NOT NULL AND d.oidc_subject IS NOT NULL))
         AND t.oauth_issued = 1 AND t.resource = ?3`,
    ).bind(tokenHash, new Date().toISOString(), resource).first<DeviceRecord>();
  }
  if (scope === "read") {
    return env.DB.prepare(
      `SELECT d.id, d.label, d.created_at, d.last_seen_at, d.github_user_id, d.github_login
       FROM device_mcp_tokens AS t
       JOIN devices AS d ON d.id = t.device_id
       WHERE t.token_hash = ?1 AND t.expires_at > ?2
         AND t.github_user_id = d.github_user_id AND d.github_user_id IS NOT NULL
         AND (?3 IS NULL OR t.resource IS NULL OR t.resource = ?3)`,
    ).bind(tokenHash, new Date().toISOString(), resource ?? null).first<DeviceRecord>();
  }
  return env.DB.prepare(
    `SELECT id, label, created_at, last_seen_at, github_user_id, github_login
     FROM devices WHERE write_token_hash = ?1 AND github_user_id IS NOT NULL`,
  ).bind(tokenHash).first<DeviceRecord>();
}

export async function authenticateDeviceForRevocation(request: Request, env: Env): Promise<DeviceRecord | null> {
  const authorization = request.headers.get("authorization");
  const match = authorization?.match(/^Bearer\s+([A-Za-z0-9_-]{32,128})$/u);
  if (!match) return null;
  const tokenHash = await sha256Base64Url(match[1]!);
  return env.DB.prepare(
    `SELECT id, label, created_at, last_seen_at, github_user_id, github_login
     FROM devices WHERE write_token_hash = ?1`,
  ).bind(tokenHash).first<DeviceRecord>();
}

export async function listContext(env: Env, deviceId: string): Promise<ContextRecord[]> {
  const result = await env.DB.prepare(
    "SELECT category, payload_json, captured_at, expires_at FROM context_latest WHERE device_id = ?1 AND expires_at > ?2 ORDER BY category",
  ).bind(deviceId, new Date().toISOString()).all<ContextRecord>();
  return result.results;
}

export async function getContext(
  env: Env,
  deviceId: string,
  category: ContextRecord["category"],
): Promise<ContextRecord | null> {
  return env.DB.prepare(
    "SELECT category, payload_json, captured_at, expires_at FROM context_latest WHERE device_id = ?1 AND category = ?2 AND expires_at > ?3",
  ).bind(deviceId, category, new Date().toISOString()).first<ContextRecord>();
}

export async function touchDevice(env: Env, deviceId: string): Promise<void> {
  await env.DB.prepare("UPDATE devices SET last_seen_at = ?1 WHERE id = ?2")
    .bind(new Date().toISOString(), deviceId).run();
}

export async function getAction(env: Env, deviceId: string, id: string): Promise<DeviceActionRecord | null> {
  const row = await env.DB.prepare(
    "SELECT id, device_id, action, args_json, result_json, status, created_at, expires_at, completed_at, result_consumed_at FROM device_action_requests WHERE id = ?1 AND device_id = ?2",
  ).bind(id, deviceId).first<DeviceActionRecord>();
  if (!row) return null;
  if (row.status === "pending" && row.expires_at <= new Date().toISOString()) {
    const completedAt = new Date().toISOString();
    await env.DB.prepare("UPDATE device_action_requests SET status = 'expired', args_json = NULL, completed_at = ?1 WHERE id = ?2 AND device_id = ?3 AND status = 'pending'")
      .bind(completedAt, id, deviceId).run();
    return { ...row, status: "expired", args_json: null, completed_at: completedAt };
  }
  return row;
}

export async function consumeActionResult(env: Env, deviceId: string, id: string): Promise<DeviceActionRecord | null> {
  const resultCutoff = new Date(Date.now() - 10 * 60_000).toISOString();
  await env.DB.prepare(
    "UPDATE device_action_requests SET result_json = NULL WHERE id = ?1 AND device_id = ?2 AND status IN ('completed', 'denied', 'failed') AND completed_at <= ?3",
  ).bind(id, deviceId, resultCutoff).run();
  const consumed = await env.DB.prepare(
    "DELETE FROM device_action_requests WHERE id = ?1 AND device_id = ?2 AND status IN ('completed', 'denied', 'failed') RETURNING id, device_id, action, args_json, result_json, status, created_at, expires_at, completed_at, result_consumed_at",
  ).bind(id, deviceId).first<DeviceActionRecord>();
  if (consumed) return consumed;
  return getAction(env, deviceId, id);
}

export async function nextAction(env: Env, deviceId: string, allowedActions?: readonly string[]): Promise<DeviceActionRecord | null> {
  const now = new Date().toISOString();
  await env.DB.prepare("UPDATE device_action_requests SET status = 'expired', args_json = NULL, completed_at = ?1 WHERE device_id = ?2 AND status = 'pending' AND expires_at <= ?1")
    .bind(now, deviceId).run();
  if (allowedActions?.length === 0) return null;
  const actionClause = allowedActions ? ` AND action IN (${allowedActions.map((_, index) => `?${index + 2}`).join(", ")})` : "";
  const statement = env.DB.prepare(
    `SELECT id, device_id, action, args_json, result_json, status, created_at, expires_at, completed_at, result_consumed_at
     FROM device_action_requests WHERE device_id = ?1 AND status = 'pending'${actionClause}
     ORDER BY created_at ASC LIMIT 1`,
  );
  return statement.bind(deviceId, ...(allowedActions ?? [])).first<DeviceActionRecord>();
}

export async function getWebhook(env: Env, deviceId: string): Promise<WebhookRecord | null> {
  return env.DB.prepare(
    "SELECT encrypted_config, enabled, updated_at FROM device_webhooks WHERE device_id = ?1",
  ).bind(deviceId).first<WebhookRecord>();
}

export async function listWebhookDeliveries(env: Env, deviceId: string): Promise<Array<{
  id: string;
  created_at: string;
  status_code: number;
  success: number;
}>> {
  const result = await env.DB.prepare(
    "SELECT id, created_at, status_code, success FROM webhook_deliveries WHERE device_id = ?1 ORDER BY created_at DESC LIMIT 10",
  ).bind(deviceId).all();
  return result.results as Array<{ id: string; created_at: string; status_code: number; success: number }>;
}

export function toPublicContext(record: ContextRecord): {
  category: string;
  capturedAt: string;
  expiresAt: string;
  payload: Record<string, unknown>;
} | null {
  let payload: unknown;
  try {
    payload = JSON.parse(record.payload_json);
  } catch {
    return null;
  }
  const validated = validateContextInput({
    category: record.category,
    capturedAt: record.captured_at,
    payload,
  });
  if (!validated) return null;
  return {
    category: record.category,
    capturedAt: record.captured_at,
    expiresAt: record.expires_at,
    payload: validated.payload,
  };
}
