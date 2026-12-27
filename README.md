# CanaryMCP

[中文](#中文) | [English](#english)

## 中文

CanaryMCP 将 Android 手机与 Cloudflare Worker/D1、Remote MCP 连接：设备上下文由用户逐类授权并手动同步；另可独立授权远程屏幕、短信、选定文件、相机预览及受限 JavaScript 动作。手机默认逐项审批；用户也可在手机本机选择“自动允许（包括高风险操作）”，跳过 App 内逐次确认。MCP/Worker 不能更改此模式或绕过独立开关、Android 权限、系统文件选择器和相机界面。MCP 令牌也可让 AI 向设备所有者配置的单一 Webhook 发送短文本（仅在用户明确要求时）。

> **仓库拆分：** Android 源码和 APK Release 已迁至 [CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android)；本仓库仅维护 Worker/D1/Remote MCP，不再包含 Android 源码或提供 Android APK 下载。原 v0.2.0、v0.2.1、v0.3.0 Release 记录已迁移；本仓库的旧 Release 已转为草稿。Worker/MCP 当前运行时与 npm 包版本为 `0.4.5`；Android `v0.4.5`（versionCode `6`）已作为 [GitHub Release](https://github.com/BOOMDEE/CanaryMCP-Android/releases/tag/v0.4.5) 发布。

### 能力与边界

| 类别 | 读取范围 | 默认行为 / 限制 |
| --- | --- | --- |
| 电量 | 电量百分比、充电状态 | 默认关闭；手动同步。 |
| 位置 | 经纬度、精度选项、准确度、provider、采集时间 | 大致位置网格化且排除 GPS provider；精确位置需另开系统权限；无后台位置/轨迹。 |
| 使用情况 | 最近 24 小时最多 15 个活跃应用的包名、前台时长、最近使用时间 | 需要 Android Usage Access 与 App 开关。 |
| 无障碍快照 | 单个窗口树摘要，节点/文字数量有上限 | 默认关闭；用户须在 App 主动武装一次；2 分钟超时；过滤密码节点文字；仍可能读到敏感屏幕内容，且分发政策未确认。 |
| 远程屏幕读取/操作/截图 | 当前活动窗口最多 100 个无障碍节点；点按、滑动、规范化多点手势、截图、返回、Home、输入文字 | 读取、操作和截图分别开关；默认始终审批；自动允许可跳过 App 内确认；需要 Android 无障碍服务。截图 JPEG 最多 1 MiB，私有保存 24 小时。 |
| 短信读取/发送 | 最近最多 20 条短信；可发送单条或分段短信 | 读取与发送分别开关；默认始终审批，自动允许可跳过 App 内确认；读取要求默认短信角色与 `READ_SMS`，发送要求 `SEND_SMS`；系统/安装来源可能拒绝，发送可能收费。 |
| 手机文件/相机/JavaScript | 用户选定的文本文件读取（最多 12 KiB）或写入（最多 4,000 UTF-8 字节）；系统相机压缩预览（最多 20 KiB）；本机受限 JavaScript | 每项单独开关并遵循本机审批模式；文件须通过 Android 系统选择器选定，相机须在系统界面拍摄；JavaScript 无独立硬内存配额。 |
| 设备摘要 | 厂商/型号、Android 与 App 版本、语言、时区 | 不读取 IMEI、Android ID、序列号或广告 ID。 |
| 网络 | 当前传输类型、Internet/validated/metered 状态 | 不读取 SSID、IP、MAC、DNS 或路由。 |
| 存储 | 内部存储总量/可用量、低空间标记 | 按 64 MiB 取整；此上下文类别不读取文件或目录，单独的选定文件动作见上表。 |

所有设备上下文类别默认关闭；没有后台采集或定时上下文同步，上传由“同步已授权数据”按钮触发。启用远程屏幕能力且无障碍服务已开启时，服务每 1.5 秒轮询 Worker；否则短信及新增文件/相机/代码动作由前台 App 轮询。动作按手机本机审批模式执行：默认逐次确认，自动允许跳过 App 内确认；独立开关、Android 系统权限、文件选择器与相机界面仍适用。动作请求两分钟过期，MCP 结果一次性读取，未消费的结果正文在完成约 10–15 分钟后清除、队列记录 24 小时后清理。Worker 对七类上下文载荷分别验证字段白名单、类型与数量，并将每设备每类别最新值保存最多 7 天；用户关闭类别、删除全部快照或撤销设备时，App 会请求云端删除。离线删除无法保证实时完成。

### Remote MCP 工具

| 工具 | 作用 | 权限边界 |
| --- | --- | --- |
| `read_device_context` | 读取一个指定类别的最新快照 | 必须点名类别；一次不批量读取，缺失数据不能推断为关闭或“当前为零”。 |
| `get_device_status` | 返回可用类别与过期时间 | 不返回上下文内容。 |
| `get_webhook_status` | 返回 Webhook 配置/启用状态 | 不返回目标 URL 或签名密钥。 |
| `get_webhook_delivery_history` | 返回最近十次投递时间与 HTTP 结果 | 不保存/返回正文、目标或密钥。 |
| `send_webhook_message` | 向 App 所有者已设置的唯一目标发送 `title` 和 `message` | 只有用户明确要求发送时才调用；AI 不能给 URL、附带设备数据或修改 header。每设备每分钟最多 5 次、每小时最多 20 次。 |
| `request_screen_read` / `request_screen_capture` / `request_screen_action` | 请求读取、截图或执行一个屏幕动作 | 仅在用户明确要求时调用；执行遵循手机本机审批模式（默认始终审批）。gesture 坐标为 0..10000，最多 32 点、首点 tMs=0、末点不超过 2000ms。 |
| `request_sms_read` / `request_sms_send` | 请求读取最多 20 条短信或发送短信 | 仅在用户明确要求时调用；读取/发送分别授权，审批由手机本机模式决定。 |
| `request_phone_file_read` / `request_phone_file_write` / `request_phone_camera_capture` / `run_phone_javascript` | 请求读写已选文件、拍摄预览或运行受限 JavaScript | 仅在用户明确要求时调用；独立开关和本机审批模式适用，文件选择与拍摄仍由 Android 系统界面控制。 |
| `get_phone_action_result` / `get_phone_screenshot` | 获取手机动作状态/元数据，或读取 24 小时内的私有截图 | 截图结果只返回 assetId、`r2://` URI 和尺寸等元数据；图片通过绑定设备校验的 MCP image content 返回，不公开 R2 URL。 |

Webhook 默认关闭。目标必须是 HTTPS/DNS 主机名（443），拒绝常见 IP 字面量、内网名称、用户名密码和重定向；配置以 AES-GCM 加密在 D1 中保存，可选 HMAC-SHA256 签名。当前 Worker 没有私网 VPC 绑定，依赖 Cloudflare 普通出站代理限制；应用自身不做 DNS pinning，因此只应配置可信的公网服务。详情和风险边界见[安全说明](docs/guide/privacy-security.md)与[Webhook 指南](docs/guide/webhooks.md)。

### 本地开发

需要 Node.js 22（22.12+）与 npm。仓库根目录运行：

```bash
npm ci
cp .dev.vars.example .dev.vars
# 为两个 secret 分别生成互不相同的 32-byte 随机值：
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
# 将不同结果填入 PAIRING_SECRET 与 WEBHOOK_ENCRYPTION_KEY；不要提交 .dev.vars
# Android 不输入或发送 PAIRING_SECRET。可选设置 WHITELIST=ABC234,BBBBBB 限制允许的六位 Base32 DeviceID。
npm run db:local
npm run dev
```

Worker 本地地址默认为 `http://localhost:8787`；本地数据库与线上 D1 分离。Android Debug 模拟器的普通 API 可使用 `http://10.0.2.2:8787`。配对时 Android 只发送六位 Base32 DeviceID 和设备标签；`PAIRING_SECRET` 仅配置在 Worker，用于 OAuth 一次性码保护与配对限流，不会发给 App。配对接口不要求用户输入共享密钥；未配置 `WHITELIST` 时允许自助注册，公开部署建议设置 allowlist。ChatGPT 授权页要求 DeviceID，手机 inbox 显示请求来源与六位数字码，由用户明确批准或拒绝。健康检查：`GET /health`。

### 部署到 Cloudflare

1. 设置 GitHub Actions 变量 `CLOUDFLARE_ACCOUNT_ID`，以及密钥 `CLOUDFLARE_API_TOKEN`、`CANARYMCP_PAIRING_SECRET` 与 `WEBHOOK_ENCRYPTION_KEY`。VoidNexus OIDC 为可选配置，全部参数必须齐全或全部留空。旧 `CANARYMCP_GITHUB_OAUTH_CLIENT_ID` 变量也仅作兼容保留；新 DeviceID 配对和手机 OAuth 批准不依赖 GitHub Client ID、GitHub PAT 或 VoidID 登录。
2. `CANARYMCP_PAIRING_SECRET` 仅保存在 Worker，至少 32 字符，用于一次性码保护和限流；它不是 Android 用户输入的密钥。Webhook 加密密钥必须是 32 随机字节的 43 字符 base64url 值。自托管可设置 Worker Secret `WHITELIST`，例如 `ABC234,BBBBBB`。
3. 手动运行 **Actions → Deploy Worker → Run workflow**。Workflow 保留 OIDC 配置校验、临时 0600 密钥文件与清理步骤；生产部署仍需显式手动触发。Wrangler `keep_vars: false` 的主线语义保持不变，已配置变量由 workflow 明确写入部署配置。
4. 配对前确认 `wrangler.jsonc` 中 D1 ID 指向目标账号，且 Worker/D1 token 权限满足最小权限要求。`WHITELIST` 支持逗号、空格或分号分隔的六位 Base32 DeviceID；未设置时允许自助注册，公开 Worker 建议配置。

不要把真实值放在 Git、截图、Issue、URL 或文档中。更换 `WEBHOOK_ENCRYPTION_KEY` 会使既有加密配置无法解密；先在 App 删除 Webhook 再轮换。

### Android App

Android 源码和签名 APK Release 已独立维护于 [CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android)。此仓库不再包含 Android 源码或提供 APK 下载；历史 APK 也只在新仓库的 [Releases 页面](https://github.com/BOOMDEE/CanaryMCP-Android/releases) 提供。

新设备配对只需 Worker 根地址与设备标签；App 显示六位 Base32 DeviceID，可随时随机更换。ChatGPT 授权页输入 DeviceID 后，手机显示请求来源和六位数字一次性码，用户明确批准或拒绝；此流程不需要身份提供商登录或 GitHub 账号绑定。升级兼容、签名与构建说明见独立仓库 README。

### 文档站

VitePress 中英文文档位于 `docs/`，包含快速开始、Android 授权说明、MCP 客户端、Webhook、API 参考、安全模型和运维/Release 流程；提供内置本地搜索。

```bash
npm run docs:dev
npm run docs:build
npm run docs:preview
```

### 验证

```bash
npm audit --audit-level=moderate
npm run typecheck
npm test
npm run docs:build
CI=1 npm run db:local
npx wrangler deploy --dry-run
```

Worker 单元测试、静态文档构建和 Wrangler dry-run 不等同于生产 Cloudflare 集成测试。Android 构建需 JDK 17 与 Android SDK；真机权限撤权、MCP 互操作、Webhook 收件端 HMAC 验证和正式隐私/跨境说明仍待维护者确认。

### 项目文档

- [VitePress 中文首页](docs/index.md)、[快速开始](docs/guide/quickstart.md)、[Android App](docs/guide/android-app.md)
- [MCP 客户端](docs/guide/mcp-client.md)、[Webhook 消息](docs/guide/webhooks.md)、[API 参考](docs/guide/api-reference.md)
- [隐私与安全](docs/guide/privacy-security.md)、[部署/开发/发布](docs/guide/operations.md)
- [数据隐私](DATA-PRIVACY.md)、[安全政策](SECURITY.md)、[贡献指南](CONTRIBUTING.md)、[发布检查清单](PRE-RELEASE-CHECKLIST.md)、[变更记录](CHANGELOG.md)
- Apache-2.0，见 [LICENSE](LICENSE)。

---

## English

CanaryMCP connects Android to a Cloudflare Worker/D1 backend and Remote MCP. Device context is opted into by category and synced manually. The owner can separately authorize remote screen, SMS, selected-file, camera-preview, and bounded JavaScript actions. The phone defaults to per-action approval; the owner can also select **Auto-allow (including high-risk actions)** locally to skip in-app confirmations. The Worker/MCP cannot change that mode or bypass separate app toggles, Android permissions, system file pickers, or the camera UI. The MCP token can also send short text to one app-configured webhook only when the user explicitly asks.

> **Repository split:** Android source and APK releases have moved to [CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android). This repository now contains only the Worker/D1/Remote MCP; it no longer contains Android source or provides APK downloads. The v0.2.0, v0.2.1, and v0.3.0 release records were migrated, and the old releases here are drafts. The current Worker/MCP runtime and npm package version is `0.4.5`; Android `v0.4.5` (versionCode `6`) is published as a [GitHub Release](https://github.com/BOOMDEE/CanaryMCP-Android/releases/tag/v0.4.5).

### Capabilities and boundaries

| Category | Data read | Default / limits |
| --- | --- | --- |
| Battery | Percentage and charging state | Off by default; manual sync. |
| Location | Coordinates, precision choice, accuracy, provider, capture time | Approximate mode rounds coordinates and excludes GPS; precise mode needs a separate system permission; no background tracking or route history. |
| App usage | Up to 15 active packages from the last 24 hours, foreground duration, last-used time | Requires Android Usage Access and an app opt-in. |
| Accessibility snapshot | A bounded one-window node-tree summary | Off by default; one-shot arming by the owner; 2-minute expiry; password node text is skipped. Other visible text may still be sensitive; distribution-policy review is pending. |
| Remote screen read/control | Up to 100 active-window accessibility nodes; tap, swipe, Back, Home, and text entry | Separate read/control toggles; defaults to Always approve; local auto-allow skips in-app confirmation; requires Android accessibility service. |
| SMS read/send | Up to 20 recent messages; sends one or multipart SMS | Separate toggles; defaults to Always approve, while local auto-allow skips in-app confirmation. Reading requires the default SMS role and `READ_SMS`; sending requires `SEND_SMS`. Android/installer may refuse access; carrier charges may apply. |
| Phone file/camera/JavaScript actions | Read a selected text file (up to 12 KiB) or write up to 4,000 UTF-8 bytes; system-camera compressed preview (up to 20 KiB); bounded local JavaScript | Separate toggles and the local approval mode apply; file selection and camera capture remain in Android system UI. Rhino has no separate hard memory quota. |
| Device summary | Manufacturer/model, Android/App version, locale, time zone | No IMEI, Android ID, serial number, or advertising ID. |
| Network | Active transport, Internet/validated/metered state | No SSID, IP, MAC, DNS, or routes. |
| Storage | Internal total/available bytes and low-space flag | Rounded to 64 MiB; this context category does not read files or directories; see the separate selected-file actions above. |

Every context category is off by default. There is no background context collection or scheduled context upload; the owner taps **Sync authorized data**. When remote screen access and Android accessibility are enabled, the service polls the Worker every 1.5 seconds; otherwise SMS and the new file/camera/code actions are polled by the foreground app. Actions follow the phone's local approval mode: per-action confirmation by default, or no in-app prompt in auto-allow mode; separate toggles, Android permissions, file pickers, and camera UI still apply. Requests expire after two minutes; MCP consumes results once, unread result bodies are cleared about 10–15 minutes after completion, and queue rows after 24 hours. The Worker validates an allowlist, types, and item counts for all seven context categories. D1 keeps only the latest snapshot per device/category for up to seven days. Disabling a category, deleting all context, or revoking a device requests cloud deletion; offline deletion cannot be guaranteed immediately.

### Remote MCP tools

| Tool | Purpose | Scope |
| --- | --- | --- |
| `read_device_context` | Read the latest snapshot for one selected category | A category is required; no bulk read. Missing data does not imply opt-out or a zero value. |
| `get_device_status` | List available categories and expiry times | No snapshot values. |
| `get_webhook_status` | Read configured/enabled state | No destination URL or signing key. |
| `get_webhook_delivery_history` | Read the latest ten times and HTTP outcomes | No body, destination, or key is retained/returned. |
| `send_webhook_message` | Send `title` and `message` to the single app-configured destination | Call only after the user explicitly asks; no AI-supplied URL, device context, or custom headers. Per-device limits: 5/minute and 20/hour. |
| `request_screen_read` / `request_screen_action` | Request a screen read or one screen action | Call only on explicit user request; follows the phone's local approval mode (Always approve by default). |
| `request_sms_read` / `request_sms_send` | Request up to 20 messages or send an SMS | Call only on explicit user request; read/send are separately authorized, with approval controlled by the phone's local mode. |
| `request_phone_file_read` / `request_phone_file_write` / `request_phone_camera_capture` / `run_phone_javascript` | Request selected-file read/write, a camera preview, or bounded JavaScript execution | Call only on explicit user request; separate toggles and local approval apply, while file selection/capture remain in Android system UI. |
| `get_phone_action_result` | Retrieve phone action status/result | MCP consumes a terminal result once; requests and results are retained briefly. |

Webhook is off by default. Its destination must be an HTTPS DNS hostname on port 443; common IP literals, internal names, userinfo, and redirects are rejected. The destination is AES-GCM encrypted in D1 and may use an HMAC-SHA256 signature. The current Worker has no private VPC binding and relies on Cloudflare's normal outbound proxy boundary; the app does not pin DNS resolutions, so use only a trusted public service. See [Privacy & security](docs/en/guide/privacy-security.md) and the [Webhook guide](docs/en/guide/webhooks.md).

### Local development

Requires Node.js 22 (22.12+) and npm:

```bash
npm ci
cp .dev.vars.example .dev.vars
# Generate two independent secrets (32 random bytes each):
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
# Put different generated values in PAIRING_SECRET and WEBHOOK_ENCRYPTION_KEY; never commit .dev.vars
# Android never receives PAIRING_SECRET. Optional local allowlist: WHITELIST=ABC234,BBBBBB.
npm run db:local
npm run dev
```

The local Worker listens at `http://localhost:8787`; local D1 is separate from production. Android Debug emulators may use `http://10.0.2.2:8787` for ordinary APIs. Android pairing sends only a six-character Base32 DeviceID and device label. PAIRING_SECRET stays on the Worker for OAuth-code protection and pairing rate-limit hashing; Android does not receive it. Without WHITELIST, anyone who can reach the pairing endpoint can register a device, so configure an allowlist for a public deployment. The phone inbox shows the OAuth request source and six-digit code for explicit approval or rejection. Health check: `GET /health`.

### Cloudflare deployment

1. Add the GitHub Actions variable `CLOUDFLARE_ACCOUNT_ID` and secrets `CLOUDFLARE_API_TOKEN`, `CANARYMCP_PAIRING_SECRET`, and `WEBHOOK_ENCRYPTION_KEY`. VoidNexus OIDC is optional but must be configured completely or left empty. The old `CANARYMCP_GITHUB_OAUTH_CLIENT_ID` remains an optional compatibility value; new DeviceID pairing and phone approval do not require a GitHub Client ID, GitHub PAT, or VoidID sign-in.
2. `CANARYMCP_PAIRING_SECRET` stays on the Worker (at least 32 characters) for one-time-code protection and rate limiting; Android never receives it. The webhook key must be 32 random bytes encoded as a 43-character base64url value. For self-hosting, set Worker Secret `WHITELIST`, for example `ABC234,BBBBBB`.
3. Manually run **Actions → Deploy Worker → Run workflow**. OIDC input validation, the temporary mode-0600 secret file, and cleanup remain in place; production deployment is still manually triggered. The upstream `keep_vars: false` behavior is preserved, and configured variables are explicitly materialized by the workflow.
4. Confirm the D1 ID in `wrangler.jsonc` points to the intended account and scope API permissions narrowly. `WHITELIST` accepts comma-, space-, or semicolon-separated six-character Base32 DeviceIDs; without it, anyone who can reach pairing can register a device, so configure an allowlist for a public deployment.

Never commit real values or paste them into screenshots, issues, URLs, or docs. Rotating `WEBHOOK_ENCRYPTION_KEY` makes existing ciphertext unreadable; delete webhook settings in Android before rotation.

### Android app

Android source and signed APK releases are maintained separately at [CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android). This repository no longer contains Android source or provides APK downloads; historical APKs are available only from the new repository's [Releases page](https://github.com/BOOMDEE/CanaryMCP-Android/releases).


### Documentation site

`docs/` contains bilingual VitePress guides for quick start, Android consent, MCP clients, webhooks, API, privacy/security, operations, and release. It includes local search.

```bash
npm run docs:dev
npm run docs:build
npm run docs:preview
```

### Checks

```bash
npm audit --audit-level=moderate
npm run typecheck
npm test
npm run docs:build
CI=1 npm run db:local
npx wrangler deploy --dry-run
```

Unit tests, static docs generation, and a Wrangler dry run do not prove production Cloudflare integration. Android builds require JDK 17 and the Android SDK. Real-device revocation, MCP interoperability, receiver-side HMAC verification, and final privacy/data-transfer notices remain for maintainer review.

### Project documents

- [VitePress home](docs/en/index.md), [quick start](docs/en/guide/quickstart.md), [Android app](docs/en/guide/android-app.md)
- [MCP client](docs/en/guide/mcp-client.md), [webhooks](docs/en/guide/webhooks.md), [API reference](docs/en/guide/api-reference.md)
- [Privacy & security](docs/en/guide/privacy-security.md), [operations and release](docs/en/guide/operations.md)
- [Data privacy](DATA-PRIVACY.md), [security policy](SECURITY.md), [contributing](CONTRIBUTING.md), [pre-release checklist](PRE-RELEASE-CHECKLIST.md), [changelog](CHANGELOG.md)
- Apache-2.0; see [LICENSE](LICENSE).
