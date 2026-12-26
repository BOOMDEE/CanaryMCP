# Android app

The Android app is a user-controlled collector. Every category starts disabled; there is no background polling or scheduled upload. The app reads and uploads the currently enabled snapshot only after the owner taps **Sync enabled data**.

| Category | Data | Permission and boundary |
| --- | --- | --- |
| Battery | Level, charging state, capture time | No runtime permission. |
| Location | Last-known coordinates, precision, source time | Android location permission plus a separate category toggle. Approximate mode rounds coordinates; precise location is separate. Turning precise mode off or revoking fine permission requests deletion of the old snapshot; a coarse snapshot is uploaded only after a later manual sync. No background permission or route history. |
| App usage | Up to 15 active packages, foreground duration, last-used time during the previous 24 hours | Owner must grant Usage Access in Android settings. Package names can be sensitive. |
| Accessibility snapshot | One target window, at most 100 nodes; node type, bounds, limited text/description, package name | Experimental and highly sensitive. Requires Android accessibility settings, app opt-in, and one manual capture arm. Expires after two minutes; text from password/editable nodes and their descendants is skipped, and no gestures are performed. Other screen text may still be sensitive, and store policies may restrict this use. |
| Device summary | Manufacturer/model, Android and app versions, SDK, locale, time zone | No IMEI, Android ID, serial number, or advertising ID. |
| Network state | Active transport, Internet/validated and metered status | Uses `ConnectivityManager` for a snapshot; does not read SSID, IP, MAC, routes, or browsing history. See the [Android network-state guide](https://developer.android.com/develop/connectivity/network-ops/reading-network-state). |
| Storage | Internal total and available bytes rounded down to 64 MiB, plus a low-space flag | This context category does not read paths, file names, or file contents; see the separate selected-file actions below. |

## Remote phone actions and local approval

These requests use MCP → Worker/D1 → phone, separate from manual context sync. The phone must be paired and online; each queued request expires after two minutes. Permission toggles and approval mode are enforced on the phone; MCP/Worker can enqueue work but cannot change local policy.

| Capability | App consent | Phone interaction and boundary |
| --- | --- | --- |
| Remote screen read | Separate toggle plus the Android accessibility service | **Always approve** prompts for each request. Reads up to 100 accessibility nodes from the active window, not a screenshot. Password/editable-node text and descendants are skipped; other screen text may be sensitive. |
| Remote screen control | Separate toggle plus the Android accessibility service | Tap, swipe, Back, Home, and text entry; **Always approve** shows the action, coordinates, or exact text. Password fields are rejected; gestures may interrupt an ongoing touch. |
| SMS read | Separate toggle, default SMS role, and `READ_SMS` | **Always approve** prompts for each read; at most 20 messages, optionally filtered by address. Message bodies may contain verification codes or private data. |
| SMS send | Separate toggle and `SEND_SMS` | **Always approve** shows the full destination and body; denial sends nothing. Carrier charges may apply. “Accepted by Android” does not prove delivery. |
| File read | Separate toggle | Android's system picker asks you to choose one text file per request; at most 12 KiB is returned. No broad storage permission or persisted URI grant is used. |
| File write | Separate toggle | The request supplies at most 4,000 UTF-8 bytes of text and no device path. Android's system Save As picker still asks you to choose the destination; auto-allow skips the in-app content prompt. |
| Camera preview | Separate toggle | Opens Android's system camera; you must capture in its UI. Only a compressed JPEG preview up to 20 KiB is returned; the app does not save the original. |
| JavaScript | Separate toggle | A local Rhino sandbox runs inline scripts up to 4,000 UTF-8 bytes, with a 100,000-instruction limit, 2-second runtime limit, and 4,000-byte output limit. No Java/Android, file, network, or native bridge is exposed. There is no separate hard memory quota; use only trusted requests. |

Approval defaults to **Always approve**. **Auto-allow (including high-risk actions)** skips all in-app per-action confirmations and can read screen/SMS, send SMS, run code, or read/write a file after you choose it in Android's system picker, within enabled scopes. The file picker still requires your selection; the system camera UI still requires you to capture, and Android permissions and separate app toggles are not bypassed. The setting is local and cannot be changed remotely by the Worker/MCP.

When a remote screen toggle and the accessibility service are enabled, that service polls every 1.5 seconds; otherwise SMS and the new file/camera/code actions are polled by the foreground app. Offline or stopped-app requests expire. MCP can consume a result once. D1 clears unread result bodies about 10–15 minutes after completion and removes request rows after 24 hours; pending content remains with its request until expiry cleanup.

Android classifies `READ_SMS` as hard-restricted, so the installer may refuse to grant it; the system may also reject the default SMS role if device or app-component requirements are not met. CanaryMCP is not a full SMS/MMS client and discloses this before the role request. Google Play restricts SMS permissions to critical core functionality and requires declarations; Accessibility API automation is also tightly restricted. This implementation is not thereby confirmed eligible for store distribution. See [Android default SMS app requirements](https://developer.android.com/reference/android/provider/Telephony), [RoleManager](https://developer.android.com/reference/android/app/role/RoleManager), [`READ_SMS`](https://developer.android.com/reference/android/Manifest.permission#READ_SMS), [AccessibilityService](https://developer.android.com/reference/android/accessibilityservice/AccessibilityService), [Google Play SMS policy](https://support.google.com/googleplay/android-developer/answer/10208820), and [Accessibility API policy](https://support.google.com/googleplay/android-developer/answer/10964491).

## Revocation and deletion

Turning off a category requests deletion of its cloud snapshot. Turning off precise location first requests deletion of the previous precise snapshot; the app uploads an approximate replacement only after a later manual sync. If Android permissions are revoked, the app disables the affected category on resume and requests cloud deletion; an offline deletion may not complete immediately. **Delete all snapshots** removes cloud context and the local pending accessibility snapshot. Revoking the device deletes its context, tokens, webhook configuration, delivery history, and rate-limit records, then clears local Keystore credentials.

Only one latest snapshot per category is stored. The API/MCP stops returning a snapshot after seven days; a daily Worker cron physically removes expired rows.

## DeviceID pairing and ChatGPT phone approval

A DeviceID is six uppercase Base32 characters (`A–Z`, `2–7`); it identifies a device and is not a password or access token. Pairing needs only the Worker URL and device label; Android sends only the DeviceID and label. `PAIRING_SECRET` (at least 32 characters) stays on the Worker for OAuth-code hashing/encryption and pairing rate limiting; users do not enter or transmit a fixed pairing key. Android can randomly rotate the DeviceID and sync the change to the Worker. IDs must be unique and, when configured, must be present in the self-hosted Worker’s `WHITELIST`. Without an allowlist, anyone who can reach the Worker can register a device; enable one for public deployments. Rotation immediately invalidates the old ID and cancels every unfinished OAuth session for that device.

On the ChatGPT custom MCP OAuth page, enter the DeviceID shown in Android. The phone inbox then shows the request source, six-digit one-time code, and expiry. Review it and explicitly approve or reject; the code is displayed in the app and does not need to be typed again. It expires after ten minutes and works once. If declined or expired, restart browser authorization. The phone stores its device-write token; D1 stores only its hash, and the browser never receives that device token.

## Source, build, and APKs

Android source and signed APK releases are maintained in the standalone [BOOMDEE/CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android) repository. This Worker repository no longer contains the Android project or provides APK downloads. Build with JDK 17 and Android SDK 35:

```bash
git clone https://github.com/BOOMDEE/CanaryMCP-Android.git
cd CanaryMCP-Android
./gradlew assembleDebug
```

A signed Release build requires local signing environment variables; never commit the keystore or passwords. Download releases from the [Android repository's Releases page](https://github.com/BOOMDEE/CanaryMCP-Android/releases). SMS and accessibility distribution policies still need review for the target platform.
