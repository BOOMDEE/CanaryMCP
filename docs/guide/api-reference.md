# API 参考

所有 Worker JSON API 响应包含 `Cache-Control: no-store, private` 与 `X-Content-Type-Options: nosniff`。MCP endpoint 为 `/mcp`，使用 Streamable HTTP；REST endpoint 供 Android 配对、同步、设备动作轮询和配置 Webhook。

## 认证

Android App 通过粘贴 GitHub PAT 完成验证；新设备配对还须提供 `PAIRING_SECRET`。Worker 从 GitHub `/user` 取得数值账号 ID 并绑定到该设备，不设全局用户白名单；PAT 不写入 D1，也不返回给 App/MCP。建议仅授予 `read:user`，并只向你信任的 Worker 粘贴。配对返回一次性 `deviceToken`，仅用于设备上传/管理。MCP 访问不会随配对自动开放：App 还须用 PAT 为该设备单独签发有效 30 天的 `mcpToken`，并同时提供当前设备写令牌；PAT 账号必须与设备绑定账号相同。D1 只保存 CanaryMCP token 的 SHA-256 哈希，App 使用 Android Keystore 加密保存明文。Remote MCP OAuth 只有在 OAuth GitHub 账号与手机批准设备所属账号相同时，才会为该设备签发 MCP token。

| 请求 | 所需令牌 | 权限 |
| --- | --- | --- |
| `GET /health` | 无 | DB 连通性状态。 |
| `POST /v1/auth/github/pat` | 配对模式需配对 secret；认领模式需旧设备令牌；MCP 模式需当前设备写令牌及设备 ID | 用一次性提交的 PAT 核验并完成配对、认领或 MCP token 签发。 |
| `POST /v1/auth/github/device` | 配对模式 body 中的配对 secret；认领模式需旧设备令牌；MCP 模式需当前设备写令牌及已绑定设备 ID | 创建 GitHub Device Flow 会话（旧版兼容接口；Android 当前使用 PAT）。 |
| `POST /v1/auth/github/poll` | 会话 ID | 按会话轮询并一次性完成配对、认领或 MCP 登录。 |
| `POST /v1/pair` | 无 | 已退役，恒返回 `410 github_login_required`。 |
| `POST /v1/context` | `deviceToken` | 校验并覆盖一类最新快照。 |
| `GET /v1/context` | `mcpToken` | 列出当前设备的快照。 |
| `DELETE /v1/context` 或 `/v1/context/{category}` | `deviceToken` | 删除本设备所有快照或单一类别。 |
| `GET /v1/webhook` | `mcpToken` | 仅返回 configured/enabled/更新时间。 |
| `PUT /v1/webhook`、`DELETE /v1/webhook` | `deviceToken` | 配置/启停、删除目的地。 |
| `DELETE /v1/device` | `deviceToken` | 撤销设备；尚未绑定 GitHub 的旧设备仅可用旧令牌删除自身。 |
| `POST /v1/actions` | `mcpToken` | 校验并排队一个屏幕、短信、文件、相机或代码动作；每台设备同时最多一个待处理请求。 |
| `GET /v1/actions/{requestId}` | `mcpToken` | 查询动作状态；终态请求读取时原子删除，结果仅返回一次。 |
| `GET /v1/device/actions/next` | `deviceToken` | 手机取出最早的未过期请求；可用逗号分隔的 `actions` query 参数缩小动作类型范围，不授予权限。 |
| `POST /v1/device/actions/{requestId}/result` | `deviceToken` | 手机提交 completed/denied/failed 结果；只接受动作专属 schema。 |
| `POST /mcp` | `mcpToken` | MCP 工具读取快照、排队受限手机动作，或向已配置 Webhook 发送文字。 |

标准认证头：

```http
Authorization: Bearer <deviceToken-or-mcpToken>
```

不要把 token 放到 URL、query string、日志或示例配置中。

## VoidNexus OIDC

Remote MCP 授权页始终并列显示 GitHub Device Flow 与 VoidNexus OIDC；二者是独立身份路径，不会静默切换。VoidNexus 只有在 `VOIDNEXUS_OIDC_ISSUER`、`VOIDNEXUS_OIDC_CLIENT_ID` 和管理员精确登记的 `VOIDNEXUS_OIDC_REDIRECT_URI` 全部配置后才可用；未配置时页面明确显示不可用。OIDC 回调失败可重试 VoidNexus，或在身份绑定完成前切换到 GitHub；CanaryMCP 当前没有临时/访客账户。Worker 从精确 issuer 的 `/.well-known/openid-configuration` 发现端点，使用 S256 PKCE，并验证 state、nonce、issuer、JWKS 签名、audience/azp 及时间声明。

OIDC 身份只以独立的 `(oidc_issuer, oidc_subject)` 作为键，绝不按邮箱合并，也不会写入 `github_user_id`。只有在已绑定 GitHub 的设备同时完成手机写令牌/会话批准与 VoidNexus 回调证明后才允许绑定；跨设备或跨主体会拒绝。浏览器入口为 `/oauth/oidc/start?session_id=...`。本部署建议的精确回调为 `https://canarymcp.boomdee.dpdns.org/oauth/oidc/callback`，管理员登记值必须与 Worker 的 `VOIDNEXUS_OIDC_REDIRECT_URI` 完全一致。当前 VoidNexus 域名 DNS、客户端 ID 和逐客户端回调登记尚未核实；集成测试使用 mock provider，不代表线上已联调。

MCP 令牌可排队有限手机动作，但执行始终受 Android 本机独立开关与审批模式约束。默认“始终审批”会逐次确认；本机“自动允许（包括高风险操作）”会跳过 App 内确认，仍不能绕过本机授权开关、系统权限、文件选择器或相机界面。Worker/MCP 无法读取或修改审批模式。

每设备最多一个待处理动作；两分钟后过期。参数和结果以 JSON 临时存储在 D1：未处理参数会在手机下一次轮询、后续请求或五分钟 Cron 清理时删除；MCP 一次性读取终态结果后立即删除该行。未消费的结果正文在完成约 10–15 分钟后清除，终态/过期行在 24 小时后清理。短信正文和屏幕文字会经过此 Worker 队列。

## Android App：GitHub PAT 验证

App 将输入框内容以 HTTPS 提交给当前 Worker；Worker 使用它调用 GitHub `GET /user`，将返回的数值账号 ID 绑定到新设备，或在认领/MCP 模式下与设备当前绑定账号比对。PAT 不会保存到 D1 或授权响应，App 在提交时清空输入框。建议创建仅含 `read:user` 的 classic PAT，并只向你信任的 Worker 地址提交。

```http
POST /v1/auth/github/pat
Authorization: Bearer <existing-deviceToken>  # claim/mcp 模式
Content-Type: application/json
```

```json
{"mode":"pair","githubPat":"<GitHub PAT>","pairingSecret":"<PAIRING_SECRET>","label":"My Android phone"}
```

已绑定设备签发 MCP token 时，提交 `{"mode":"mcp","githubPat":"<GitHub PAT>","deviceId":"<device UUID>"}`，并在认证头中提供该设备当前的写令牌。旧版设备认领时提交 `{"mode":"claim","githubPat":"<GitHub PAT>"}`，认证头使用旧设备令牌；成功后该令牌立即轮换。该接口仅用于 Android 端 PAT 验证；Remote MCP OAuth 保持独立。

## GitHub Device Flow 登录（兼容接口）

```http
POST /v1/auth/github/device
Authorization: Bearer <existing-deviceToken>  # claim/mcp 模式
Content-Type: application/json
```

```json
{"mode":"pair","pairingSecret":"<PAIRING_SECRET>","label":"My Android phone"}
```

已绑定设备单独申请 MCP token：提交 `{"mode":"mcp","deviceId":"<device UUID>"}`，并在认证头中提供该设备当前写令牌。旧版设备可用其现有设备令牌提交 `{"mode":"claim"}`，并在 GitHub 验证后认领；成功时旧写令牌立即失效并返回轮换后的 `deviceToken`。该 Device Flow 仅为旧版兼容接口；Android 当前使用 PAT。

启动响应 `201` 包含 `sessionId`、`userCode`、`verificationUri`、`expiresIn`、`intervalSeconds` 和 `purpose`。用户在 GitHub 输入验证码后，App 按返回间隔提交 `POST /v1/auth/github/poll`，body 为 `{"sessionId":"<UUID>"}`。授权成功后会话只可消费一次：配对返回 `deviceId` 和 `deviceToken`；MCP 登录返回有效 30 天的 `mcpToken` 与 `expiresAt`。MCP token 丢失或过期后可重新登录；新签发 token 会撤销同设备的旧 MCP token。

## 上传快照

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

允许类别：`location`、`battery`、`usage`、`accessibility`、`device`、`network`、`storage`。所有 payload 总字节上限 32 KiB；请求 body 上限 40 KiB；采集时间不允许超前超过五分钟，也不能早于七天。七类 payload 均按字段白名单和类型/数量边界校验；无障碍节点最多 100 个、使用情况 app 最多 15 个，未知属性（包括 SSID、IP、MAC、唯一设备标识）会被拒绝。成功返回 `202`，并设置 7 天后失效时间；同设备同类别会覆盖旧快照。

## 手机动作队列

`POST /v1/actions` 使用 MCP 令牌创建请求。请求只会排队；手机在线后先检查本机独立动作开关和系统权限，再按手机本地审批模式执行（默认“始终审批”；“自动允许（包括高风险操作）”可跳过 App 内逐次确认）。Worker/MCP 不能修改该模式；系统文件选择器和相机界面仍需要用户操作。每设备最多一个待处理请求，2 分钟未处理即过期；重复排队返回 `409 action_pending`。

```json
{"action":"screen.tap","args":{"x":5000,"y":5000}}
```

允许的动作与参数：

| `action` | `args` | 边界 |
| --- | --- | --- |
| `screen.read`、`screen.back`、`screen.home` | `{}` | 屏幕读取最多返回当前活动窗口 100 个无障碍节点。 |
| `screen.tap` | `x`, `y` | 整数坐标按屏幕宽/高归一化，范围 0–10000。 |
| `screen.swipe` | `startX`, `startY`, `endX`, `endY`, `durationMs` | 坐标 0–10000；时长 100–1500 ms。 |
| `screen.type` | `text` | 1–500 字符；仅写入非密码的当前输入焦点。 |
| `sms.read` | `limit`（1–20），可选 `address` | 最多 20 条；结果按 schema 校验。 |
| `sms.send` | `address`, `text` | 号码 5–40 字符；正文 1–1600 字符。始终审批时显示完整号码与正文。 |
| `file.read` | `{}` | 每次由 Android 系统选择器选择单个文本文件；最多返回 12 KiB，不接受设备路径。 |
| `file.write` | `fileName`, `content` | 文件名 1–80 字符且不接受路径分隔符；文本最多 4,000 UTF‑8 字节。Android“另存为”选择器让用户选目标。 |
| `camera.capture` | `{}` | 使用 Android 系统相机；仅回传最多 20 KiB 的 JPEG 预览，不保存原图。 |
| `code.run` | `code` | 最多 4,000 UTF‑8 字节的内联 JavaScript；Rhino 限制 100,000 条指令、2 秒运行和 4,000 字节输出，不暴露 Java/Android、文件、网络或原生桥接。没有独立硬内存配额，仅应运行可信代码。 |

`202` 返回 `{requestId, action, status: "pending", createdAt, expiresAt}`。MCP 用 `GET /v1/actions/{requestId}` 查询，状态可为 `pending`、`completed`、`denied`、`failed` 或 `expired`；读取终态时原子删除请求行，成功结果仅返回一次。手机可用 `GET /v1/device/actions/next?actions=file.read,file.write,camera.capture,code.run` 按动作组轮询；不带参数时返回任一最早请求，未知/重复过滤项返回 `400 invalid_action_filter`。手机以 `POST /v1/device/actions/{requestId}/result` 回传结果，Worker 按动作专属 schema 和 32 KiB JSON 总大小校验。MCP 工具包括 `request_phone_file_read`、`request_phone_file_write`、`request_phone_camera_capture` 和 `run_phone_javascript`。动作参数和结果以 D1 JSON 临时存储：未处理参数在轮询、后续请求或五分钟 Cron 清理时删除；未消费结果正文约 10–15 分钟后清除，队列行 24 小时后清理。

## 快照与设备删除

- `GET /v1/context` 用 MCP 令牌返回有效快照数组。
- `DELETE /v1/context/{category}` 仅接受白名单类别；移除对应记录。
- `DELETE /v1/context` 移除所有快照，但不删除配对令牌或 Webhook。
- `DELETE /v1/device` 删除设备及其关联快照、动作队列、Webhook、投递审计与限流桶；旧 token 立即失效。

## Webhook 配置

PUT 请求仅有三个字段，strict validation 会拒绝未知字段。`url` 必须为符合策略的 HTTPS 主机地址；`signingSecret` 可留空或为至少 32 个字符；`enabled` 必须是 boolean。

```http
PUT /v1/webhook
Authorization: Bearer <deviceToken>
Content-Type: application/json
```

```json
{"url":"https://receiver.example.net/hooks/<secret>","signingSecret":"<optional-32+-char-secret>","enabled":true}
```

返回只包含 `{ok, configured, enabled, updatedAt}`，不回显 URL 和签名密钥。MCP `send_webhook_message` 仅允许 `title` 和 `message`。更多限制见 [Webhook 指南](/guide/webhooks)。

## 错误响应

| HTTP | 错误 | 含义 |
| --- | --- | --- |
| `400` | `invalid_json` / `invalid_context` / `invalid_action` / `invalid_result` / `invalid_request_id` / `invalid_webhook_config` / `body_too_large` | body 无法解析、字段/类型不符合约束或超过长度。 |
| `401` | `unauthorized` / `invalid_credentials` | bearer token 或配对 secret 错误。 |
| `404` | `not_found` | 未知 endpoint 或动作请求已被消费/清理。 |
| `409` | `action_pending` / `already_closed` / `device_already_linked` | 当前设备已有待处理动作、动作结果已提交，或旧设备已被认领。 |
| `410` | `github_login_required` / `github_session_expired` | 旧配对 API 已退役，或 Device Flow 会话已过期/消费。 |
| `429` | `rate_limited` / `poll_too_soon` | 登录启动按 IP 限流，或未到 GitHub 要求的轮询间隔。 |
| `405` | `method_not_allowed` | 方法错误；`Allow` header 列出接受的方法。 |
| `503` | `github_auth_not_configured` / `github_device_flow_disabled` / `webhook_not_configured` / `database_unavailable` | 缺少 GitHub OAuth Client ID、配对密钥或 Webhook 配置，GitHub 未启用 Device Flow，或数据库不可用。 |
| `500` | `internal_error` | 未分类服务端错误；不会回显请求内容和密钥。 |

失败的 Webhook MCP 调用会返回通用文本及状态码，不返回上游正文、URL 或 query token。
