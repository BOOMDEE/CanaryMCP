import { describe, expect, it } from "vitest";
import { handleOAuthRegistration, oauthMetadata, resourceMetadata } from "./oauth.js";
import type { Env } from "./types.js";

function env() {
  const db = {
    prepare(sql: string) {
      let values: unknown[] = [];
      return {
        sql,
        bind(...v: unknown[]) { values = v; return this; },
        async first() { return sql.includes("oauth_rate_limits") ? { request_count: 1 } : null; },
        async run() { expect(values.length).toBe(3); return { meta: { changes: 1 } }; },
      };
    },
  };
  return { DB: db, PAIRING_SECRET: "test-only-pairing-secret-with-32-bytes" } as unknown as Env;
}

describe("standard OAuth surface", () => {
  it("advertises authorization code with S256 PKCE", async () => {
    const response = oauthMetadata(new URL("https://canarymcp.example/mcp"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ authorization_endpoint: "https://canarymcp.example/oauth/authorize", token_endpoint: "https://canarymcp.example/oauth/token", code_challenge_methods_supported: ["S256"], resource_indicators_supported: true });
  });

  it("advertises the protected MCP resource", async () => {
    const response = resourceMetadata(new URL("https://canarymcp.example/mcp"));
    expect(await response.json()).toEqual({ resource: "https://canarymcp.example/mcp", authorization_servers: ["https://canarymcp.example"], bearer_methods_supported: ["header"] });
  });

  it("registers only HTTPS redirect URIs", async () => {
    const response = await handleOAuthRegistration(new Request("https://canarymcp.example/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: ["https://chat.openai.com/a/callback"] }), headers: { "content-type": "application/json" } }), env());
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ redirect_uris: ["https://chat.openai.com/a/callback"], token_endpoint_auth_method: "none" });
    const rejected = await handleOAuthRegistration(new Request("https://canarymcp.example/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: ["http://evil.example/callback"] }), headers: { "content-type": "application/json" } }), env());
    expect(rejected.status).toBe(400);
  });

  it("rejects oversized registration bodies before touching D1", async () => {
    const response = await handleOAuthRegistration(new Request("https://canarymcp.example/oauth/register", {
      method: "POST",
      body: "{" + "x".repeat(17 * 1024) + "}",
      headers: { "content-type": "application/json" },
    }), env());
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_client_metadata" });
  });
});
