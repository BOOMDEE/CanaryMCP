import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "./index.js";
import type { Env } from "./types.js";

afterEach(() => vi.unstubAllGlobals());

describe("disabled GitHub authentication routes", () => {
  it("returns 410 without reading D1 or making a GitHub request", async () => {
    const prepare = vi.fn();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const env = { DB: { prepare } } as unknown as Env;

    for (const path of [
      "/v1/auth/github",
      "/v1/auth/github/device",
      "/v1/auth/github/pat",
      "/v1/auth/github/poll",
      "/v1/auth/github/legacy",
    ]) {
      const response = await worker.fetch(new Request(`https://worker.test${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "pair", githubPat: "legacy-token", pairingSecret: "legacy-secret", label: "test phone" }),
      }), env);
      expect(response.status).toBe(410);
      expect(await response.json()).toEqual({ error: "github_auth_disabled" });
    }

    expect(prepare).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});
