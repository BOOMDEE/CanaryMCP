# CanaryMCP

[中文](#中文) | [English](#english)

## 中文

CanaryMCP 将 Android 手机与 Cloudflare Worker/D1、Remote MCP 连接：设备上下文由用户逐类授权并手动同步；另可独立授权远程屏幕、短信、选定文件、相机预览及受限 JavaScript 动作。手机默认逐项审批；用户也可在手机本机选择“自动允许（包括高风险操作）”，跳过 App 内逐次确认。MCP/Worker 不能更改此模式或绕过独立开关、Android 权限、系统文件选择器和相机界面。MCP 令牌也可让 AI 向设备所有者配置的单一 Webhook 发送短文本（仅在用户明确要求时）。

> **状态：`0.2.1` 为待审阅候选；`v0.2.0` 已于 2026-11-14 公开发布。** 拟议 tag 为 `v0.2.1`。首个签名 Android APK 候选已构建并通过本地验签，但生产 Cloudflare、Android 真机权限、外部 MCP 客户端和收件端签名尚未端到端验证；公开 Release 仍须审阅确切 tag、notes 与附件，并完成 `PRE-RELEASE-CHECKLIST.md` 中的阻塞项。

### 能力与边界

| 类别 | 读取范围 | 默认行为 / 限制 |
| --- | --- | --- |
| 电量 | 电量百分比、充电状态 | 默认关闭；手动同步。 |
| 位置 | 经纬度、精度选项、准确度、provider、采集时间 | 大致位置网格化且排除 GPS provider；精确位置需另开系统权限；无后台位置/轨迹。 |
| 使用情况 | 最近 24 小时最多 15 个活跃应用的包名、前台时长、最近使用时间 | 需要 Android Usage Access 与 App 开关。 |
| 无障碍快照 | 单个窗口树摘要，节点/文字数量有上限 | 默认关闭；用户须在 App 主动武装一次；2 分钟超时；过滤密码节点文字；仍可能读到敏感屏幕内容，且分发政策未确认。 |
| 远程屏幕读取/操作 | 当前活动窗口最多 100 个无障碍节点；点按、滑动、返回、Home、输入文字 | 读取与操作分别开关；默认始终审批；自动允许可跳过 App 内确认；需要 Android 无障碍服务。 |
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
| `request_screen_read` / `request_screen_action` | 请求读取屏幕或执行一个屏幕动作 | 仅在用户明确要求时调用；执行遵循手机本机审批模式（默认始终审批）。 |
| `request_sms_read` / `request_sms_send` | 请求读取最多 20 条短信或发送短信 | 仅在用户明确要求时调用；读取/发送分别授权，审批由手机本机模式决定。 |
| `request_phone_file_read` / `request_phone_file_write` / `request_phone_camera_capture` / `run_phone_javascript` | 请求读写已选文件、拍摄预览或运行受限 JavaScript | 仅在用户明确要求时调用；独立开关和本机审批模式适用，文件选择与拍摄仍由 Android 系统界面控制。 |
| `get_phone_action_result` | 获取手机动作执行状态和结果 | MCP 一次性读取终态结果；请求与结果有短期保留。 |

Webhook 默认关闭。目标必须是 HTTPS/DNS 主机名（443），拒绝常见 IP 字面量、内网名称、用户名密码和重定向；配置以 AES-GCM 加密在 D1 中保存，可选 HMAC-SHA256 签名。当前 Worker 没有私网 VPC 绑定，依赖 Cloudflare 普通出站代理限制；应用自身不做 DNS pinning，因此只应配置可信的公网服务。详情和风险边界见[安全说明](docs/guide/privacy-security.md)与[Webhook 指南](docs/guide/webhooks.md)。

### 本地开发

需要 Node.js 22（22.12+）与 npm。仓库根目录运行：

```bash
npm ci
cp .dev.vars.example .dev.vars
# 为两个 secret 分别生成互不相同的 32-byte 随机值：
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
# 将不同结果填入 PAIRING_SECRET 与 WEBHOOK_ENCRYPTION_KEY；不要提交 .dev.vars
# 本地 Remote MCP OAuth 还需配置启用 Device Flow 的 GitHub OAuth App Client ID；Android PAT 验证不依赖此 Client ID。
npm run db:local
npm run dev
```

Worker 本地地址默认为 `http://localhost:8787`；本地数据库与线上 D1 分离。Android Debug 模拟器的普通 API 可使用 `http://10.0.2.2:8787`；GitHub PAT 验证即使在 Debug 版本也要求 HTTPS。配对密钥与 PAT 会发送到 App 中填写的 Worker；仅向你控制或充分信任的端点配对。健康检查：`GET /health`。

### 部署到 Cloudflare

1. 为 Remote MCP OAuth 创建并启用 GitHub OAuth App。GitHub Actions 设置变量 `CLOUDFLARE_ACCOUNT_ID`、`CANARYMCP_GITHUB_OAUTH_CLIENT_ID`，并设置密钥 `CLOUDFLARE_API_TOKEN`、`CANARYMCP_PAIRING_SECRET` 与 `WEBHOOK_ENCRYPTION_KEY`。无需配置单一 GitHub 用户白名单；每台设备通过 PAT 验证后绑定到对应的 GitHub 数值用户 ID。
2. 两个应用密钥必须互相独立；生产配对密钥至少 32 字符，推荐 32-byte 随机 base64url。Webhook 加密密钥必须是 32 随机字节的 43 字符 base64url 值。
3. 手动运行 **Actions → Deploy Worker → Run workflow**。Workflow 校验输入、测试/构建、按需创建 D1、应用 migrations、通过 Wrangler 上传 Worker secrets 并部署；push 不会自动部署生产。
4. 配对前确认 `wrangler.jsonc` 中 D1 ID 指向目标账号，且 Worker/D1 token 权限满足最小权限要求。部署 workflow 只注入 Remote MCP OAuth 所需的 OAuth Client ID；各设备的 GitHub 用户 ID 由 PAT 验证结果独立绑定。

不要把真实值放在 Git、截图、Issue、URL 或文档中。更换 `WEBHOOK_ENCRYPTION_KEY` 会使既有加密配置无法解密；先在 App 删除 Webhook 再轮换。

### Android App

使用 Android Studio 打开 `Android/`：compile/target SDK 35、min SDK 26、JDK 17。调试构建：

```bash
cd Android
./gradlew assembleDebug
```

新设备配对时需提供配对密钥并粘贴 GitHub PAT；Worker 验证 PAT 后把设备绑定到该账号的数值 ID，不设全局用户白名单。设备写令牌与 MCP 令牌分别由 Android Keystore 加密保存。签发设备 MCP token 时需再次粘贴同一 GitHub 账号的 PAT；Remote MCP OAuth 使用独立浏览器授权，但同样要求 GitHub 账号与手机批准设备所属账号一致。MCP token 有效 30 天，每次重新签发会轮换并撤销该设备旧 MCP token。撤销设备会清空本地类别与远程动作授权开关；系统权限/默认短信角色仍需在 Android 设置中管理。复制 MCP 令牌是显式操作，剪贴板会在 1 分钟后尝试清除；Webhook URL 默认遮蔽并可短暂显示。App 恢复前台时会向 Worker 回查 Webhook 状态。关闭类别会在共享互斥锁下请求删除，避免旧删除请求覆盖新同步。

`v0.2.1` 候选 APK 已完成签名 Release 构建和本地证书校验，但本轮远程屏幕/短信改动仅做 Debug 编译，尚未真机验证；短信角色及 `READ_SMS` 可能因 App 不是完整短信/MMS 客户端而被系统拒绝。不要把 Debug APK 当作发行附件。无障碍与短信能力涉及高敏感信息，公开发布前须确认产品用途及应用商店规则。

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

> **Status: `0.2.1` is a candidate under review; `v0.2.0` was publicly released on 2026-11-14.** Proposed tag: `v0.2.1`. The first signed Android APK candidate has been built and locally verified, but production Cloudflare, real-device permission flows, external MCP interoperability, and receiver-side signature checks have not been end-to-end tested. Review the exact tag, notes, and attachments and resolve the blockers in `PRE-RELEASE-CHECKLIST.md` before public release.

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
# For local Remote MCP OAuth, also set a Device Flow-enabled GitHub OAuth App client ID; Android PAT verification does not use it.
npm run db:local
npm run dev
```

The local Worker listens at `http://localhost:8787`; local D1 is separate from production. Android Debug emulators may use `http://10.0.2.2:8787` for ordinary APIs, but GitHub PAT verification requires HTTPS even in Debug builds. The pairing secret and PAT are sent to the Worker URL entered in the app, so pair only with an endpoint you control or fully trust. Health check: `GET /health`.

### Cloudflare deployment

1. Create and enable a GitHub OAuth App for Remote MCP OAuth. Add GitHub Actions variables `CLOUDFLARE_ACCOUNT_ID` and `CANARYMCP_GITHUB_OAUTH_CLIENT_ID`, plus secrets `CLOUDFLARE_API_TOKEN`, `CANARYMCP_PAIRING_SECRET`, and `WEBHOOK_ENCRYPTION_KEY`. No single-user GitHub allowlist is required; each device is bound to the numeric GitHub user ID verified from its PAT.
2. Use independent values. The pairing secret must be at least 32 characters (32 random bytes in base64url is recommended). The webhook key must be 32 random bytes encoded as a 43-character base64url value.
3. Manually run **Actions → Deploy Worker → Run workflow**. It validates inputs, checks/builds, creates D1 if needed, applies migrations, uploads Worker secrets with Wrangler, and deploys. Pushes do not deploy production automatically.
4. Confirm the D1 ID in `wrangler.jsonc` points to the intended account and scope API permissions narrowly. The workflow injects only the OAuth client ID required by Remote MCP OAuth; each device binds to its own GitHub ID after PAT verification.

Never commit real values or paste them into screenshots, issues, URLs, or docs. Rotating `WEBHOOK_ENCRYPTION_KEY` makes existing ciphertext unreadable; delete webhook settings in Android before rotation.

### Android app

Open `Android/` in Android Studio. It uses compile/target SDK 35, min SDK 26, and JDK 17:

```bash
cd Android
./gradlew assembleDebug
```

New device pairing requires the pairing secret and a pasted GitHub PAT; the Worker verifies it and binds the device to that account's numeric ID, with no global user allowlist. Android Keystore encrypts separate device-write and MCP tokens plus local webhook settings. Minting the device's MCP token requires pasting a PAT for the same GitHub account. Remote MCP OAuth uses a separate browser authorization flow and also requires the GitHub account to match the phone-approved device. The MCP token expires after 30 days, and each new issuance rotates the device's prior MCP token. It can read paired context and enqueue bounded phone actions, but cannot change the phone's local approval mode or bypass independent action toggles, Android permissions, the system file picker, or camera UI. **Always approve** prompts for each action by default; **Auto-allow (including high-risk actions)** skips in-app prompts within enabled scopes. Revoking pairing clears local category and remote-action toggles; system permissions/default SMS role remain managed in Android settings. Copying the MCP token is explicit; the clipboard is cleared after one minute when possible. The webhook URL is masked by default. On resume, the app checks webhook state from the Worker. Category deletion is serialized with sync and re-checks the latest owner preference before sending.

The `v0.2.1` candidate APK has been built and its certificate verified locally. The remote phone-action additions and approval modes in this branch have passed a Debug build but have not been tested on a real device. Android may reject the SMS role or `READ_SMS` because the app is not a full SMS/MMS client. Never use a Debug APK as a production release. Accessibility/SMS use is highly sensitive and needs product-purpose and app-store policy review.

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
