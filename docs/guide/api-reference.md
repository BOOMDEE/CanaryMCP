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
| `GET /v1/auth/providers` | 无 | Worker 服务端检查配置、健康状态和 OIDC discovery；不可用时返回空 provider 列表。 |
| `POST /v1/auth/github/reauth` | 已配对设备写令牌 + 当前 owner 的 GitHub PAT | 重新核验 GitHub 数值账号，签发 5 分钟、仅可用一次的 reauth token。 |
| `POST /v1/auth/voidnexus/link/start` | 已配对设备写令牌 + reauth token | 创建 5 分钟 VoidID OIDC 链接会话。 |
| `POST /v1/auth/voidnexus/pair/start` | 配对密钥 | 为新设备创建 5 分钟 VoidID 登录会话。 |
| `GET /v1/auth/voidnexus/callback` | 浏览器 OIDC authorization code/state | Worker 交换 code 并验证 PKCE、state、nonce、签名与 issuer。 |
| `GET /v1/auth/voidnexus/status?sessionId=<UUID>` | 随机会话 ID | App 轮询临时登录状态；该状态不等同于绑定确认。 |
| `POST /v1/auth/voidnexus/link/confirm` | 已配对设备写令牌 | 用户明确确认或取消 VoidID 与当前 GitHub owner 的绑定。 |
| `POST /v1/auth/voidnexus/pair/confirm` | 配对密钥 | 用户明确确认或取消新设备配对；成功只签发一个设备令牌。 |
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

## VoidID / VoidNexus 登录（可选）

`GET /v1/auth/providers` 只在必需 secret 与 callback URI 有效，且 Worker 服务端探测 `https://account.boomdee.dpdns.org/api/health` 和 OIDC discovery 成功时返回 `voidnexus`。它直接由 Worker 发出 HTTPS 请求，不依赖浏览器对 VoidNexus 的 CORS 许可；上游失败、重定向或 issuer/endpoints/PKCE/JWKS 能力不匹配时返回 `{ "providers": [] }`，App 应隐藏入口。client secret 永不返回给 Android。

ID token 验签只接受 discovery 声明且实现固定白名单内的 `RS256` 或 `EdDSA`：前者限 RSA 至少 2048 位并使用 PKCS#1 v1.5/SHA-256，后者限 `OKP/Ed25519`。签名算法必须匹配唯一 `kid` 对应的 JWKS 公钥类型；若 key 声明 `alg`、`use` 或 `key_ops`，这些字段也必须与验签用途相符。`none`、未知算法、重复或不匹配的 key 均拒绝。每次 callback 重新获取当前 JWKS，因此按上游公布的新 `kid` 完成密钥轮换；不使用旧 key 作为失败回退。

链接现有设备时，App 先把当前 GitHub owner 的 PAT 发给 `POST /v1/auth/github/reauth`；Worker 重新核验数值账号 ID，并仅在 D1 保存 reauth token 的哈希。`POST /v1/auth/voidnexus/link/start` 用该 token 创建带随机 state、nonce 和 PKCE S256 的 OIDC 会话，reauth proof 与会话在同一 D1 batch 中一次性消费。配对新设备使用 `POST /v1/auth/voidnexus/pair/start`，仍需要原有配对密钥。

浏览器返回 `/v1/auth/voidnexus/callback` 后，Android 通过 status 接口轮询。`authenticated` 只表示 OIDC 身份已验证，并不代表绑定已写入。链接确认 body 为 `{"sessionId":"<UUID>","confirmed":true}`，认证头必须是当前设备写令牌；取消时 `confirmed:false`。新设备确认 body 还包括 `pairingSecret`，且由 D1 原子消费会话，避免同一确认签发多个设备令牌。

身份键固定为 `(issuer, sub)`。邮箱和显示名只在短期状态中用于用户核对，不保存为身份映射、不参与账号合并。绑定前必须以既有 GitHub PAT 重新认证；只有用户明确确认后才写入关系。若该 subject 已属于其他 GitHub 数值 owner，Worker 返回 `409 identity_owner_conflict`，不会覆盖关系。现有 Remote MCP OAuth、GitHub Device Flow、PAT 配对、设备令牌及 MCP token 流程保持独立。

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
| `401` | `unauthorized` / `invalid_credentials` / `github_reauthentication_required` / `github_pat_invalid` | bearer token、配对 secret 或短期 GitHub reauth proof 无效/已消费。 |
| `404` | `not_found` | 未知 endpoint 或动作请求已被消费/清理。 |
| `403` | `github_identity_mismatch` | PAT 所属 GitHub 数值账号与当前设备 owner 不匹配。 |
| `409` | `action_pending` / `already_closed` / `device_already_linked` / `identity_owner_conflict` | 有待处理动作、操作已提交，或该 VoidID subject 已属于另一 GitHub owner。 |
| `410` | `github_login_required` / `github_session_expired` / `identity_confirmation_expired` | 旧配对 API 已退役，或短期登录/确认会话已过期或消费。 |
| `429` | `rate_limited` / `poll_too_soon` | 登录启动按 IP 限流，或未到 GitHub 要求的轮询间隔。 |
| `405` | `method_not_allowed` | 方法错误；`Allow` header 列出接受的方法。 |
| `503` | `github_auth_not_configured` / `github_device_flow_disabled` / `webhook_not_configured` / `database_unavailable` / `voidnexus_unavailable` | 缺少认证/Webhook 配置、GitHub 未启用 Device Flow、数据库不可用，或 VoidNexus 必需配置/健康检查/discovery 未通过。 |
| `500` | `internal_error` | 未分类服务端错误；不会回显请求内容和密钥。 |

失败的 Webhook MCP 调用会返回通用文本及状态码，不返回上游正文、URL 或 query token。
