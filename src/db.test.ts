import { describe, expect, it } from "vitest";
import { consumeActionResult, toPublicContext } from "./db.js";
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
