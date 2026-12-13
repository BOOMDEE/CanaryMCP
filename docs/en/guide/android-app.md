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
| Storage | Internal total and available bytes rounded down to 64 MiB, plus a low-space flag | No paths, file names, or file contents. |

## Remote screen and SMS actions

These requests use MCP → Worker/D1 → phone, separate from manual context sync. The phone must be paired and online; each queued request expires after two minutes. MCP can enqueue a request but cannot bypass phone-side confirmation.

| Capability | App consent | Phone prompt and boundary |
| --- | --- | --- |
| Remote screen read | Separate toggle plus the Android accessibility service | Every request prompts on the phone. It reads up to 100 accessibility nodes from the active window, not a screenshot. Text from password/editable nodes and their descendants is skipped; other screen text can still be sensitive. The result returns through the paired Worker to MCP. |
| Remote screen control | Separate from screen read, plus the Android accessibility service | Tap, swipe, Back, Home, and text entry each require a separate confirmation showing the action, coordinates, or exact text. Password fields are rejected; gestures may interrupt an ongoing touch. |
| SMS read | Separate toggle, default SMS role, and `READ_SMS` | Every read requires confirmation; at most 20 messages are returned, optionally filtered by address. Message bodies may contain verification codes or private data and are returned through the Worker to MCP. |
| SMS send | Separate toggle and `SEND_SMS` | Before every send, the phone displays the full destination and body and waits for confirmation; denial sends nothing. Carrier charges may apply and long messages may split into multiple billable segments. “Accepted by Android” does not prove delivery. |

When a remote screen toggle and the Android accessibility service are both enabled, the service polls the Worker every 1.5 seconds and only reads/acts after an individual phone prompt. If only SMS is enabled, CanaryMCP must remain in the foreground to poll and display prompts; offline or stopped-app requests expire. MCP can consume a result once. D1 clears result bodies/screen text after about 10 minutes and removes request rows after 24 hours; a pending SMS body remains with its request until expiry cleanup.

Android classifies `READ_SMS` as hard-restricted, so the installer may refuse to grant it; the system may also reject the default SMS role if device or app-component requirements are not met. CanaryMCP is not a full SMS/MMS client and discloses this before the role request. Google Play restricts SMS permissions to critical core functionality and requires declarations; Accessibility API automation is also tightly restricted. This implementation is not thereby confirmed eligible for store distribution. See [Android default SMS app requirements](https://developer.android.com/reference/android/provider/Telephony), [RoleManager](https://developer.android.com/reference/android/app/role/RoleManager), [`READ_SMS`](https://developer.android.com/reference/android/Manifest.permission#READ_SMS), [AccessibilityService](https://developer.android.com/reference/android/accessibilityservice/AccessibilityService), [Google Play SMS policy](https://support.google.com/googleplay/android-developer/answer/10208820), and [Accessibility API policy](https://support.google.com/googleplay/android-developer/answer/10964491).

## Revocation and deletion

Turning off a category requests deletion of its cloud snapshot. Turning off precise location first requests deletion of the previous precise snapshot; the app uploads an approximate replacement only after a later manual sync. If Android permissions are revoked, the app disables the affected category on resume and requests cloud deletion; an offline deletion may not complete immediately. **Delete all snapshots** removes cloud context and the local pending accessibility snapshot. Revoking the device deletes its context, tokens, webhook configuration, delivery history, and rate-limit records, then clears local Keystore credentials.

Only one latest snapshot per category is stored. The API/MCP stops returning a snapshot after seven days; a daily Worker cron physically removes expired rows.

## GitHub verification and credentials

For new-device pairing, paste a GitHub PAT into the masked field and enter the Worker pairing secret; the Worker binds GitHub’s returned numeric user ID to that device, with no global account allowlist. Prefer a classic PAT with only `read:user`. The app sends the PAT to the Worker over HTTPS for verification; the Worker does not write it to D1 or return it to the app, and the app clears the field when submitting. Paste it only to a Worker you trust. Pairing does not enable MCP: on the paired-device card, submit a PAT for the same GitHub account and the current device write token to issue a 30-day MCP token; each issuance invalidates the previous MCP token for that device. The device token is used for Android uploads/deletion and local action polling; the MCP token is for MCP reads and queued actions, still subject to app consent and phone confirmation. Android Keystore encrypts both tokens and local webhook settings; D1 stores token hashes. Cloud access for legacy unlinked devices is disabled after upgrade; claim the device with its old device token and a PAT to rotate that token, or revoke it and pair again. This flow requires HTTPS even in Debug builds; it will not send a PAT to a local HTTP Worker. Remote MCP OAuth remains separate and must use the GitHub account bound to the phone-approved device.

## Build

Open `Android/` in Android Studio with JDK 17 and SDK 35; minimum API is 26. Sync reports per-category success, failure, and unavailable data; one category failure does not stop the others:

```bash
cd Android
./gradlew assembleDebug
./gradlew assembleRelease
```

Debug builds allow the emulator loopback URL `http://10.0.2.2:8787`; Release requires HTTPS. Release APK/AAB packaging fails unless signing environment variables are configured; the repository has no production signing key. The accessibility feature must be reviewed against the target distribution policies before release.
