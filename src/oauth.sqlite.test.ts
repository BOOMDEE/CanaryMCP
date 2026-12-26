// @ts-ignore Node 24 built-in; the Worker tsconfig intentionally omits Node types.
import { DatabaseSync } from "node:sqlite";
// @ts-ignore Node 24 built-in; the Worker tsconfig intentionally omits Node types.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

async function database() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of [
    "migrations/0001_initial.sql",
    "migrations/0002_webhooks_and_context_categories.sql",
    "migrations/0003_device_action_requests.sql",
    "migrations/0004_github_auth.sql",
    "migrations/0005_standard_oauth.sql",
    "migrations/0006_oauth_resource_device_approval.sql",
    "migrations/0007_oauth_token_tracking.sql",
    "migrations/0008_oauth_abuse_limits.sql",
    "migrations/0009_oauth_codes_github_user.sql",
    "migrations/0010_extended_device_actions.sql",
    "migrations/0011_voidnexus_auth.sql",
    "migrations/0012_device_ids_and_pairing_codes.sql",
    "migrations/0013_oauth_device_requests.sql",
  ]) sqlite.exec(await readFile(file, "utf8"));
  return sqlite;
}

describe("OAuth SQLite invariants", () => {
  it("counts active sessions against now, not the new session expiry", async () => {
    const sqlite = await database();
    const now = "2026-12-13T03:00:00.000Z";
    const oldSessionExpiry = "2026-12-13T03:30:00.000Z";
    sqlite.prepare("INSERT INTO oauth_clients (client_id, redirect_uris, created_at, last_used_at) VALUES (?, ?, ?, ?)").run("client-12345678", "[\"https://client.test/callback\"]", now, now);
    const insertSession = sqlite.prepare("INSERT INTO oauth_sessions (id, client_id, redirect_uri, state, code_challenge, resource, ip_hash, device_code_encrypted, expires_at, next_poll_at, interval_seconds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (let index = 1; index <= 5; index++) insertSession.run(`session-${index}`, "client-12345678", "https://client.test/callback", "state", "challenge", "https://worker.test/mcp", "ip", "cipher", oldSessionExpiry, now, 5);
    const result = sqlite.prepare("INSERT INTO oauth_sessions (id, client_id, redirect_uri, state, code_challenge, resource, ip_hash, device_code_encrypted, expires_at, next_poll_at, interval_seconds) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM oauth_sessions WHERE ip_hash = ? AND expires_at > ?) < ?").run("session-2", "client-12345678", "https://client.test/callback", "state", "challenge", "https://worker.test/mcp", "ip", "cipher", "2026-12-13T04:00:00.000Z", now, 5, "ip", now, 5);
    expect(Number(result.changes)).toBe(0);
  });

  it("retains idle clients while an unexpired session or code exists", async () => {
    const sqlite = await database();
    const old = "2026-01-01T00:00:00.000Z";
    const now = "2026-12-13T03:00:00.000Z";
    sqlite.prepare("INSERT INTO oauth_clients (client_id, redirect_uris, created_at, last_used_at) VALUES (?, ?, ?, ?)").run("client-session", "[\"https://client.test/callback\"]", old, old);
    sqlite.prepare("INSERT INTO oauth_clients (client_id, redirect_uris, created_at, last_used_at) VALUES (?, ?, ?, ?)").run("client-code", "[\"https://client.test/callback\"]", old, old);
    sqlite.prepare("INSERT INTO oauth_clients (client_id, redirect_uris, created_at, last_used_at) VALUES (?, ?, ?, ?)").run("client-free", "[\"https://client.test/callback\"]", old, old);
    sqlite.prepare("INSERT INTO devices (id, label, write_token_hash, read_token_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)").run("device", "Test device", "write-hash", "read-hash", old, old);
    sqlite.prepare("INSERT INTO oauth_sessions (id, client_id, redirect_uri, state, code_challenge, resource, ip_hash, device_code_encrypted, expires_at, next_poll_at, interval_seconds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("session-live", "client-session", "https://client.test/callback", "state", "challenge", "https://worker.test/mcp", "ip", "cipher", "2026-12-14T00:00:00.000Z", now, 5);
    sqlite.prepare("INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, device_id, expires_at, resource) VALUES (?, ?, ?, ?, ?, ?, ?)").run("code-live", "client-code", "https://client.test/callback", "challenge", "device", "2026-12-14T00:00:00.000Z", "https://worker.test/mcp");
    sqlite.prepare("DELETE FROM oauth_clients WHERE COALESCE(last_used_at, created_at) <= ? AND NOT EXISTS (SELECT 1 FROM oauth_sessions WHERE oauth_sessions.client_id = oauth_clients.client_id AND oauth_sessions.expires_at > ?) AND NOT EXISTS (SELECT 1 FROM oauth_codes WHERE oauth_codes.client_id = oauth_clients.client_id AND oauth_codes.expires_at > ?)").run("2026-06-16T00:00:00.000Z", now, now);
    expect(sqlite.prepare("SELECT client_id FROM oauth_clients ORDER BY client_id").all()).toEqual([
      { client_id: "client-code" },
      { client_id: "client-session" },
    ]);
  });
});
