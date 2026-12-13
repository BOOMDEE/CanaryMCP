import { describe, expect, it } from "vitest";
import { authenticate, consumeActionResult, toPublicContext } from "./db.js";
import type { ContextRecord, DeviceActionRecord, Env } from "./types.js";

function record(payload: unknown, capturedAt = new Date().toISOString()): ContextRecord {
  return {
    category: "battery",
    payload_json: JSON.stringify(payload),
    captured_at: capturedAt,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  };
}

describe("public context serialization", () => {
  it("returns a valid, schema-checked snapshot", () => {
    const capturedAt = new Date().toISOString();
    expect(toPublicContext(record({
      percent: 80,
      charging: true,
      status: "charging",
      capturedAt,
    }))).toEqual({
      category: "battery",
      capturedAt: expect.any(String),
      expiresAt: expect.any(String),
      payload: { percent: 80, charging: true, status: "charging", capturedAt },
    });
  });

  it("fails closed for legacy extra fields, stale payloads, and malformed JSON", () => {
    const capturedAt = new Date().toISOString();
    expect(toPublicContext(record({
      percent: 80,
      charging: true,
      status: "charging",
      capturedAt,
      privateIdentifier: "must-not-leak",
    }))).toBeNull();

    const stale = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString();
    expect(toPublicContext(record({
      percent: 80,
      charging: true,
      status: "charging",
      capturedAt: stale,
    }, stale))).toBeNull();
    expect(toPublicContext({ ...record({}), payload_json: "{" })).toBeNull();
  });
});

const completedAt = new Date().toISOString();
const completedAction: DeviceActionRecord = {
  id: "e42bf71b-6a71-46da-9ea9-2107e955b84b",
  device_id: "device-1",
  action: "sms.read",
  args_json: null,
  result_json: JSON.stringify({ messages: [{ address: "BANK", body: "code", date: "2026-01-01T00:00:00.000Z", type: 1 }] }),
  status: "completed",
  created_at: new Date(Date.now() - 10_000).toISOString(),
  expires_at: new Date(Date.now() + 110_000).toISOString(),
  completed_at: completedAt,
  result_consumed_at: null,
};

describe("consumeActionResult", () => {
  it("returns the pre-delete terminal row in a device-scoped atomic consume", async () => {
    const statements: string[] = [];
    const env = {
      DB: {
        prepare(sql: string) {
          statements.push(sql);
          return {
            bind() { return this; },
            async run() { return { success: true, meta: { changes: 0 } }; },
            async first() { return sql.startsWith("DELETE FROM device_action_requests") ? completedAction : null; },
          };
        },
      },
    } as unknown as Env;

    const result = await consumeActionResult(env, completedAction.device_id, completedAction.id);
    expect(result?.result_json).toBe(completedAction.result_json);
    expect(statements.some((sql) => /DELETE FROM device_action_requests.*RETURNING/s.test(sql))).toBe(true);
    expect(statements.some((sql) => /WHERE id = \?1 AND device_id = \?2 AND status IN/.test(sql))).toBe(true);
  });
});

describe("device and MCP token scopes", () => {
  it("uses a separate, unexpired GitHub-bound MCP token for read access", async () => {
    let statement = "";
    let values: unknown[] = [];
    const env = {
      GITHUB_ALLOWED_USER_ID: "1234567",
      DB: {
        prepare(sql: string) {
          statement = sql;
          return {
            bind(...bound: unknown[]) { values = bound; return this; },
            async first() { return { id: "device-1", label: "test", created_at: "", last_seen_at: "", github_user_id: "1234567", github_login: "owner" }; },
          };
        },
      },
    } as unknown as Env;
    await authenticate(new Request("https://worker.test/mcp", { headers: { authorization: "Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } }), env, "read");
    expect(statement).toContain("FROM device_mcp_tokens AS t");
    expect(statement).toContain("t.expires_at > ?2");
    expect(statement).toContain("t.github_user_id = d.github_user_id AND d.github_user_id = ?3");
    expect(statement).not.toContain("write_token_hash");
    expect(values[2]).toBe("1234567");
    expect(Date.parse(String(values[1]))).toBeGreaterThan(Date.now() - 5_000);
  });

  it("keeps legacy NULL-resource tokens working while constraining resource-bound tokens", async () => {
    let statement = "";
    let values: unknown[] = [];
    const env = {
      GITHUB_ALLOWED_USER_ID: "1234567",
      DB: {
        prepare(sql: string) {
          statement = sql;
          return {
            bind(...bound: unknown[]) { values = bound; return this; },
            async first() { return null; },
          };
        },
      },
    } as unknown as Env;
    await authenticate(new Request("https://worker.test/mcp", { headers: { authorization: "Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } }), env, "read", "https://worker.test/mcp");
    expect(statement).toContain("t.resource IS NULL OR t.resource = ?4");
    expect(values[3]).toBe("https://worker.test/mcp");
    expect(statement).not.toContain("invalid.example");
  });

  it("requires OAuth issuance, the production owner, and an exact non-empty resource only for MCP", async () => {
    let statement = ""; let values: unknown[] = [];
    const env = { GITHUB_ALLOWED_USER_ID: "1234567", DB: { prepare(sql: string) { statement = sql; return { bind(...bound: unknown[]) { values = bound; return this; }, async first() { return null; } }; } } } as unknown as Env;
    const request = new Request("https://worker.test/mcp", { headers: { authorization: `Bearer ${"a".repeat(40)}` } });
    await authenticate(request, env, "oauth-mcp", "https://worker.test/mcp");
    expect(statement).toContain("t.github_user_id = d.github_user_id AND d.github_user_id = ?3");
    expect(statement).toContain("t.oauth_issued = 1 AND t.resource = ?4");
    expect(statement).not.toContain("t.resource IS NULL");
    expect(statement).not.toContain("d.github_user_id IS NOT NULL");
    expect(values[2]).toBe("1234567");
    expect(values[3]).toBe("https://worker.test/mcp");
    statement = "";
    expect(await authenticate(request, env, "oauth-mcp")).toBeNull();
    expect(statement).toBe("");
  });

  it("accepts the bound device write token only, without accepting it as an MCP token", async () => {
    const statements: string[] = [];
    const env = {
      GITHUB_ALLOWED_USER_ID: "1234567",
      DB: {
        prepare(sql: string) {
          statements.push(sql);
          return {
            bind() { return this; },
            async first() { return { id: "device-1", label: "test", created_at: "", last_seen_at: "", github_user_id: "1234567", github_login: "owner" }; },
          };
        },
      },
    } as unknown as Env;
    const request = new Request("https://worker.test/v1/context", { headers: { authorization: "Bearer bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" } });
    await authenticate(request, env, "write");
    expect(statements[0]).toContain("write_token_hash = ?1 AND github_user_id = ?2");
    expect(statements[0]).not.toContain("device_mcp_tokens");
    await authenticate(request, env, "read");
    expect(statements[1]).toContain("device_mcp_tokens AS t");
  });
});
