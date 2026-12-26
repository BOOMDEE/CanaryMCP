# Quick start

## Requirements

Use Node.js 22.12+ for this repository. JDK 17 and Android SDK 35 are needed only to build the separate Android app, whose source and APK downloads are at [CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android); its minimum Android API is 26. Cloudflare Workers and D1 are needed only for deployment.

## Run the Worker locally

From the repository root:

```bash
npm ci
cp .dev.vars.example .dev.vars
# Set independent PAIRING_SECRET and WEBHOOK_ENCRYPTION_KEY values; configure a Device Flow-enabled GitHub OAuth App client ID only if testing Remote MCP OAuth. No global user allowlist is needed; Android GitHub verification uses PAT.
# Each value must be 43 characters; do not use the placeholders as real secrets.
npm run db:local
npm run dev
```

The local Worker uses `http://localhost:8787`; local D1 is separate from production. Check `GET /health`. Never commit `.dev.vars`.

Generate a local webhook key without adding it to tracked files:

```bash
printf 'WEBHOOK_ENCRYPTION_KEY=%s\n' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')" >> .dev.vars
```

A lost production encryption key makes existing encrypted destinations unreadable. Delete and reconfigure each webhook before rotating it.

## Android source and downloads

Android source and signed APK releases moved to [CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android). This Worker repository no longer contains Android source or provides APK downloads; build instructions are in the [new repository README](https://github.com/BOOMDEE/CanaryMCP-Android#english). To pair, enter the Worker root URL (not `/mcp`), a device label, and `PAIRING_SECRET`, then verify the device with a GitHub PAT. Send the pairing secret only to a trusted HTTPS Worker.


## Optional VoidID sign-in

The VoidID entry appears only when the Worker has `VOIDNEXUS_ISSUER`, `VOIDNEXUS_HEALTH_URL`, the OAuth client ID/secret, and the exact callback URI configured, and its server-side health and OIDC-discovery checks pass. The Worker calls VoidNexus server-to-server, so browser CORS does not determine availability. This draft does not change Wrangler production configuration; before production enablement, a maintainer must register the Worker callback with VoidNexus and place the real client secret in Worker secret storage.

An unpaired phone still requires the pairing secret; its VoidID must already be explicitly linked to a GitHub owner. A paired user must re-submit a GitHub PAT matching the device's current owner, complete VoidID sign-in, review the subject and GitHub account, then tap **Confirm link**. Email is shown only as a review hint and is never used to match identities. Cancel leaves the device owner, device token, and MCP token unchanged. See the [API reference](/en/guide/api-reference) for endpoint details.

## Sync categories

All seven categories are off by default. Enable only what you need, then tap “Sync enabled data.” There is no scheduled background collection. Each device/category stores one latest snapshot, which becomes unreadable after seven days and is physically cleaned daily. See [Android app](/en/guide/android-app) for scope and permission details.

## Connect MCP

The separately authorized MCP token lasts 30 days; each new login rotates the previous token for that device. Copy it from Android and configure a Streamable HTTP server at `https://<your-worker-domain>/mcp` with `Authorization: Bearer <MCP-token>`. It can read paired context and enqueue bounded phone actions, subject to separate app toggles, system permissions, and the phone's local approval mode. The default is per-action approval; auto-allow can only be enabled on the phone, cannot be changed by MCP, and does not bypass the system file picker or camera UI. Never put the token in a URL, source control, or an untrusted service. See [MCP client](/en/guide/mcp-client).

## Optional webhook

Set `WEBHOOK_ENCRYPTION_KEY` as a Worker secret, apply migration `0002_webhooks_and_context_categories.sql`, then configure and enable one HTTPS destination in the paired app. AI can send text only when explicitly requested by the user; it cannot choose a target or attach device snapshots. See [Webhook messages](/en/guide/webhooks).

For official deployment references, see [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/) and [D1 migrations](https://developers.cloudflare.com/workers/wrangler/commands/d1/).
