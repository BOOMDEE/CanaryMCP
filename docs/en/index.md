# CanaryMCP

CanaryMCP connects Android to a Cloudflare Remote MCP service. Seven context categories are off by default and sync only when the owner taps “Sync enabled data.” Screen, SMS, file, camera, and JavaScript actions have separate toggles. Phone actions default to per-action approval; **Auto-allow (including high-risk actions)** can be enabled only on the phone.

> Android source and APK releases have moved to [https://github.com/BOOMDEE/CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android). This repository now focuses on the Worker/D1/MCP service and no longer provides Android APK downloads.

## What it does

- Individually opt into battery, location, app usage, one-shot accessibility snapshot, device summary, network state, and storage snapshots.
- Run a Streamable HTTP MCP service on Cloudflare Workers; clients can read paired-device snapshots and enqueue bounded screen, SMS, file, camera, and code requests, subject to the phone's local approval mode.
- Let the device owner configure one HTTPS webhook in Android. Once explicitly enabled, an MCP client may send short text only when the user explicitly requests it.
- Delete a category, all context, a webhook configuration, or the whole device; context expires after seven days.
- Provide Chinese and English guides, local search, API reference, and security notes via VitePress.

## Boundaries

No scheduled background context sync, location history, contacts/notifications, device advertising identifiers, arbitrary SQL, cross-device access, or AI-supplied webhook URL. When remote screen access is enabled, the accessibility service polls the Worker every 1.5 seconds but does not read or act on its own. Phone actions default to per-action approval; the owner may enable **Auto-allow (including high-risk actions)** locally, but it cannot bypass separate app toggles, Android permissions, the system file picker, or camera UI. SMS role/permission and store eligibility are uncertain. Webhook messages never include context by default.

## Documentation

- [Quick start](/en/guide/quickstart): local Worker, Android pairing, first sync.
- [Android app](/en/guide/android-app): categories, permissions, revocation.
- [MCP client](/en/guide/mcp-client): remote endpoint and tools.
- [Webhook messages](/en/guide/webhooks): destination, signature, limits, payload.
- [API reference](/en/guide/api-reference): routes, token scopes, examples.
- [Privacy & security](/en/guide/privacy-security): data flow and threat boundaries.
- [Operations & release](/en/guide/operations): deployment, docs site, tests, and follow-up checks.

## Release status

The current Worker/MCP runtime and npm package version is `0.4.5` (deployed 2026-12-27). Android `v0.4.5` (versionCode `6`) is published as a [signed GitHub Release](https://github.com/BOOMDEE/CanaryMCP-Android/releases/tag/v0.4.5). Historical Android releases `v0.2.0`, `v0.2.1`, and `v0.3.0` are at [CanaryMCP-Android Releases](https://github.com/BOOMDEE/CanaryMCP-Android/releases); this repository no longer provides APK downloads.

## Official references

[VitePress getting started](https://vitepress.dev/guide/getting-started), [i18n](https://vitepress.dev/guide/i18n), [local search](https://vitepress.dev/reference/default-theme-search), [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/), [D1 migrations](https://developers.cloudflare.com/workers/wrangler/commands/d1/), and [Android network-state guide](https://developer.android.com/develop/connectivity/network-ops/reading-network-state).
