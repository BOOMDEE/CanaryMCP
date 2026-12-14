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

## GitHub verification and credentials

For new-device pairing, paste a GitHub PAT into the masked field and enter the Worker pairing secret; the Worker binds GitHub’s returned numeric user ID to that device, with no global account allowlist. Prefer a classic PAT with only `read:user`. The app sends the PAT to the Worker over HTTPS for verification; the Worker does not write it to D1 or return it to the app, and the app clears the field when submitting. Paste it only to a Worker you trust. Pairing does not enable MCP: on the paired-device card, submit a PAT for the same GitHub account and the current device write token to issue a 30-day MCP token; each issuance invalidates the previous MCP token for that device. The device token is used for Android uploads/deletion and local action polling; the MCP token is for MCP reads and queued actions, still subject to local app toggles, Android permissions, and the phone's approval mode. **Always approve** prompts for each action by default; **Auto-allow (including high-risk actions)** can skip in-app confirmation, but cannot be switched remotely by the Worker/MCP or bypass system file pickers and camera UI. Android Keystore encrypts both tokens and local webhook settings; D1 stores token hashes. Cloud access for legacy unlinked devices is disabled after upgrade; claim the device with its old device token and a PAT to rotate that token, or revoke it and pair again. This flow requires HTTPS even in Debug builds; it will not send a PAT to a local HTTP Worker. Remote MCP OAuth remains separate and must use the GitHub account bound to the phone-approved device.

## Source, build, and APKs

Android source and signed APK releases are maintained in the standalone [BOOMDEE/CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android) repository. This Worker repository no longer contains the Android project or provides APK downloads. Build with JDK 17 and Android SDK 35:

```bash
git clone https://github.com/BOOMDEE/CanaryMCP-Android.git
cd CanaryMCP-Android
./gradlew assembleDebug
```

A signed Release build requires local signing environment variables; never commit the keystore or passwords. Download releases from the [Android repository's Releases page](https://github.com/BOOMDEE/CanaryMCP-Android/releases). SMS and accessibility distribution policies still need review for the target platform.
