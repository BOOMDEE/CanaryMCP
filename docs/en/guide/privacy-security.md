# Privacy & security

This page describes the repository's implementation, not an independent security audit, legal privacy notice, production certification, or support commitment. Before release, maintainers still need real-device permission/revocation tests, production Cloudflare integration tests, a final privacy and data-processing notice, a private vulnerability-reporting channel, a support route, and distribution-policy review for accessibility service use.

## Data flow

New-device pairing requires the shared pairing secret and a pasted GitHub PAT. The Worker calls GitHub `/user`, then binds the returned numeric account ID to that device; there is no global user allowlist. The PAT is not stored in D1 or returned to the app/MCP. Issuing the Android device's MCP token requires submitting a PAT for the same account again. Remote MCP OAuth uses a separate GitHub Device Flow, but its GitHub account must also match the numeric ID of the phone-approved device. Context is opted into by category and manually synced in Android → the Worker authenticates the device write token and validates the snapshot → D1 keeps one latest row per device/category for up to seven days → REST/MCP revalidates stored rows against the current schema. The separate MCP token reads this device's context and enqueues bounded phone actions; separate app toggles, system permissions, and the phone's local approval mode govern execution. The default is per-action approval; auto-allow can only be enabled locally and cannot bypass Android permissions, the system file picker, or camera UI. Category deletion requests remove rows; device revocation cascades across the device.

During pairing, the app sends the entered `PAIRING_SECRET` and PAT to the configured Worker root URL; PAT verification requires HTTPS even in Debug builds. Ordinary local Debug API calls may use the Android emulator loopback URL, while production Worker URLs always require HTTPS. Pair only with a Worker you control or fully trust.

## Remote phone actions

The MCP token can enqueue bounded screen, SMS, file, camera, and inline JavaScript actions. File reads are limited to one text file the owner selects in Android's system picker for each request; arbitrary paths and directory browsing are not accepted. Code execution accepts only inline MCP input and cannot execute code from phone files or change local policy. Android checks separate app toggles and system requirements, then follows the phone's local approval mode. **Always approve** is the default; **Auto-allow (including high-risk actions)** skips in-app prompts for enabled actions but does not bypass Android permissions, the system file picker, or camera UI. Denial, revoked permissions, or expiry prevents execution.

The device must be online to receive a request. When remote screen access is enabled and the owner has enabled the accessibility service in Android settings, the service polls screen/SMS actions every 1.5 seconds. File, camera, and code actions are polled by the foreground app; SMS is also polled there when the accessibility service does not own polling. Background/offline requests expire after two minutes.

File reads require the owner to choose one text file in Android's system picker and return at most 12 KiB; writes accept at most 4,000 UTF-8 bytes and still require choosing a Save As destination. The system camera returns only a compressed JPEG preview up to 20 KiB. JavaScript runs only inline MCP input up to 4,000 UTF-8 bytes, with limits of 100,000 instructions, two seconds, and 4,000 output bytes; it exposes no Java/Android, file, network, or native bridge. Rhino has no separate hard memory quota, so only trusted requests should run.

The Worker D1 action table temporarily stores request arguments and results as JSON, including possible SMS bodies/addresses, screen text, selected-file contents, text to write, camera previews, and JavaScript code/output, without application-layer encryption. Pending arguments are cleared when completed/denied; unhandled requests expire after two minutes. MCP can atomically consume a terminal result once, which deletes the request row. Unread result bodies are cleared by a five-minute Cron once they are ten minutes old (roughly 10–15 minutes in practice); status rows are removed after 24 hours. Device revocation cascades to the action queue.

SMS reading requires `READ_SMS` and the default SMS role and returns at most 20 messages. Sending requires `SEND_SMS`. Under **Always approve**, the phone shows the full destination/body before each send; auto-allow skips that in-app prompt but still requires the separate toggle and Android permission. Android classifies `READ_SMS` as hard-restricted, so the installer may refuse to grant it; the default SMS role also has component requirements. CanaryMCP is not a full SMS/MMS client and discloses that before the role request. Android's [Telephony documentation](https://developer.android.com/reference/android/provider/Telephony) describes the default SMS app contract; see also [RoleManager](https://developer.android.com/reference/android/app/role/RoleManager). [Google Play SMS policy](https://support.google.com/googleplay/android-developer/answer/10208820) limits access to eligible core functionality and requires declarations; store eligibility is not established.

Remote screen access uses the accessibility node tree, not screenshots; text filtering cannot cover every app. Android binds the service only after the user explicitly enables it. `canPerformGestures` is required for gesture dispatch; see the Android [AccessibilityService reference](https://developer.android.com/reference/android/accessibilityservice/AccessibilityService). The app does not designate itself as an accessibility tool. Google Play's [Accessibility API policy](https://support.google.com/googleplay/android-developer/answer/10964491) requires prominent disclosure and affirmative consent for general apps and restricts autonomous planning/execution. The default approval prompt and optional local auto-allow mode do not establish store approval.

## Data minimization

| Category | Main sensitivity | Boundary |
| --- | --- | --- |
| Battery | Device state | Opt-in, manual sync, latest value only. |
| Location | Highly sensitive location data | Separate precise/approximate options; turning precise mode off requests deletion of the old snapshot, and a coarse replacement is uploaded only after manual sync; approximate grid rounding; no background permission or route history. |
| App usage | Package names may reveal habits or health/work interests | Android Usage Access plus app opt-in; at most 15 active packages from 24 hours. |
| Accessibility | Could capture most visible screen text | One-shot arm with 2-minute expiry, node/text caps, skip password node text; still potentially sensitive and subject to distribution rules. |
| Device summary | Model, locale, time zone | No IMEI, Android ID, serial number, or advertising ID. |
| Network | Connectivity and metering state | Transport/capability snapshot only; no SSID, IP, MAC, DNS, or routes. |
| Storage | Free-space estimate | Rounded down to 64 MiB; no file system listing. |

All context categories are off by default. There is no background context collector or scheduled context upload. If remote screen access is enabled and the accessibility service is active, it polls the Worker every 1.5 seconds for requests; this polling does not read the screen. If only SMS is enabled, the app must remain in the foreground to poll.

## Storage and deletion

D1 stores device IDs, labels, GitHub numeric identities, SHA-256 hashes of separate device-write/MCP tokens, one latest context per device/category, and a temporary phone-action queue. MCP tokens expire after 30 days; a new GitHub login atomically rotates the device's previous MCP token. Legacy unlinked devices are denied cloud access until claimed through GitHub and their old write token is rotated; they may use that token only to revoke themselves. Action arguments/results are JSON without application-layer encryption and may contain SMS bodies or screen text. MCP consumes terminal results once; context snapshots stop being readable after seven days. Webhook URL/signing key are AES-GCM encrypted with `WEBHOOK_ENCRYPTION_KEY` and device-bound associated data.

The app can request category deletion, delete all snapshots, delete webhook settings/history, or revoke the entire device. Worker errors avoid echoing secrets. Review platform logs and production permissions before deployment.

## MCP and outbound messages

MCP can read context for its paired device and enqueue bounded phone actions; it offers no arbitrary SQL, cross-device access, context write, or AI-supplied webhook destination. Phone actions require separate app consent and follow the local approval mode; auto-allow cannot bypass system permissions, the file picker, or camera UI. Webhook is off by default and requires the owner to configure one HTTPS target in Android. Its tool accepts a short title/message, never adds context, and instructs the AI to call only when the user explicitly asks. The Worker enforces an 8-second timeout, refuses redirects, atomically limits each device to 5 sends/minute and 20/hour, and returns only the upstream HTTP status.

A destination's DNS can still be changed by its owner. The app does not pin DNS resolutions; URL syntax validation does not authenticate the receiver or review its policies. The current Wrangler config has no private-network VPC binding. Cloudflare's [Workers security model](https://developers.cloudflare.com/workers/reference/security-model/) says its outbound HTTP proxy restricts requests to public Internet services or the Worker's own origin; private services require an explicit [VPC Service binding](https://developers.cloudflare.com/workers-vpc/configuration/vpc-services/), which CanaryMCP does not support. Use only trusted public HTTPS destinations. Any custom egress proxy or VPC binding requires a separate SSRF threat review. A URL may contain a long-lived bearer credential and must be kept secret.

New-device pairing requires a secret of at least 32 characters (use a distinct random 32-byte base64url value) and a GitHub PAT. The Worker retrieves the numeric user ID from GitHub `/user` and binds it to the device; Remote MCP OAuth issues a token only when its GitHub identity matches the phone-approved device owner. Login starts are counted by hashed source IP in D1, limited to eight per 15-minute window; Device Flow polling also enforces GitHub's returned interval. The legacy `/v1/pair` endpoint always returns `410`. This is not a complete edge defense against distributed abuse; production should also use Cloudflare WAF/rate limiting and monitor unusual traffic.

## Secrets and rotation

Production requires the GitHub Actions variable `CANARYMCP_GITHUB_OAUTH_CLIENT_ID` for Remote MCP OAuth, plus secrets `CANARYMCP_PAIRING_SECRET`, `WEBHOOK_ENCRYPTION_KEY`, and a scoped Cloudflare API token. The GitHub OAuth App must have Device Flow enabled; no fixed GitHub account allowlist is needed. The encryption key must be 32 random bytes encoded as base64url. Never put real secrets in source, `wrangler.jsonc`, screenshots, issues, or commits. If the encryption key is lost or replaced, existing webhook ciphertext cannot be decrypted. Delete configured webhooks in Android before rotating and re-enter them after deploying the new key. Revoke/re-pair if token credentials are lost.

## Vulnerability reporting

`SECURITY.md` currently notes that no private reporting channel or response-time commitment has been set up. Do not post exploit details, credentials, or user data in public issues. Maintainers should enable GitHub Private Vulnerability Reporting or add a private address before release.

Further reading: [Data & permissions](https://github.com/BOOMDEE/CanaryMCP/blob/main/DATA-PRIVACY.md), [Security policy](https://github.com/BOOMDEE/CanaryMCP/blob/main/SECURITY.md), [Webhook guide](/en/guide/webhooks), and [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/).
