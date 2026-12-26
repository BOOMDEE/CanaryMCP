# API reference

Worker JSON endpoints return `Cache-Control: no-store, private` and `X-Content-Type-Options: nosniff`. MCP uses Streamable HTTP at `/mcp`; REST endpoints support Android pairing, sync, device-action polling, and webhook configuration.

## Authentication and scopes

Android pairing sends only a six-character Base32 DeviceID and device label; it requires no GitHub PAT, GitHub identity link, or user-entered fixed pairing key. The Worker must keep `PAIRING_SECRET` configured server-side (at least 32 characters) for OAuth-code hashing/encryption and pairing rate limiting; Android never receives it. The ChatGPT authorization page asks for the DeviceID; the paired app inbox shows the source, six-digit code, and expiry for explicit approval or rejection. The code expires after ten minutes and can be used once. D1 stores CanaryMCP token hashes; Android encrypts its device-write token with Keystore.

| Endpoint | Credential | Scope |
| --- | --- | --- |
| `GET /health` | None | Health and database availability. |
| `POST /v1/pair` | No client credential; body contains only `deviceId` and `label` | Creates a pairing and returns a device-write token; the Worker must configure `PAIRING_SECRET`, and `WHITELIST` can restrict IDs. |
| `POST /v1/device/id` | Current `deviceToken` | Rotate/update this phone’s DeviceID; rejects collisions and allowlist misses. |
| `GET /oauth/authorize` / `POST /oauth/authorize` | OAuth client and PKCE fields; POST also includes DeviceID | Render the authorization page and create a pending one-time code. |
| `GET /oauth/device-requests` | Current `deviceToken` | Read up to 20 unexpired requests for this device, including source host, six-digit code, and expiry; limited to 30 requests per device per minute. |
| `POST /oauth/device-approve` | Current `deviceToken`, request ID, six-digit code, and `approve` / `reject` decision | Explicitly approve or reject and consume the request code once; legacy code-only approval body remains supported. |
| `POST /oauth/poll` / `POST /oauth/token` | Authorization session / code and PKCE verifier | Poll approval and exchange the OAuth access token. |
| `GET /v1/auth/providers` | None | Optional identity-link configuration/health; returns no providers when unavailable. |
| `POST /v1/auth/github/reauth` | Current device-write token + its owner's GitHub PAT | Only for optional VoidNexus identity linking; not used for new pairing or MCP OAuth. |
| `/v1/auth/voidnexus/link/*` | Current device-write token and optional link-session credentials | Optional identity-link flow; not part of new DeviceID pairing or phone approval. |
| `/v1/auth/voidnexus/pair/*` | Legacy pairing credentials | Compatibility flow for older clients; new Android pairing uses `/v1/pair`. |
| `/v1/auth/github` and all subpaths except `/reauth` | None | Return `410 {"error":"github_auth_disabled"}`; no D1 access, GitHub request, or credential issuance. |
| `POST /v1/context` | `deviceToken` | Validate and replace one latest snapshot. |
| `GET /v1/context` | `mcpToken` | Read this device's current context. |
| `DELETE /v1/context` or `/v1/context/{category}` | `deviceToken` | Delete this device's context. |
| `GET /v1/webhook` | `deviceToken` or `mcpToken` | State and update time only; no URL or signing secret. |
| `PUT /v1/webhook`, `DELETE /v1/webhook` | `deviceToken` | Configure, enable, or delete destination. |
| `DELETE /v1/device` | `deviceToken` | Revoke the device and its associated data; legacy GitHub login state is no longer used for authentication. |
| `POST /v1/actions` | `mcpToken` | Validate and enqueue a screen, SMS, file, camera, or code action; at most one pending request per device. |
| `GET /v1/actions/{requestId}` | `mcpToken` | Read action status; a terminal row is atomically deleted when consumed, so the result is returned once. |
| `GET /v1/device/actions/next` | `deviceToken` | Phone retrieves the oldest unexpired request; an `actions` query parameter can narrow the action types but grants no authority. |
| `POST /v1/device/actions/{requestId}/result` | `deviceToken` | Phone submits a completed/denied/failed result using the action-specific schema. |
| `POST /mcp` | `mcpToken` | Read context, enqueue bounded phone actions, or send to the configured webhook. |

Use `Authorization: Bearer <token>`. Never put tokens in URLs, query strings, or logs.

## DeviceID, allowlist, and phone approval

A DeviceID is six uppercase Base32 characters (`A–Z`, `2–7`); it identifies a device and is not a secret. `POST /v1/pair` accepts only `{"deviceId":"ABC234","label":"My phone"}`; extra fields such as `pairingSecret` are rejected. `PAIRING_SECRET` is configured only on the Worker. A paired phone can call `POST /v1/device/id` with its current device-write token and `{"deviceId":"BBBBBB"}`. A successful rotation deletes every unfinished OAuth session for that device, including approved sessions whose code has not yet been exchanged. DeviceIDs must be unique.

For self-hosted Workers, set Worker Secret `WHITELIST`, for example `ABC234,BBBBBB`; commas, spaces, and semicolons are accepted separators. When unset, the allowlist is disabled. When configured, pairing, rotated IDs, and IDs requested in browser authorization must be listed. Invalid list syntax fails closed.

For ChatGPT, `GET /oauth/authorize` displays the DeviceID entry page. The browser submits OAuth/PKCE fields and the DeviceID to create a pending request. Android calls `GET /oauth/device-requests` with `Authorization: Bearer <deviceToken>`; the response contains only that device's unexpired requests (up to 20) and is limited to 30 calls per device per minute. Each item has `requestId`, `clientHost` from the redirect URI, a six-digit `code`, and `expiresAt`. The new app calls `POST /oauth/device-approve` with `{"requestId":"<session UUID>","code":"123456","decision":"approve"}` or with `decision` set to `reject`. A rejected session returns `access_denied` to the browser's `/oauth/poll`. The legacy `{ "code":"123456" }` body still approves a request. Codes expire after ten minutes and are single-use; D1 stores a `PAIRING_SECRET`-derived hash and AES-GCM ciphertext with the session ID as authenticated additional data, and clears both after approval or rejection. The code is not an access token. After approval, the browser polls `/oauth/poll` and exchanges the standard OAuth authorization code.

The MCP token can enqueue bounded phone actions, but execution always depends on Android's local toggles and approval mode. **Always approve** is the default and prompts for each action; local **Auto-allow (including high-risk actions)** skips in-app prompts but cannot bypass app toggles, system permissions, Android file pickers, or the system camera UI. Worker/MCP cannot read or change the local approval mode.

Each device can have at most one pending action; requests expire after two minutes. D1 temporarily stores JSON arguments/results: unhandled arguments are cleared on the next phone poll, a later request, or the five-minute Cron cleanup. MCP atomically consumes a terminal result once, deleting its row. Unconsumed result bodies are cleared about 10–15 minutes after completion; terminal/expired rows are removed after 24 hours. SMS bodies and screen text pass through this Worker queue.

## Optional VoidID / VoidNexus identity linking

VoidID/VoidNexus linking is optional and is not a prerequisite for `/v1/pair`, `/oauth/authorize`, or phone-inbox approval. The new DeviceID flow does not call these link/pair endpoints and requires no PAT or identity-provider sign-in. `GET /v1/auth/providers` advertises `voidnexus` only when configured and Worker-side health/discovery checks succeed; otherwise it returns `{ "providers": [] }`. The OAuth client secret is never returned to Android.

ID-token verification accepts only the fixed `RS256` and `EdDSA` allowlist, and only when discovery declares the selected algorithm. `RS256` is bound to RSA keys of at least 2048 bits using PKCS#1 v1.5/SHA-256; `EdDSA` is bound to `OKP/Ed25519`. The selected algorithm must match the unique JWKS `kid` and key type; when present, JWK `alg`, `use`, and `key_ops` must also match the verification purpose. `none`, unknown algorithms, duplicate `kid` values, and mismatched keys are rejected. Each callback fetches the issuer's current JWKS, so published key rotations take effect without a stale-key fallback.

If an operator chooses to enable optional account linking, `POST /v1/auth/github/reauth` re-checks the current device owner's numeric GitHub ID using the device-write token and owner's PAT; the subsequent OIDC link uses random state, nonce, and PKCE S256. Older VoidNexus pair endpoints remain separate for compatibility but are not used by the current Android pairing/approval flow.

After the browser returns to `/v1/auth/voidnexus/callback`, the status endpoint's `authenticated` state means only that OIDC identity was verified; it does not mean a link was saved. Optional link confirmation requires the current device-write token. The older pair confirmation continues to use its legacy pairing credential and consumes the session atomically to prevent duplicate device-token issuance.

The identity key is `(issuer, sub)`. Email and display name are short-lived review hints only; they are not persisted as identity mappings and are never used to merge accounts. Optional linking requires fresh owner reauthentication and explicit confirmation. If the subject already belongs to another numeric GitHub owner, the Worker returns `409 identity_owner_conflict` without changing the mapping. New DeviceID pairing and standard Remote MCP OAuth are independent of this link; legacy GitHub PAT/Device Flow authentication endpoints are disabled except for the explicit optional reauthentication endpoint.

## Context upload

```http
POST /v1/context
Authorization: Bearer <deviceToken>
Content-Type: application/json
```

```json
{
  "category": "network",
  "capturedAt": "2026-11-14T08:30:00.000Z",
  "payload": {
    "transport": "wifi",
    "internetAvailable": true,
    "validated": true,
    "metered": false,
    "capturedAt": "2026-11-14T08:30:00.000Z"
  }
}
```

Allowed categories: `location`, `battery`, `usage`, `accessibility`, `device`, `network`, and `storage`. Payload limit is 32 KiB; request limit is 40 KiB. Capture times cannot be over five minutes in the future or older than seven days. All seven payload types have strict field/type/count allowlists; unknown fields are rejected. Accessibility snapshots allow at most 100 nodes, and usage allows at most 15 apps. A `202` replaces the latest row for this device/category and sets a seven-day expiry.

## Phone-action queue

`POST /v1/actions` uses the MCP token to enqueue a request. It only queues work; when online, the phone checks its independent action toggles and Android permissions, then follows its locally stored approval mode (default: **Always approve**; **Auto-allow (including high-risk actions)** can skip the in-app prompt). The Worker/MCP cannot change that mode; the system file picker and camera UI still require user interaction. Each device has at most one pending request. It expires after two minutes; another pending request returns `409 action_pending`.

```json
{"action":"screen.tap","args":{"x":5000,"y":5000}}
```

Allowed actions and arguments:

| `action` | `args` | Boundary |
| --- | --- | --- |
| `screen.read`, `screen.back`, `screen.home` | `{}` | Screen read returns at most 100 accessibility nodes from the active window. |
| `screen.tap` | `x`, `y` | Integer coordinates normalized to screen width/height in the range 0–10000. |
| `screen.swipe` | `startX`, `startY`, `endX`, `endY`, `durationMs` | Coordinates 0–10000; duration 100–1500 ms. |
| `screen.type` | `text` | 1–500 characters; text is set only in a focused non-password field. |
| `sms.read` | `limit` (1–20), optional `address` | At most 20 messages; response is schema-validated. |
| `sms.send` | `address`, `text` | Address 5–40 characters; body 1–1,600 characters. Always-approve prompts display the full address and body. |
| `file.read` | `{}` | Android's system picker selects one text file per request; at most 12 KiB is returned. No device path is accepted. |
| `file.write` | `fileName`, `content` | Filename 1–80 characters with no path separators; at most 4,000 UTF-8 bytes. Android's Save As picker lets the user choose the destination. |
| `camera.capture` | `{}` | Uses Android's system camera; returns only a JPEG preview up to 20 KiB and does not save the original. |
| `code.run` | `code` | Inline JavaScript up to 4,000 UTF-8 bytes. Rhino limits execution to 100,000 instructions, 2 seconds, and 4,000 output bytes; no Java/Android, file, network, or native bridge is exposed. There is no separate hard memory quota; run trusted code only. |

`202` returns `{requestId, action, status: "pending", createdAt, expiresAt}`. MCP polls `GET /v1/actions/{requestId}`; status is `pending`, `completed`, `denied`, `failed`, or `expired`. Reading a terminal result atomically deletes the request row, so success content is returned once. The phone can use `GET /v1/device/actions/next?actions=file.read,file.write,camera.capture,code.run` to poll a subset; without the parameter it receives the oldest request of any type, while unknown or duplicate filter values return `400 invalid_action_filter`. The phone posts results to `POST /v1/device/actions/{requestId}/result`; Worker checks action-specific schemas and a 32 KiB total JSON limit. MCP tools are `request_phone_file_read`, `request_phone_file_write`, `request_phone_camera_capture`, and `run_phone_javascript`. Arguments/results are temporarily stored as D1 JSON: expired pending arguments are cleared by the next request/poll or five-minute Cron cleanup; unread result bodies are cleared about 10–15 minutes after completion, and queue rows after 24 hours.

## Delete and revoke

`GET /v1/context` returns current unexpired snapshots. `DELETE /v1/context/{category}` deletes a single allowlisted category. `DELETE /v1/context` deletes all context but keeps pairing and webhook configuration. `DELETE /v1/device` revokes both tokens and cascades to context, webhook, action queue, audit, and limit rows.

## Webhook configuration

`PUT /v1/webhook` strictly accepts only `url`, `signingSecret`, and boolean `enabled`. The destination must pass HTTPS hostname policy; the optional signing key must have at least 32 characters.

```http
PUT /v1/webhook
Authorization: Bearer <deviceToken>
Content-Type: application/json
```

```json
{"url":"https://receiver.example.net/hooks/<secret>","signingSecret":"<optional-32+-char-secret>","enabled":true}
```

The response contains `{ok, configured, enabled, updatedAt}` only; it never returns URL or secret. MCP `send_webhook_message` accepts only title and message. See [Webhook messages](/en/guide/webhooks).

## Errors

| HTTP | Error | Meaning |
| --- | --- | --- |
| `400` | `invalid_json`, `invalid_request`, `invalid_device_id`, `invalid_context`, `invalid_action`, `invalid_result`, `invalid_request_id`, `invalid_client_metadata`, `invalid_client_or_redirect_uri`, `invalid_grant`, `invalid_webhook_config`, `body_too_large` | Invalid JSON/fields, OAuth grant, or body size. |
| `401` | `unauthorized`, `invalid_credentials`, `github_reauthentication_required`, `github_pat_invalid` | Invalid bearer token or expired/consumed optional-link credentials. |
| `404` | `not_found`, `device_not_found`, `device_id_not_found` | Unknown path, unknown device ID, or a request already consumed/cleaned up. |
| `403` | `device_id_not_allowed`, `forbidden_origin`, `access_denied`, `github_identity_mismatch` | DeviceID is not allowlisted, browser Origin is denied, the user rejected authorization, or optional-link identity does not match. |
| `409` | `device_id_in_use`, `action_pending`, `already_closed`, `device_already_linked`, `identity_owner_conflict` | DeviceID collision, pending/closed action, or subject already belongs to another owner. |
| `410` | `github_auth_disabled`, `invalid_or_expired_code`, `invalid_session`, `session_expired`, `github_login_required`, `identity_confirmation_expired` | Legacy authentication is disabled or a one-time code/compatibility session expired or was consumed. |
| `429` | `rate_limited`, `poll_too_soon` | Pairing, OAuth, inbox, or optional compatibility flow exceeded its limit. |
| `405` | `method_not_allowed` | Unsupported method; `Allow` lists accepted methods. |
| `502` | `github_identity_unavailable` | Optional identity-link owner verification service is unavailable. |
| `503` | `pairing_not_configured`, `oauth_not_configured`, `whitelist_misconfigured`, `webhook_not_configured`, `database_unavailable`, `voidnexus_unavailable` | Worker pairing/OAuth secret is missing/too short, allowlist syntax is invalid, webhook/optional OIDC is unavailable, or the database is unavailable. |
| `500` | `pairing_failed`, `device_id_update_failed`, `internal_error` | Pairing or DeviceID update failed, or an unclassified server error; request body and secrets are not echoed. |

Webhook MCP failures return a generic message and status only. Upstream response bodies, URLs, and query credentials are not returned.
