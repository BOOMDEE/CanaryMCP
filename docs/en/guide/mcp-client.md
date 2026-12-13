# MCP client

CanaryMCP exposes a Streamable HTTP MCP endpoint at `https://<worker-domain>/mcp`. Authenticate with the **MCP token issued after separate PAT verification in Android**, not the device-write token. The PAT must belong to the same GitHub account bound to the device. MCP tokens last 30 days. It can read context and enqueue bounded phone actions; phone-side consent still controls execution.

```json
{
  "mcpServers": {
    "canarymcp": {
      "url": "https://<your-worker-domain>/mcp",
      "headers": { "Authorization": "Bearer <MCP-token>" }
    }
  }
}
```

Client configuration formats vary; use the client’s own fields or UI. This is a placeholder example, not a usable credential. Never commit the token or paste it into a public issue.

| Tool | Input | Result |
| --- | --- | --- |
| `read_device_context` | Required `category`: location, battery, usage, accessibility, device, network, or storage | Latest non-expired snapshot for that category. Reads one category at a time to reduce accidental access and bound each response. Missing data does not prove a category is disabled or the current device state. |
| `get_device_status` | None | Device label, available categories, expiry times; no payload values. |
| `get_webhook_status` | None | Configured/enabled state and update time; no URL or secret. |
| `get_webhook_delivery_history` | None | Latest ten delivery IDs, timestamps, and HTTP outcomes; no message body. |
| `send_webhook_message` | `title` up to 120 chars; `message` up to 1,600 chars | Sends short text to the single destination configured in Android. It does not accept a URL or device context. |
| `request_screen_read` | None | Queues a request to read the current screen; the phone must confirm each request. |
| `request_screen_action` | `action`: screen.tap/swipe/back/home/type; tap/swipe coordinates normalized 0–10000, swipe duration 100–1500 ms, text up to 500 chars | Every action requires its own phone confirmation; exact input text appears in the prompt and password fields are rejected. |
| `request_sms_read` | `limit` (1–20), optional `address` | Queues a read request; the phone must confirm and have separate SMS-read consent, the default SMS role, and Android permission. |
| `request_sms_send` | `address` and `text` | For every message, the phone shows the full destination and body and asks for confirmation; carrier charges may apply. |
| `get_phone_action_result` | `requestId` | Retrieves a queued request's status; terminal results are consumed once. |

## Standard OAuth and migrations

The ChatGPT OAuth flow uses GitHub Device Flow and binds the redirect URI, PKCE challenge, state, client, and approved device. The GitHub account used for OAuth must match the numeric ID bound to the phone-approved device; there is no global user allowlist, so each user can authorize their own devices. OAuth re-authorization does **not** revoke a legacy token. The old token-rotation behavior applies only to native Android re-pairing or related native login operations.

Before production, apply every pending migration in order: `0005_standard_oauth.sql`, `0006_oauth_resource_device_approval.sql`, `0007_oauth_token_tracking.sql`, `0008_oauth_abuse_limits.sql`, and `0009_oauth_codes_github_user.sql`. Migration 0008 adds atomic D1 limits for public registration, authorization starts, and polling, plus an IP hash on incomplete OAuth sessions; migration 0009 binds authorization codes to the GitHub user ID. Any authorization code issued before migration 0009 that has not yet been exchanged will stop working; the user can restart authorization. Deployment, external ChatGPT interoperability, and real-device authorization still require staging/production verification.

Dynamic OAuth clients record their last use during registration, authorization, and code exchange. The Worker Cron removes clients unused for 180 days when they have no unexpired authorization session or code, keeping the registration table bounded without interrupting an active flow. After that idle period, the client ID is no longer valid and the MCP client must register and authorize again; client IDs are not permanent. Clients created by older migrations have no `last_used_at` and are evaluated using `created_at`, avoiding a destructive migration conflict.

Ask the model to read only the categories needed for the task. Treat context as private; do not infer that missing data means the user denied permission or that a category is empty.

The first phone-action tool call only means “queued,” not completed. The phone must be online; poll `get_phone_action_result` with the returned `requestId`. A request expires after two minutes. Completed result bodies are retained for about 10 minutes; D1 request rows are removed after 24 hours. Screen read/control and SMS read/send have independent app toggles; a phone-side denial, revocation, or missing permission prevents execution.

## Webhook side effect

MCP can read context for its paired device and queue bounded phone actions, subject to independent app toggles and a confirmation on the phone for every action. It cannot read another device, write context, run arbitrary SQL, or bypass that confirmation. The webhook tool sends data outside the MCP server. It must be enabled in the paired app, and its tool description instructs the AI to call it only when the user explicitly asks to send that message. Repeated calls can create repeated notifications; each has a unique `deliveryId` for receiver-side deduplication.

`delivered=true` means the configured HTTP server returned 2xx, not that a downstream app displayed it. Redirects are not followed, and upstream response bodies are never returned. After the owner deletes the webhook, later send requests are rejected. Revoking the device invalidates both tokens.
