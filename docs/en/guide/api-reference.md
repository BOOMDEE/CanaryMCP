# API reference

Worker JSON endpoints return `Cache-Control: no-store, private` and `X-Content-Type-Options: nosniff`. MCP uses Streamable HTTP at `/mcp`; REST endpoints support Android pairing, sync, device-action polling, and webhook configuration.

## Authentication and scopes

`POST /v1/pair` accepts a pairing secret of at least 32 characters and returns two random bearer tokens once: `deviceToken` for Android upload/management and `mcpToken` for context reads, bounded phone-action requests, and MCP tools. Use 32 random bytes encoded as base64url in production. D1 stores only SHA-256 token hashes. Android encrypts the token values with Keystore. Both tokens belong to one device.

| Endpoint | Credential | Scope |
| --- | --- | --- |
| `GET /health` | None | Health and database availability. |
| `POST /v1/pair` | Pairing secret in body | Create device and return tokens. |
| `POST /v1/context` | `deviceToken` | Validate and replace one latest snapshot. |
| `GET /v1/context` | `mcpToken` | Read this device's current context. |
| `DELETE /v1/context` or `/v1/context/{category}` | `deviceToken` | Delete this device's context. |
| `GET /v1/webhook` | `mcpToken` | State and update time only. |
| `PUT /v1/webhook`, `DELETE /v1/webhook` | `deviceToken` | Configure, enable, or delete destination. |
| `DELETE /v1/device` | `deviceToken` | Revoke device and cascade-delete its data. |
| `POST /v1/actions` | `mcpToken` | Validate and enqueue a screen/SMS action; at most one pending request per device. |
| `GET /v1/actions/{requestId}` | `mcpToken` | Read action status; a terminal row is atomically deleted when consumed, so the result is returned once. |
| `GET /v1/device/actions/next` | `deviceToken` | Phone retrieves the oldest unexpired request. |
| `POST /v1/device/actions/{requestId}/result` | `deviceToken` | Phone submits a completed/denied/failed result using the action-specific schema. |
| `POST /mcp` | `mcpToken` | Read context, enqueue bounded phone actions, or send to the configured webhook. |

Use `Authorization: Bearer <token>`. Never put tokens in URLs, query strings, or logs.

The MCP token can enqueue bounded phone actions, but Android's local toggles, system permissions, and per-action phone confirmation govern execution. It is not the device upload/management token and cannot bypass phone consent.

Each device can have at most one pending action; requests expire after two minutes. D1 temporarily stores JSON arguments/results: unhandled arguments are cleared on the next phone poll, a later request, or the five-minute Cron cleanup. MCP atomically consumes a terminal result once, deleting its row. Unconsumed result bodies are cleared about 10–15 minutes after completion; terminal/expired rows are removed after 24 hours. SMS bodies and screen text pass through this Worker queue.

## Pairing

```http
POST /v1/pair
Content-Type: application/json
```

```json
{"pairingSecret":"<PAIRING_SECRET>","label":"My Android phone"}
```

A `201` response contains `{deviceId, deviceToken, mcpToken, mcpUrl, expiresInDays}`. Store returned tokens immediately; if lost, re-pair and revoke the old device.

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

`POST /v1/actions` uses the MCP token to enqueue a request. It only queues work; the phone must be online and pass local authorization/confirmation before execution. Each device has at most one pending request. It expires after two minutes; another pending request returns `409 action_pending`.

```json
{"action":"screen.tap","args":{"x":5000,"y":5000}}
```

Allowed actions and arguments:

| `action` | `args` | Boundary |
| --- | --- | --- |
| `screen.read`, `screen.back`, `screen.home` | `{}` | Screen read returns at most 100 accessibility nodes from the active window. |
| `screen.tap` | `x`, `y` | Integer coordinates normalized to screen width/height in the range 0–10000. |
| `screen.swipe` | `startX`, `startY`, `endX`, `endY`, `durationMs` | Coordinates 0–10000; duration 100–1500 ms. |
| `screen.type` | `text` | 1–500 characters; after phone confirmation, text is set only in a focused non-password field. |
| `sms.read` | `limit` (1–20), optional `address` | At most 20 messages; response is schema-validated. |
| `sms.send` | `address`, `text` | Address 5–40 characters; body 1–1,600 characters. Each confirmation displays the full address and body. |

`202` returns `{requestId, action, status: "pending", createdAt, expiresAt}`. MCP polls `GET /v1/actions/{requestId}`; status is `pending`, `completed`, `denied`, `failed`, or `expired`. Reading a terminal result atomically deletes the request row, so success content is returned once. The phone polls `GET /v1/device/actions/next` and posts `completed`, `denied`, or `failed` to `POST /v1/device/actions/{requestId}/result`. Arguments/results are temporarily stored as D1 JSON: expired pending arguments are cleared by the next request/poll or five-minute Cron cleanup; unread result bodies are cleared about 10–15 minutes after completion, and queue rows after 24 hours.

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
| `401` | `unauthorized`, `invalid_credentials` | Invalid bearer token or pairing secret. |
| `404` | `not_found` | Unknown path or action request already consumed/cleaned up. |
| `409` | `action_pending`, `already_closed` | A phone action is already pending, or a result was already submitted. |
| `405` | `method_not_allowed` | Unsupported method; `Allow` lists accepted methods. |
| `503` | `pairing_not_configured`, `webhook_not_configured`, `database_unavailable` | Missing Worker configuration or database outage. |
| `500` | `internal_error` | Unclassified error; request body and secrets are not echoed. |

Webhook MCP failures return a generic message and status only. Upstream response bodies, URLs, and query credentials are not returned.
