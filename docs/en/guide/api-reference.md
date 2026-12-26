# API reference

Worker JSON endpoints return `Cache-Control: no-store, private` and `X-Content-Type-Options: nosniff`. MCP uses Streamable HTTP at `/mcp`; REST endpoints support Android pairing, sync, device-action polling, and webhook configuration.

## Authentication and scopes

The Android app verifies GitHub by submitting a pasted PAT; new-device pairing also requires `PAIRING_SECRET`. The Worker gets the numeric account ID from GitHub `/user` and binds it to that device; there is no global user allowlist. The PAT is not written to D1 or returned to the app/MCP. Prefer a token with only `read:user` and submit it only to a Worker you trust. Pairing returns a one-time `deviceToken` for device upload/management. MCP access is not enabled by pairing: the app must separately submit a PAT and the current device write token to receive a 30-day `mcpToken`; the PAT account must match the device owner. D1 stores only SHA-256 hashes of CanaryMCP tokens; Android encrypts plaintext tokens with Keystore. Remote MCP OAuth issues an MCP token for a phone-approved device only when its GitHub identity matches the device owner.

| Endpoint | Credential | Scope |
| --- | --- | --- |
| `GET /health` | None | Health and database availability. |
| `POST /v1/auth/github/pat` | Pair: pairing secret; claim: old device token; MCP: current device write token and device ID | Verify a one-time PAT and complete pairing, claiming, or MCP token issuance. |
| `POST /v1/auth/github/device` | Pair mode: pairing secret; claim mode: old device token; MCP mode: current device write token and linked device ID | Start a GitHub Device Flow session (legacy compatibility endpoint; Android currently uses PAT). |
| `POST /v1/auth/github/poll` | Session ID | Poll and complete one pairing, claim, or MCP login. |
| `GET /v1/auth/providers` | None | Worker checks configuration, health, and OIDC discovery server-to-server; unavailable providers return an empty list. |
| `POST /v1/auth/github/reauth` | Paired device write token + PAT for its current owner | Re-verify the numeric GitHub ID and issue a five-minute, one-use reauth token. |
| `POST /v1/auth/voidnexus/link/start` | Paired device write token + reauth token | Create a five-minute VoidID OIDC link session. |
| `POST /v1/auth/voidnexus/pair/start` | Pairing secret | Start a five-minute VoidID sign-in for a new device. |
| `GET /v1/auth/voidnexus/callback` | Browser OIDC authorization code/state | Exchange the code and validate PKCE, state, nonce, signature, and issuer. |
| `GET /v1/auth/voidnexus/status?sessionId=<UUID>` | Random session ID | Poll temporary sign-in state; authentication does not itself confirm a link. |
| `POST /v1/auth/voidnexus/link/confirm` | Paired device write token | Explicitly confirm or cancel the link to the current GitHub owner. |
| `POST /v1/auth/voidnexus/pair/confirm` | Pairing secret | Explicitly confirm or cancel pairing; one session can issue only one device token. |
| `POST /v1/pair` | None | Retired; always returns `410 github_login_required`. |
| `POST /v1/context` | `deviceToken` | Validate and replace one latest snapshot. |
| `GET /v1/context` | `mcpToken` | Read this device's current context. |
| `DELETE /v1/context` or `/v1/context/{category}` | `deviceToken` | Delete this device's context. |
| `GET /v1/webhook` | `mcpToken` | State and update time only. |
| `PUT /v1/webhook`, `DELETE /v1/webhook` | `deviceToken` | Configure, enable, or delete destination. |
| `DELETE /v1/device` | `deviceToken` | Revoke device and cascade-delete its data; a legacy unlinked device may only use its old token to revoke itself. |
| `POST /v1/actions` | `mcpToken` | Validate and enqueue a screen, SMS, file, camera, or code action; at most one pending request per device. |
| `GET /v1/actions/{requestId}` | `mcpToken` | Read action status; a terminal row is atomically deleted when consumed, so the result is returned once. |
| `GET /v1/device/actions/next` | `deviceToken` | Phone retrieves the oldest unexpired request; an `actions` query parameter can narrow the action types but grants no authority. |
| `POST /v1/device/actions/{requestId}/result` | `deviceToken` | Phone submits a completed/denied/failed result using the action-specific schema. |
| `POST /mcp` | `mcpToken` | Read context, enqueue bounded phone actions, or send to the configured webhook. |

Use `Authorization: Bearer <token>`. Never put tokens in URLs, query strings, or logs.

The MCP token can enqueue bounded phone actions, but execution always depends on Android's local toggles and approval mode. **Always approve** is the default and prompts for each action; local **Auto-allow (including high-risk actions)** skips in-app prompts but cannot bypass app toggles, system permissions, Android file pickers, or the system camera UI. Worker/MCP cannot read or change the local approval mode.

Each device can have at most one pending action; requests expire after two minutes. D1 temporarily stores JSON arguments/results: unhandled arguments are cleared on the next phone poll, a later request, or the five-minute Cron cleanup. MCP atomically consumes a terminal result once, deleting its row. Unconsumed result bodies are cleared about 10–15 minutes after completion; terminal/expired rows are removed after 24 hours. SMS bodies and screen text pass through this Worker queue.

## Android app: GitHub PAT verification

The app sends the entered PAT over HTTPS to the configured Worker. The Worker uses it for GitHub `GET /user` and binds the returned numeric ID to a new device, or checks that it matches the existing device owner for claim/MCP mode. The PAT is not persisted in D1 or included in the authorization response; the app clears the input when submitting. Prefer a classic PAT with only `read:user`, and submit it only to a Worker you trust.

```http
POST /v1/auth/github/pat
Authorization: Bearer <existing-deviceToken>  # claim/mcp mode
Content-Type: application/json
```

```json
{"mode":"pair","githubPat":"<GitHub PAT>","pairingSecret":"<PAIRING_SECRET>","label":"My Android phone"}
```

To issue an MCP token for a linked device, send `{"mode":"mcp","githubPat":"<GitHub PAT>","deviceId":"<device UUID>"}` with that device's current write token in the authorization header. To claim a legacy device, send `{"mode":"claim","githubPat":"<GitHub PAT>"}` with its old device token; success rotates that token immediately. This endpoint is for Android PAT verification only; Remote MCP OAuth remains separate.

## GitHub Device Flow (compatibility endpoint)

```http
POST /v1/auth/github/device
Authorization: Bearer <existing-deviceToken>  # claim/mcp mode
Content-Type: application/json
```

```json
{"mode":"pair","pairingSecret":"<PAIRING_SECRET>","label":"My Android phone"}
```

For separate MCP access, a linked device starts `{"mode":"mcp","deviceId":"<device UUID>"}` with its current device write token in the authorization header. A legacy app can claim its old device with `{"mode":"claim"}` and its existing device token; after GitHub verification, the old write token is immediately rotated. This Device Flow is a legacy compatibility endpoint; Android currently uses PAT.

The `201` start response contains `sessionId`, `userCode`, `verificationUri`, `expiresIn`, `intervalSeconds`, and `purpose`. After the user enters the code on GitHub, the app polls `POST /v1/auth/github/poll` with `{"sessionId":"<UUID>"}` at the supplied interval. The completed session can be consumed only once: pairing returns `deviceId` and `deviceToken`; MCP login returns a 30-day `mcpToken` and `expiresAt`. A lost or expired MCP token can be reissued by signing in again, which revokes the previous MCP token for that device.

## Optional VoidID / VoidNexus sign-in

`GET /v1/auth/providers` returns `voidnexus` only when all required secrets and the exact callback URI are valid and the Worker can reach `https://account.boomdee.dpdns.org/api/health` and validate OIDC discovery. The Worker makes direct HTTPS requests, so browser CORS is irrelevant. Upstream failures, redirects, or mismatched issuer/endpoints/PKCE/JWKS capabilities produce `{ "providers": [] }`; Android should then hide the entry. The OAuth client secret is never returned to the app.

ID-token verification accepts only the fixed `RS256` and `EdDSA` allowlist, and only when discovery declares the selected algorithm. `RS256` is bound to RSA keys of at least 2048 bits using PKCS#1 v1.5/SHA-256; `EdDSA` is bound to `OKP/Ed25519`. The selected algorithm must match the unique JWKS `kid` and key type; when present, JWK `alg`, `use`, and `key_ops` must also match the verification purpose. `none`, unknown algorithms, duplicate `kid` values, and mismatched keys are rejected. Each callback fetches the issuer's current JWKS, so published key rotations take effect without a stale-key fallback.

To link an existing device, Android first submits a PAT for the device's current GitHub owner to `POST /v1/auth/github/reauth`. The Worker re-checks the numeric GitHub ID and stores only a hash of the reauth token in D1. `POST /v1/auth/voidnexus/link/start` creates an OIDC session with random state, nonce, and PKCE S256, and consumes the proof with session creation in one D1 batch. New-device pairing uses `POST /v1/auth/voidnexus/pair/start` and still requires the existing pairing secret.

After the browser returns to `/v1/auth/voidnexus/callback`, Android polls the status endpoint. `authenticated` means the OIDC identity was verified; it does not mean the link was saved. Link confirmation sends `{"sessionId":"<UUID>","confirmed":true}` with the current device write token; use `confirmed:false` to cancel. New-device confirmation also includes `pairingSecret`; D1 consumes the session atomically so it cannot issue duplicate device tokens.

The identity key is `(issuer, sub)`. Email and display name are short-lived review hints only: they are not persisted as identity mappings and are never used to merge accounts. Linking requires fresh GitHub PAT verification for the existing owner and an explicit user confirmation. If the subject already belongs to another numeric GitHub owner, the Worker returns `409 identity_owner_conflict` without changing the mapping. Remote MCP OAuth, GitHub Device Flow, PAT pairing, device tokens, and MCP tokens remain separate.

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
| `400` | `invalid_json`, `invalid_context`, `invalid_action`, `invalid_result`, `invalid_request_id`, `invalid_webhook_config`, `body_too_large` | Invalid JSON, shape/value, or size. |
| `401` | `unauthorized`, `invalid_credentials`, `github_reauthentication_required`, `github_pat_invalid` | Invalid bearer token, pairing secret, or expired/consumed short-lived GitHub reauth proof. |
| `404` | `not_found` | Unknown path or action request already consumed/cleaned up. |
| `403` | `github_identity_mismatch` | The PAT's numeric GitHub account does not match the device owner. |
| `409` | `action_pending`, `already_closed`, `device_already_linked`, `identity_owner_conflict` | A request is already pending/closed, or the VoidID subject already belongs to another GitHub owner. |
| `410` | `github_login_required`, `github_session_expired`, `identity_confirmation_expired` | Legacy pairing is retired, or a short-lived sign-in/confirmation session expired or was consumed. |
| `429` | `rate_limited`, `poll_too_soon` | Login starts are rate limited by IP, or the GitHub polling interval has not elapsed. |
| `405` | `method_not_allowed` | Unsupported method; `Allow` lists accepted methods. |
| `503` | `github_auth_not_configured`, `github_device_flow_disabled`, `webhook_not_configured`, `database_unavailable`, `voidnexus_unavailable` | Required auth/webhook configuration is missing, GitHub Device Flow is disabled, the database is unavailable, or VoidNexus configuration/health/discovery checks fail. |
| `500` | `internal_error` | Unclassified error; request body and secrets are not echoed. |

Webhook MCP failures return a generic message and status only. Upstream response bodies, URLs, and query credentials are not returned.
