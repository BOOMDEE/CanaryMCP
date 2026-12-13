import { describe, expect, it } from "vitest";
import { handleOAuthPoll, handleOAuthRegistration } from "./oauth.js";
import type { Env } from "./types.js";

function limitedEnv() {
  const db = {
    prepare() {
      return {
        bind() { return this; },
        async first() { return null; },
        async run() { throw new Error("must not write after a rejected limit"); },
      };
    },
  };
  return { DB: db, PAIRING_SECRET: "test-only-pairing-secret-with-32-bytes" } as unknown as Env;
}

describe("OAuth abuse limits", () => {
  it("rejects registration when the atomic D1 reservation is exhausted", async () => {
    const response = await handleOAuthRegistration(new Request("https://worker.test/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "192.0.2.1", "x-forwarded-for": "198.51.100.1" },
      body: JSON.stringify({ redirect_uris: ["https://chat.openai.com/callback"] }),
    }), limitedEnv());
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: "rate_limited" });
  });

  it("requires POST for the public polling endpoint", async () => {
    const response = await handleOAuthPoll(new Request("https://worker.test/oauth/poll", { method: "GET" }), limitedEnv());
    expect(response.status).toBe(405);
  });
});
