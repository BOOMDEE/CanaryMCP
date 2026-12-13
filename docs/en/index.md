# CanaryMCP

CanaryMCP connects Android to a Cloudflare Remote MCP service. Seven context categories are off by default and sync only when the owner taps “Sync enabled data.” Screen, SMS, file, camera, and JavaScript actions have separate toggles. Phone actions default to per-action approval; **Auto-allow (including high-risk actions)** can be enabled only on the phone.

> [!WARNING] This is a reviewable implementation candidate, not a published release. Production Cloudflare deployment, Android device end-to-end tests, a signed Android release package, and distribution-policy review have not been completed.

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
- [Operations & release](/en/guide/operations): deployment, docs site, tests, candidate status.

## Candidate status

`v0.2.0` was publicly released on 2026-11-14. Candidate version: `0.2.1`; proposed tag: `v0.2.1`. The candidate APK and Release remain under review. Resolve the blockers in `PRE-RELEASE-CHECKLIST.md` and review the exact tag, notes, and attachments before any public release.

## Official references

[VitePress getting started](https://vitepress.dev/guide/getting-started), [i18n](https://vitepress.dev/guide/i18n), [local search](https://vitepress.dev/reference/default-theme-search), [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/), [D1 migrations](https://developers.cloudflare.com/workers/wrangler/commands/d1/), and [Android network-state guide](https://developer.android.com/develop/connectivity/network-ops/reading-network-state).
