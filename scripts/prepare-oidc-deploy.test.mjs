import { mkdtemp, readFile, stat, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EXPECTED_HEALTH_URL, EXPECTED_ISSUER, EXPECTED_REDIRECT_URI, prepareOidcArtifacts, validateOidcEnvironment } from "./prepare-oidc-deploy.mjs";

const secret = "s".repeat(32);
const base = {
  VOIDNEXUS_ISSUER: EXPECTED_ISSUER,
  VOIDNEXUS_HEALTH_URL: EXPECTED_HEALTH_URL,
  VOIDNEXUS_CLIENT_ID: "client_id-01",
  VOIDNEXUS_REDIRECT_URI: EXPECTED_REDIRECT_URI,
  VOIDNEXUS_CLIENT_SECRET: secret,
};
const dirs = [];

afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("OIDC deployment preparation", () => {
  it("leaves deployment unconfigured when all values are empty", () => {
    expect(validateOidcEnvironment({})).toMatchObject({ enabled: false });
  });

  it("accepts a complete fixed configuration", () => {
    expect(validateOidcEnvironment(base)).toMatchObject({ enabled: true, secret });
  });

  it("rejects partial configuration", () => {
    expect(() => validateOidcEnvironment({ ...base, VOIDNEXUS_CLIENT_SECRET: "" })).toThrow(/incomplete/);
  });

  it("rejects malformed fixed endpoints, callback, client id, and secret", () => {
    for (const change of [
      { VOIDNEXUS_ISSUER: "https://evil.example" },
      { VOIDNEXUS_HEALTH_URL: "https://evil.example/health" },
      { VOIDNEXUS_REDIRECT_URI: "http://worker.example/v1/auth/voidnexus/callback" },
      { VOIDNEXUS_REDIRECT_URI: "https://worker.example/v1/auth/voidnexus/callback" },
      { VOIDNEXUS_REDIRECT_URI: "https://worker.example/wrong" },
      { VOIDNEXUS_CLIENT_ID: "client id" },
      { VOIDNEXUS_CLIENT_SECRET: "short" },
    ]) expect(() => validateOidcEnvironment({ ...base, ...change })).toThrow();
  });

  it("preserves existing vars and writes a 0600 secret file without printing its value", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oidc-test-")); dirs.push(dir);
    const configPath = join(dir, "wrangler.jsonc");
    const secretPath = join(dir, "nested", "oidc.json");
    const original = JSON.stringify({ vars: { EXISTING: "keep", GITHUB_OAUTH_CLIENT_ID: "github-id" }, keep_vars: false });
    await writeFile(configPath, original);
    const result = await prepareOidcArtifacts({ configPath, secretPath, env: base });
    const config = JSON.parse(await readFile(configPath, "utf8"));
    const secretText = await readFile(secretPath, "utf8");
    expect(result.enabled).toBe(true);
    expect(config.vars).toMatchObject({ EXISTING: "keep", GITHUB_OAUTH_CLIENT_ID: "github-id", VOIDNEXUS_CLIENT_ID: base.VOIDNEXUS_CLIENT_ID });
    expect(secretText).toContain(secret);
    expect((await stat(secretPath)).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(config)).not.toContain(secret);
    await rm(secretPath);
    await expect(readFile(secretPath)).rejects.toThrow();
  });

  it("does not mutate config or create a secret file for malformed input", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oidc-test-")); dirs.push(dir);
    const configPath = join(dir, "wrangler.jsonc");
    const secretPath = join(dir, "oidc.json");
    const original = JSON.stringify({ vars: { EXISTING: "keep" }, keep_vars: false });
    await writeFile(configPath, original);
    await expect(prepareOidcArtifacts({ configPath, secretPath, env: { ...base, VOIDNEXUS_CLIENT_ID: "bad id" } })).rejects.toThrow();
    expect(await readFile(configPath, "utf8")).toBe(original);
    await expect(readFile(secretPath)).rejects.toThrow();
  });

  it("leaves existing deployment config unchanged and writes no secret when OIDC is absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oidc-test-")); dirs.push(dir);
    const configPath = join(dir, "wrangler.jsonc");
    const secretPath = join(dir, "oidc.json");
    const original = JSON.stringify({ vars: { EXISTING: "keep", GITHUB_OAUTH_CLIENT_ID: "github-id" }, keep_vars: false });
    await writeFile(configPath, original);
    const result = await prepareOidcArtifacts({ configPath, secretPath, env: {} });
    expect(result.enabled).toBe(false);
    expect(await readFile(configPath, "utf8")).toBe(original);
    await expect(readFile(secretPath)).rejects.toThrow();
  });
});
