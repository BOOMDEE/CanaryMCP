# MCP client

CanaryMCP exposes a Streamable HTTP MCP endpoint at `https://<worker-domain>/mcp`. An MCP client connects with standard OAuth through a three-step page: enter the six-character Base32 DeviceID shown in Android, check the request source and matching six-digit one-time code in the phone inbox and explicitly approve or reject, then let the browser finish authorization. The page displays the code and a waiting state; authorization does not complete until the phone approves. The OAuth MCP bearer token can read context and enqueue bounded phone actions; the phone's local approval mode governs execution and cannot be changed by MCP. Do not use the device-write token as the MCP credential.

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
| `request_screen_read` | None | Queues a screen read; default per-action approval applies, and screen consent plus the accessibility service are required. |
| `request_screen_action` | `action`: screen.tap/swipe/back/home/type; tap/swipe coordinates normalized 0–10000, swipe duration 100–1500 ms, text up to 500 chars | Follows the phone's local approval mode; under the default mode the action and exact input text appear in the prompt, and password fields are rejected. |
| `request_sms_read` | `limit` (1–20), optional `address` | Follows the local approval mode; requires separate SMS consent, the default SMS role, and Android permission. |
| `request_sms_send` | `address` and `text` | Under the default mode, shows the full destination/body before sending; carrier charges may apply. Auto-allow skips the in-app prompt. |
| `request_phone_file_read` | None | The owner selects one text file in Android's system picker per request; returns at most 12 KiB and accepts no device path. |
| `request_phone_file_write` | `fileName` and `content` (up to 4,000 UTF-8 bytes) | The Android Save As picker still requires the owner to choose a destination; the document provider controls overwrite behavior. |
| `request_phone_camera_capture` | None | The owner captures in Android's system camera UI; only a compressed JPEG preview up to 20 KiB is returned, not a saved original. |
| `run_phone_javascript` | `code` (up to 4,000 UTF-8 bytes) | Rhino limits execution to 100,000 instructions, 2 seconds, and 4,000 output bytes; no Java/Android, file, network, or native bridge. No separate hard memory quota; use trusted code only. |
| `get_phone_action_result` | `requestId` | Retrieves a queued request's status; terminal results are consumed once. |

Phone actions default to **Always approve**. The owner can enable **Auto-allow (including high-risk actions)** on the phone to skip in-app prompts for enabled actions. It does not bypass separate app toggles, Android permissions, the system file picker, or camera UI; MCP/Worker cannot change the mode.

## Standard OAuth and migrations

The OAuth page shows three steps: enter the DeviceID, confirm on Android, and complete authorization. After the six-character Base32 DeviceID is entered, the page shows the six-digit one-time code and waits while the app inbox shows the same code and request source. Check both, then explicitly approve or reject on Android; the code does not need to be typed into the phone again. The browser completes the callback only after approval. No GitHub login or account match is required. The code expires after ten minutes and is single-use. Rotating a DeviceID cancels every unfinished authorization. Redirect URI, PKCE challenge, state, client, and device are bound; authorization codes can also be exchanged once.

Before production, apply all pending migrations in order, including upstream `0011_voidnexus_auth.sql`, then `0012_device_ids_and_pairing_codes.sql` and `0013_oauth_device_requests.sql`. The latter two add six-character Base32 DeviceIDs, approval rate limits, encrypted temporary codes, rejection state, and inbox rate limiting; older unredeemed authorizations should be restarted. The Worker must configure `PAIRING_SECRET`; Android pairing does not send it. The new flow does not need `CANARYMCP_GITHUB_OAUTH_CLIENT_ID`. Legacy GitHub PAT/Device Flow login and issuance routes return 410; only `/v1/auth/github/reauth` remains as an optional VoidNexus identity-link entry point and is not used by new pairing or MCP OAuth. Optionally set Worker Secret `WHITELIST` to comma-, space-, or semicolon-separated IDs such as `ABC234,BBBBBB`; without it pairing is open to reachable clients, so enable it for public deployments. Verify external ChatGPT interoperability and real-device authorization in staging/production.

Dynamic OAuth clients record their last use during registration, authorization, and code exchange. The Worker Cron removes clients unused for 180 days when they have no unexpired authorization session or code, keeping the registration table bounded without interrupting an active flow. After that idle period, the client ID is no longer valid and the MCP client must register and authorize again; client IDs are not permanent. Clients created by older migrations have no `last_used_at` and are evaluated using `created_at`, avoiding a destructive migration conflict.

Ask the model to read only the categories needed for the task. Treat context as private; do not infer that missing data means the user denied permission or that a category is empty.

The first phone-action tool call only means “queued,” not completed. The phone must be online; poll `get_phone_action_result` with the returned `requestId`. A request expires after two minutes. Unread result bodies are cleared about 10–15 minutes after completion; D1 request rows are removed after 24 hours. Screen, SMS, file, camera, and code actions require their separate app toggles and follow the phone's local approval mode; denial, revocation, or missing system requirements prevents execution.

## Webhook side effect

MCP can read context for its paired device and queue bounded phone actions, subject to separate app toggles, system requirements, and the phone's local approval mode. The default is per-action approval; local auto-allow skips in-app prompts but cannot bypass Android permissions, the file picker, or camera UI. It cannot read another device, write context, or run arbitrary SQL. The webhook tool sends data outside the MCP server. It must be enabled in the paired app, and its tool description instructs the AI to call it only when the user explicitly asks to send that message. Repeated calls can create repeated notifications; each has a unique `deliveryId` for receiver-side deduplication.

`delivered=true` means the configured HTTP server returned 2xx, not that a downstream app displayed it. Redirects are not followed, and upstream response bodies are never returned. After the owner deletes the webhook, later send requests are rejected. Revoking the device invalidates both tokens.
