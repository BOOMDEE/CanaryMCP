# Operations & release

## Repository layout

`src/` contains the Worker API, MCP server, validation, and storage code. `migrations/` has versioned D1 SQL; migration 0002 adds context categories and webhook tables, migration 0009 binds OAuth authorization codes to a GitHub numeric user ID, and migration 0010 expands the phone-action allowlist. The Android source and APK releases are in [`BOOMDEE/CanaryMCP-Android`](https://github.com/BOOMDEE/CanaryMCP-Android); `docs/` is the VitePress bilingual site. `.github/workflows/ci.yml` runs Worker checks, Wrangler dry run, and docs build; Android CI runs in the app repository. `.github/workflows/deploy-worker.yml` is a manually triggered Cloudflare deployment.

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

Create versioned SQL migration files and test them against local D1 before production. Production migrations run via the manual Deploy Worker workflow. Cloudflare documents [`wrangler d1 migrations apply`](https://developers.cloudflare.com/workers/wrangler/commands/d1/); interactive confirmation is skipped by non-interactive CI.

GitHub Actions requires variables `CLOUDFLARE_ACCOUNT_ID` and `CANARYMCP_GITHUB_OAUTH_CLIENT_ID`, plus secrets `CLOUDFLARE_API_TOKEN`, `CANARYMCP_PAIRING_SECRET`, and `WEBHOOK_ENCRYPTION_KEY`. Optional VoidNexus OIDC configuration comes from Actions variables `VOIDNEXUS_ISSUER`, `VOIDNEXUS_HEALTH_URL`, `VOIDNEXUS_CLIENT_ID`, and `VOIDNEXUS_REDIRECT_URI`, plus the `VOIDNEXUS_CLIENT_SECRET` secret. The workflow requires all five OIDC values, validates the fixed endpoints, callback path, client ID, and secret length, and fails closed for partial or malformed input. When all are absent, no OIDC variables are injected and the existing secrets are untouched. A complete configuration uses Wrangler 4.173.1 `--secrets-file` with an atomic 0600 runner-temporary JSON; the file is removed on success or failure and values are not placed in logs, command arguments, or source. `keep_vars=false` remains in force; ordinary Cloudflare dashboard variables are not required. Create a GitHub OAuth App and enable Device Flow for Remote MCP OAuth. There is no global GitHub user allowlist: each Android device is bound to the numeric account ID verified by its PAT, and Remote MCP OAuth must use that same account. Scope the Cloudflare API token to Workers Scripts Edit and D1 Edit. Generate the production webhook key as 32 random bytes encoded in base64url and store it as a secret; never use the local example value. See [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/).

## VitePress

VitePress is installed as an npm dev dependency with a typed `.mts` configuration, Chinese and English locales, and built-in local full-text search:

```bash
npm run docs:dev
npm run docs:build
npm run docs:preview
```

The default build output is `docs/.vitepress/dist`. Chinese is rooted at `/`; English pages are under `/en/`. Official references: [getting started](https://vitepress.dev/guide/getting-started), [i18n](https://vitepress.dev/guide/i18n), and [local search](https://vitepress.dev/reference/default-theme-search).

## Verification and gaps

The project requires Node.js 22.12+ (Vitest 5 requirement). Checks cover dependency audit, Worker TypeScript, unit tests, Wrangler dry-run, local D1 migrations, and static documentation generation. Android CI runs in the standalone app repository. Unit tests do not prove production Cloudflare integration, real-device permission grant/deny/revoke flows, MCP client interoperability, or receiver-side webhook signature validation.

Android source and APK release history are maintained at [CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android). Real-device testing and distribution-policy status are documented per app release. The Worker limits GitHub login starts to eight per source IP per 15-minute window and the old `/v1/pair` endpoint returns `410`.

## Release record

The latest Worker code tag is `v0.3.0` (2026-12-13). Android APK downloads and historical releases are at [CanaryMCP-Android Releases](https://github.com/BOOMDEE/CanaryMCP-Android/releases); releases in this repository are drafts and no longer provide APK downloads.
