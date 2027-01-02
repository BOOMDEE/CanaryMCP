// @ts-ignore Node 24 built-in; the Worker tsconfig intentionally omits Node types.
import { DatabaseSync } from "node:sqlite";
// @ts-ignore Node 24 built-in; the Worker tsconfig intentionally omits Node types.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const migrations = [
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
  "migrations/0011_voidnexus_oidc.sql",
];

async function database() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of migrations) sqlite.exec(await readFile(file, "utf8"));
  return sqlite;
}

describe("OAuth SQLite invariants", () => {
  it("upgrades existing 0010 rows through 0011 without losing GitHub OAuth state", async () => {
    const sqlite = new DatabaseSync(":memory:");
    for (const file of migrations.slice(0, 10)) sqlite.exec(await readFile(file, "utf8"));
    const now = "2026-12-13T12:00:00.000Z";
    sqlite.prepare("INSERT INTO oauth_clients (client_id, redirect_uris, created_at, last_used_at) VALUES (?, ?, ?, ?)").run("legacy-client-123456", "[\"https://client.test/callback\"]", now, now);
    sqlite.prepare("INSERT INTO devices (id, label, write_token_hash, read_token_hash, created_at, last_seen_at, github_user_id, github_login) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("legacy-device", "Legacy phone", "write-hash", "read-hash", now, now, "424242", "legacy-owner");
    sqlite.prepare("INSERT INTO devices (id, label, write_token_hash, read_token_hash, created_at, last_seen_at, github_user_id, github_login) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("other-device", "Other phone", "write-hash-2", "read-hash-2", now, now, "987654", "other-owner");
    sqlite.prepare("INSERT INTO oauth_sessions (id, client_id, redirect_uri, state, code_challenge, resource, ip_hash, device_code_encrypted, expires_at, next_poll_at, interval_seconds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("legacy-session", "legacy-client-123456", "https://client.test/callback", "state", "challenge", "https://worker.test/mcp", "ip-hash", "encrypted-device-code", "2026-12-13T13:00:00.000Z", now, 5);
    sqlite.prepare("INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, resource, device_id, expires_at, github_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("legacy-code-hash", "legacy-client-123456", "https://client.test/callback", "challenge", "https://worker.test/mcp", "legacy-device", "2026-12-13T13:00:00.000Z", "424242");
    sqlite.prepare("INSERT INTO device_mcp_tokens (token_hash, device_id, github_user_id, created_at, expires_at, resource, oauth_issued) VALUES (?, ?, ?, ?, ?, ?, 1)")
      .run("legacy-oauth-token-hash", "legacy-device", "424242", now, "2026-12-14T00:00:00.000Z", "https://worker.test/mcp");

    sqlite.exec(await readFile("migrations/0011_voidnexus_oidc.sql", "utf8"));
    expect(sqlite.prepare("SELECT oauth_identity_provider, oidc_issuer, oidc_subject FROM oauth_sessions WHERE id = ?").get("legacy-session")).toEqual({ oauth_identity_provider: "github", oidc_issuer: null, oidc_subject: null });
    expect(sqlite.prepare("SELECT oidc_issuer, oidc_subject FROM devices WHERE id = ?").get("legacy-device")).toEqual({ oidc_issuer: null, oidc_subject: null });
    expect(sqlite.prepare("SELECT oidc_issuer, oidc_subject FROM oauth_codes WHERE code_hash = ?").get("legacy-code-hash")).toEqual({ oidc_issuer: null, oidc_subject: null });
    expect(sqlite.prepare("SELECT oidc_issuer, oidc_subject FROM device_mcp_tokens WHERE token_hash = ?").get("legacy-oauth-token-hash")).toEqual({ oidc_issuer: null, oidc_subject: null });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM oauth_sessions WHERE id = 'legacy-session'").get()).toEqual({ count: 1 });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM oauth_codes WHERE code_hash = 'legacy-code-hash'").get()).toEqual({ count: 1 });

    sqlite.prepare("UPDATE devices SET oidc_issuer = ?, oidc_subject = ? WHERE id = ?").run("https://issuer-a.example", "same-sub", "legacy-device");
    expect(() => sqlite.prepare("UPDATE devices SET oidc_issuer = ?, oidc_subject = ? WHERE id = ?").run("https://issuer-a.example", "same-sub", "other-device")).toThrow();
    expect(() => sqlite.prepare("UPDATE oauth_sessions SET oauth_identity_provider = 'guest' WHERE id = 'legacy-session'").run()).toThrow();
    sqlite.prepare("UPDATE devices SET oidc_issuer = ?, oidc_subject = ? WHERE id = ?").run("https://issuer-b.example", "same-sub", "other-device");
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM devices WHERE oidc_subject = 'same-sub'").get()).toEqual({ count: 2 });
  });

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
