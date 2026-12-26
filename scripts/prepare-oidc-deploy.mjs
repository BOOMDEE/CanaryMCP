import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const EXPECTED_ISSUER = "https://account.boomdee.dpdns.org/api/auth";
export const EXPECTED_HEALTH_URL = "https://account.boomdee.dpdns.org/api/health";
export const CALLBACK_PATH = "/v1/auth/voidnexus/callback";
export const EXPECTED_REDIRECT_URI = "https://canary-mcp.boomdee.dpdns.org/v1/auth/voidnexus/callback";

const PUBLIC = [
  ["VOIDNEXUS_ISSUER", "VOIDNEXUS_ISSUER"],
  ["VOIDNEXUS_HEALTH_URL", "VOIDNEXUS_HEALTH_URL"],
  ["VOIDNEXUS_CLIENT_ID", "VOIDNEXUS_CLIENT_ID"],
  ["VOIDNEXUS_REDIRECT_URI", "VOIDNEXUS_REDIRECT_URI"],
];

function fail(message) {
  throw new Error(message);
}

export function validateOidcEnvironment(env) {
  const values = Object.fromEntries(PUBLIC.map(([name]) => [name, String(env[name] ?? "").trim()]));
  const secret = String(env.VOIDNEXUS_CLIENT_SECRET ?? "");
  const configured = [...Object.values(values), secret].some(Boolean);
  if (!configured) return { enabled: false, values, secret };
  if (Object.values(values).some((value) => !value) || !secret) fail("OIDC configuration is incomplete");
  if (values.VOIDNEXUS_ISSUER !== EXPECTED_ISSUER) fail("OIDC issuer is not allowed");
  if (values.VOIDNEXUS_HEALTH_URL !== EXPECTED_HEALTH_URL) fail("OIDC health URL is not allowed");
  if (!/^[A-Za-z0-9._~-]+$/u.test(values.VOIDNEXUS_CLIENT_ID) || values.VOIDNEXUS_CLIENT_ID.length > 255) fail("OIDC client ID is invalid");
  if (secret.length < 20 || secret.length > 4096) fail("OIDC client secret length is invalid");
  if (values.VOIDNEXUS_REDIRECT_URI !== EXPECTED_REDIRECT_URI) fail("OIDC redirect URI is invalid");
  try {
    const redirect = new URL(values.VOIDNEXUS_REDIRECT_URI);
    if (redirect.protocol !== "https:" || redirect.username || redirect.password || redirect.search || redirect.hash || redirect.pathname !== CALLBACK_PATH) fail("OIDC redirect URI is invalid");
  } catch { fail("OIDC redirect URI is invalid"); }
  return { enabled: true, values, secret };
}

export function mergePublicVars(configText, values) {
  const config = JSON.parse(configText);
  config.vars = { ...(config.vars ?? {}) };
  for (const [name] of PUBLIC) config.vars[name] = values[name];
  return `${JSON.stringify(config, null, 2)}\n`;
}

export async function prepareOidcArtifacts({ configPath, secretPath, env }) {
  const result = validateOidcEnvironment(env);
  if (!result.enabled) return result;
  const configText = await import("node:fs/promises").then(({ readFile }) => readFile(configPath, "utf8"));
  const merged = mergePublicVars(configText, result.values);
  const configTemp = `${configPath}.oidc-${process.pid}.tmp`;
  const secretTemp = `${secretPath}.oidc-${process.pid}.tmp`;
  await mkdir(dirname(secretPath), { recursive: true });
  try {
    await writeFile(configTemp, merged, { mode: 0o600 });
    await rename(configTemp, configPath);
    await writeFile(secretTemp, `${JSON.stringify({ VOIDNEXUS_CLIENT_SECRET: result.secret })}\n`, { mode: 0o600 });
    await chmod(secretTemp, 0o600);
    await rename(secretTemp, secretPath);
  } catch (error) {
    await rm(configTemp, { force: true });
    await rm(secretTemp, { force: true });
    throw error;
  }
  return { enabled: true, secretPath };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const configPath = process.argv[2];
  const secretPath = process.argv[3];
  if (!configPath || !secretPath) fail("OIDC artifact paths are required");
  try {
    const result = await prepareOidcArtifacts({ configPath, secretPath, env: process.env });
    if (result.enabled) process.stdout.write("OIDC deployment artifacts prepared.\n");
    else process.stdout.write("OIDC is not configured; deployment will omit OIDC values.\n");
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "OIDC configuration failed"}\n`);
    process.exitCode = 1;
  }
}
