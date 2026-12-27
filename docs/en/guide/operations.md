# Operations and release

## Repository layout

- `src/`: Cloudflare Worker REST/MCP service, D1 access, security validation, and OAuth flows.
- `migrations/`: versioned D1 SQL. Preserve upstream `0011_voidnexus_auth.sql`; device authorization migrations follow it as `0012_device_ids_and_pairing_codes.sql` and `0013_oauth_device_requests.sql`; screenshot assets use `0014_screen_capture_assets.sql`. Never replace or reorder a released migration.
- Android source and signed APK releases are maintained separately in [CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android).
- `docs/`: bilingual VitePress site.
- `.github/workflows/ci.yml`: Worker checks, Wrangler dry run, and docs build. Android builds run in the standalone app repository.
- `.github/workflows/deploy-worker.yml`: manually triggered Cloudflare Worker/D1 deployment.

## Worker and D1

```bash
npm ci
npm audit --audit-level=moderate
npm run typecheck
npm test
npm run docs:build
npx wrangler deploy --dry-run
npm run db:local
npm run dev
```

Use consecutive migration numbers and test against local D1 first. Production migrations run only through the manual Deploy Worker workflow; a push does not deploy production. See Cloudflare's [`wrangler d1 migrations apply`](https://developers.cloudflare.com/workers/wrangler/commands/d1/) reference.

Dynamic OAuth clients track `last_used_at`; the daily Cron removes clients unused for 180 days only when no valid authorization session/code remains. A removed client must register and authorize again; active grants are not removed.

## Deployment inputs and production safeguards

Deploy Worker requires the Actions variable `CLOUDFLARE_ACCOUNT_ID` and secrets `CLOUDFLARE_API_TOKEN`, `CANARYMCP_PAIRING_SECRET`, and `WEBHOOK_ENCRYPTION_KEY`. The production workflow checks/builds, creates D1 if needed, applies migrations, then deploys. Worker/MCP version `0.4.5` was deployed on 2026-12-27; production D1 has applied `0014_screen_capture_assets.sql`, and screenshot assets are bound to private R2.

`CANARYMCP_PAIRING_SECRET` must be at least 32 characters and stays on the Worker. It protects the new OAuth one-time code and rate limiting; Android pairing sends only a DeviceID and device label. For self-hosting, Worker Secret `WHITELIST` accepts comma-, space-, or semicolon-separated six-character Base32 DeviceIDs. Without it, self-registration is open; set an allowlist and edge protection against distributed pairing abuse on a public deployment.

VoidNexus OIDC is an optional identity-link capability. Actions variables `VOIDNEXUS_ISSUER`, `VOIDNEXUS_HEALTH_URL`, `VOIDNEXUS_CLIENT_ID`, and `VOIDNEXUS_REDIRECT_URI` plus secret `VOIDNEXUS_CLIENT_SECRET` must be either all configured or all empty. Partial, malformed, unhealthy, or undiscoverable configurations fail validation. A complete configuration validates fixed endpoints, callback path, and secret requirements, then uploads the values through a runner-temporary JSON file with mode 0600 and Wrangler `--secrets-file`; cleanup runs on success or failure, and values are kept out of logs, command arguments, and source. Preserve upstream OIDC RS256/EdDSA verification and migration `0011`.

The old `CANARYMCP_GITHUB_OAUTH_CLIENT_ID` is optional compatibility configuration. The workflow writes it only when provided; new device pairing and phone OAuth approval do not depend on it and require neither a GitHub PAT nor GitHub account binding. Preserve Wrangler's upstream `keep_vars: false`: deployment does not implicitly retain dashboard-only variables, and supported configuration is explicitly materialized by the workflow. Do not change it to `true` or replace the current workflow with an older one.

Scope the Cloudflare API token to the required Workers Scripts and D1 permissions. Production `WEBHOOK_ENCRYPTION_KEY` must be 32 random bytes encoded as a 43-character base64url value. Before rotating it, remove and reconfigure saved webhooks in Android. See [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/).

## VitePress

VitePress uses a typed `.mts` configuration, Chinese and English locales, and local full-text search:

```bash
npm run docs:dev
npm run docs:build
npm run docs:preview
```

Build output is `docs/.vitepress/dist`; Chinese pages are rooted at `/` and English pages at `/en/`. Documentation uses the separate `wrangler.docs.jsonc` and deployment workflow; never use the docs configuration to deploy the application Worker.

## Android and release checks

Android Debug builds require JDK 17+ and Android SDK 35. Source, signing configuration, and Release instructions are in the standalone Android repository. Upgrades must preserve namespace/applicationId `com.boomdee.canarymcp`, the existing Release signing key, preference file `canary_settings`, and Keystore alias `canary_mcp_token_v1` for installed-app data and token compatibility.

The new pairing endpoint is `/v1/pair` and accepts only DeviceID/label. New phone authorization uses the OAuth inbox to show the source and six-digit numeric code and requires explicit approval or rejection. VoidID/VoidNexus login linking, if enabled, is separate and optional; it must not be a prerequisite for device pairing or OAuth approval. Legacy GitHub PAT/Device Flow login and issuance routes fail closed with 410; only the separate `/v1/auth/github/reauth` endpoint remains for optional identity linking, and it is not used by the new flow.

CI and local checks do not prove real Cloudflare integration, real-device permission grant/deny/revoke flows, MCP-client interoperability, or receiver-side webhook signature validation. Device testing, privacy/data-processing notices, accessibility-service distribution-policy review, edge rate limiting for pairing, and final artifact review still need follow-up; v0.4.5 signing and CI do not substitute for them.

## Release record

The current Worker/MCP runtime and npm package version is `0.4.5` (deployed 2026-12-27). Android `v0.4.5` (versionCode `6`) is published as a [signed GitHub Release](https://github.com/BOOMDEE/CanaryMCP-Android/releases/tag/v0.4.5). Android APK downloads and historical releases are at [CanaryMCP-Android Releases](https://github.com/BOOMDEE/CanaryMCP-Android/releases); this repository no longer provides APKs.
