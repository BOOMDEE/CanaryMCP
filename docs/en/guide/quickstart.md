# Quick start

## Requirements

- Node.js 22.12+ for this repository.
- JDK 17 and Android SDK 35 only when building the separate Android app, whose source and APK downloads are at [CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android); minimum Android API is 26.
- Cloudflare Workers and D1 are needed only for deployment.

## Run the Worker locally

From the repository root:

```bash
npm ci
cp .dev.vars.example .dev.vars
# Set Worker-only PAIRING_SECRET and WEBHOOK_ENCRYPTION_KEY values. Android never receives PAIRING_SECRET.
# Optional self-hosted allowlist: WHITELIST=ABC234,BBBBBB.
npm run db:local
npm run dev
```

The local Worker listens at `http://localhost:8787`; local D1 is separate from production. Check `GET /health`. Never commit `.dev.vars`.

Generate a local webhook key without adding it to tracked files:

```bash
printf 'WEBHOOK_ENCRYPTION_KEY=%s\n' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')" >> .dev.vars
```

A lost production encryption key makes existing encrypted destinations unreadable. Delete and reconfigure each webhook before rotating it.

## Pair Android

Android source and signed APK releases are at [CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android). Enter the Worker root URL (not `/mcp`) and a device label in the app. It displays a six-character Base32 DeviceID that can be randomly rotated at any time. Pairing sends only the DeviceID and label; it requires no GitHub PAT, identity-provider sign-in, or user-entered fixed pairing key. `PAIRING_SECRET` stays on the Worker for one-time-code protection and rate limiting.

For self-hosting, set Worker Secret `WHITELIST` to comma-, space-, or semicolon-separated six-character Base32 DeviceIDs. Without it, registration is open, so configure an allowlist on a public deployment. Debug emulators can reach a local Worker at `http://10.0.2.2:8787`; release builds require HTTPS.

## Approve MCP OAuth on the phone

Complete the three steps on the OAuth page: (1) enter the six-character Base32 DeviceID shown in the app; (2) when the page displays a six-digit one-time code, open the phone inbox, check the request source and matching code, then explicitly approve or reject; and (3) after approval, let the browser finish authorization and return to the MCP client. The code expires after ten minutes and is single-use. Authorization does not complete without phone approval. Rotating the DeviceID cancels unfinished OAuth sessions for that device.

VoidID/VoidNexus identity linking, if enabled by the Worker operator, is separate and optional; it is not a prerequisite for pairing or MCP OAuth approval. The new flow requires no GitHub account binding or repeated PAT entry.

## Sync categories

All seven categories are off by default. Enable only what you need, then tap “Sync enabled data.” There is no scheduled background collection. Each device/category stores one latest snapshot, which becomes unreadable after seven days and is physically cleaned daily. See [Android app](/en/guide/android-app) for scope and permission details.

## Connect MCP

Connect an MCP client to `https://<your-worker-domain>/mcp` using standard OAuth. The client completes authorization and receives a token bound to that MCP resource; no GitHub login, PAT, or manual MCP-token copy from Android is needed. It can read paired context and enqueue bounded phone actions, subject to separate app toggles, system permissions, and the phone's local approval mode. The default is per-action approval; auto-allow can only be enabled on the phone, cannot be changed by MCP, and does not bypass the system file picker or camera UI. Never put the token in a URL, source control, or an untrusted service. See [MCP client](/en/guide/mcp-client).

## Optional webhook

Set `WEBHOOK_ENCRYPTION_KEY` as a Worker secret, apply the database migrations, then configure and enable one HTTPS destination in the paired app. AI can send text only when explicitly requested by the user; it cannot choose a target or attach device snapshots. See [Webhook messages](/en/guide/webhooks).

For official deployment references, see [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/) and [D1 migrations](https://developers.cloudflare.com/workers/wrangler/commands/d1/).
