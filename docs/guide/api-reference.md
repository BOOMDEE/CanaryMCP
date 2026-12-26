# API 参考

所有 Worker JSON API 响应包含 `Cache-Control: no-store, private` 与 `X-Content-Type-Options: nosniff`。MCP endpoint 为 `/mcp`，使用 Streamable HTTP；REST endpoint 供 Android 配对、同步、设备动作轮询和配置 Webhook。

## 认证

Android 配对只发送六位 Base32 DeviceID 与设备标签，不需要 GitHub PAT、GitHub 身份绑定或用户输入的固定配对密钥。Worker 必须在服务端配置 `PAIRING_SECRET`（至少 32 字符）；它用于 OAuth 一次性码哈希/加密及配对限流，不会发送给 App。ChatGPT 授权页要求输入 DeviceID；已配对 App 的 inbox 显示来源、六位数字码与到期时间，用户可明确批准或拒绝。批准码十分钟有效且仅可使用一次。D1 仅保存 CanaryMCP token 哈希，App 使用 Android Keystore 加密保存设备写令牌。

| 请求 | 所需令牌 | 权限 |
| --- | --- | --- |
| `GET /health` | 无 | DB 连通性状态。 |
| `POST /v1/pair` | 无客户端凭据；body 仅含 `deviceId`、`label` | 创建配对并返回设备写令牌；服务端需配置 `PAIRING_SECRET`，可用 `WHITELIST` 限制设备 ID。 |
| `POST /v1/device/id` | 当前 `deviceToken` | 随机更换/更新本机 DeviceID；冲突或不在白名单时拒绝。 |
| `GET /oauth/authorize` / `POST /oauth/authorize` | OAuth 客户端与 PKCE 参数；POST 另含 DeviceID | 返回授权页并创建等待手机批准的一次性码。 |
| `GET /oauth/device-requests` | 当前 `deviceToken` | 读取本设备最多 20 个未过期请求，返回来源域名、六位码和到期时间；每设备每分钟最多 30 次。 |
| `POST /oauth/device-approve` | 当前 `deviceToken`、请求 ID、六位数字码与 `approve` / `reject` 决定 | 明确批准或拒绝，并一次性消费该请求码；仍兼容旧版仅含 `code` 的批准 body。 |
| `POST /oauth/poll` / `POST /oauth/token` | 授权会话 / 授权码与 PKCE verifier | 轮询授权并兑换 OAuth access token。 |
| `GET /v1/auth/providers` | 无 | 可选身份链接的 Worker 配置/健康状态；未配置或不可用时返回空 provider 列表。 |
| `POST /v1/auth/github/reauth` | 当前设备写令牌 + owner 的 GitHub PAT | 仅用于可选 VoidNexus 身份链接的重新认证；不用于新设备配对或 MCP OAuth。 |
| `/v1/auth/voidnexus/link/*` | 当前设备写令牌及可选链接会话凭据 | 可选身份链接流程；不参与新 DeviceID 配对或手机 OAuth 批准。 |
| `/v1/auth/voidnexus/pair/*` | 旧版客户端配对凭据 | 兼容旧 OIDC 配对流程；新 Android 配对使用 `/v1/pair`，不需要此路径。 |
| `/v1/auth/github` 及所有子路径（`/reauth` 除外） | 无 | 统一返回 `410 {"error":"github_auth_disabled"}`；不读 D1、不调用 GitHub、不签发任何凭据。 |
| `POST /v1/context` | `deviceToken` | 校验并覆盖一类最新快照。 |
| `GET /v1/context` | `mcpToken` | 列出当前设备的快照。 |
| `DELETE /v1/context` 或 `/v1/context/{category}` | `deviceToken` | 删除本设备所有快照或单一类别。 |
| `GET /v1/webhook` | `deviceToken` 或 `mcpToken` | 仅返回 configured/enabled/更新时间，不回显 URL 或签名密钥。 |
| `PUT /v1/webhook`、`DELETE /v1/webhook` | `deviceToken` | 配置/启停、删除目的地。 |
| `DELETE /v1/device` | `deviceToken` | 撤销设备及其关联数据；旧 GitHub 登录状态不再参与认证。 |
| `POST /v1/actions` | `mcpToken` | 校验并排队一个屏幕、短信、文件、相机或代码动作；每台设备同时最多一个待处理请求。 |
| `GET /v1/actions/{requestId}` | `mcpToken` | 查询动作状态；终态请求读取时原子删除，结果仅返回一次。 |
| `GET /v1/device/actions/next` | `deviceToken` | 手机取出最早的未过期请求；可用逗号分隔的 `actions` query 参数缩小动作类型范围，不授予权限。 |
| `POST /v1/device/actions/{requestId}/result` | `deviceToken` | 手机提交 completed/denied/failed 结果；只接受动作专属 schema。 |
| `POST /v1/device/actions/{requestId}/screenshot` | `deviceToken` | 仅对应设备当前未过期 pending 的 `screen.capture` 可上传原始 JPEG；最多 1 MiB，Worker 随机生成私有 R2 key。 |
| `POST /mcp` | `mcpToken` | MCP 工具读取快照、排队受限手机动作，或向已配置 Webhook 发送文字。 |

标准认证头：

```http
Authorization: Bearer <deviceToken-or-mcpToken>
```

不要把 token 放到 URL、query string、日志或示例配置中。

## DeviceID、白名单与手机批准

DeviceID 为六位大写 Base32 字符（`A–Z`、`2–7`），是设备标识而非秘密。`POST /v1/pair` body 只接受 `{"deviceId":"ABC234","label":"My phone"}`；多传 `pairingSecret` 等字段会被拒绝。`PAIRING_SECRET` 仅在 Worker 端配置。已配对手机可用 `POST /v1/device/id` 和当前设备写令牌提交 `{"deviceId":"BBBBBB"}`；成功轮换会删除该设备全部未完成 OAuth session（包括已批准但尚未兑换的会话）。DeviceID 必须唯一。

自托管时可设置 Worker Secret `WHITELIST`，例如 `ABC234,BBBBBB`；支持逗号、空格或分号分隔。未设置时不启用白名单；启用后配对、新 DeviceID 和浏览器授权请求中的 ID 都必须在列表内。列表格式错误时 Worker fail closed。

ChatGPT 浏览器授权流程的 `GET /oauth/authorize` 展示 DeviceID 输入页；浏览器提交 OAuth/PKCE 参数和 DeviceID 后创建待批准请求。手机调用 `GET /oauth/device-requests`，header 为 `Authorization: Bearer <deviceToken>`；响应仅包含该设备的未过期请求（最多 20 个），每分钟每设备限流 30 次。每项含 `requestId`、重定向 URI 的 `clientHost`、六位数字 `code` 与 `expiresAt`。新 App 按钮调用 `POST /oauth/device-approve`，body 可为 `{"requestId":"<session UUID>","code":"123456","decision":"approve"}` 或把 `decision` 设为 `reject`；拒绝后浏览器 `/oauth/poll` 返回 `access_denied`。旧版 `{ "code":"123456" }` body 仍可批准。批准码十分钟过期、一次使用；D1 只保存 `PAIRING_SECRET` 派生的哈希及 AES-GCM 临时密文，密文使用 session ID 作附加认证数据，批准/拒绝后清除。不要把该码当作 token。浏览器批准后通过 `/oauth/poll` 继续标准 OAuth 授权码交换。

MCP 令牌可排队有限手机动作，但执行始终受 Android 本机独立开关与审批模式约束。默认“始终审批”会逐次确认；本机“自动允许（包括高风险操作）”会跳过 App 内确认，仍不能绕过本机授权开关、系统权限、文件选择器或相机界面。Worker/MCP 无法读取或修改审批模式。

每设备最多一个待处理动作；两分钟后过期。参数和结果以 JSON 临时存储在 D1：未处理参数会在手机下一次轮询、后续请求或五分钟 Cron 清理时删除；MCP 一次性读取终态结果后立即删除该行。未消费的结果正文在完成约 10–15 分钟后清除，终态/过期行在 24 小时后清理。短信正文和屏幕文字会经过此 Worker 队列。

## 可选 VoidID / VoidNexus 身份链接

VoidID/VoidNexus 链接是可选身份功能，不是 `/v1/pair`、`/oauth/authorize` 或手机 inbox 批准的前置条件；当前 DeviceID 流程不调用这些 link/pair 接口，也不要求 PAT 或身份提供商登录。`GET /v1/auth/providers` 只在配置完整、Worker 服务端健康检查与 OIDC discovery 成功时返回 `voidnexus`；不可用时返回 `{ "providers": [] }`。client secret 永不返回给 Android。

ID token 验签只接受 discovery 声明且实现固定白名单内的 `RS256` 或 `EdDSA`：前者限 RSA 至少 2048 位并使用 PKCS#1 v1.5/SHA-256，后者限 `OKP/Ed25519`。签名算法必须匹配唯一 `kid` 对应的 JWKS 公钥类型；若 key 声明 `alg`、`use` 或 `key_ops`，这些字段也必须与验签用途相符。`none`、未知算法、重复或不匹配的 key 均拒绝。每次 callback 重新获取当前 JWKS，因此按上游公布的新 `kid` 完成密钥轮换；不使用旧 key 作为失败回退。

若管理者选择启用可选现有账号链接，`POST /v1/auth/github/reauth` 会用当前设备写令牌和 owner 的 GitHub PAT 重新核验数值账号 ID；后续 OIDC link 使用随机 state、nonce 与 PKCE S256。旧版 VoidNexus pair 路径仍单独保留以兼容旧客户端，但不属于当前 Android 的新配对/授权流程。

浏览器回调 `/v1/auth/voidnexus/callback` 后，状态接口中的 `authenticated` 仅表示 OIDC 身份已验证，不代表绑定已写入。可选链接需由当前设备写令牌明确确认；旧版 pair 确认仍使用其原配对凭据，避免重复消费会话签发多个设备令牌。

身份键固定为 `(issuer, sub)`。邮箱和显示名仅在短期状态中用于核对，不保存为身份映射，也不参与账号合并。可选链接仅在重新认证并明确确认后写入关系；若该 subject 已属于其他 GitHub 数值 owner，Worker 返回 `409 identity_owner_conflict`，不会覆盖关系。新 DeviceID 配对与标准 Remote MCP OAuth 独立于该链接；旧 GitHub PAT/Device Flow 认证端点除显式 reauth 外均停用。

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
| `screen.gesture` | `points` | 2–32 个 `{x,y,tMs}`；坐标 0–10000，首点 `tMs=0`，严格递增，末点不超过 2000 ms。 |
| `screen.capture` | `{}` | Android 上传 JPEG；结果仅含 `assetId`、`r2://` URI、MIME、尺寸和字节数，不接收 base64。 |
| `screen.type` | `text` | 1–500 字符；仅写入非密码的当前输入焦点。 |
| `sms.read` | `limit`（1–20），可选 `address` | 最多 20 条；结果按 schema 校验。 |
| `sms.send` | `address`, `text` | 号码 5–40 字符；正文 1–1600 字符。始终审批时显示完整号码与正文。 |
| `file.read` | `{}` | 每次由 Android 系统选择器选择单个文本文件；最多返回 12 KiB，不接受设备路径。 |
| `file.write` | `fileName`, `content` | 文件名 1–80 字符且不接受路径分隔符；文本最多 4,000 UTF‑8 字节。Android“另存为”选择器让用户选目标。 |
| `camera.capture` | `{}` | 使用 Android 系统相机；仅回传最多 20 KiB 的 JPEG 预览，不保存原图。 |
| `code.run` | `code` | 最多 4,000 UTF‑8 字节的内联 JavaScript；Rhino 限制 100,000 条指令、2 秒运行和 4,000 字节输出，不暴露 Java/Android、文件、网络或原生桥接。没有独立硬内存配额，仅应运行可信代码。 |

`202` 返回 `{requestId, action, status: "pending", createdAt, expiresAt}`。MCP 用 `GET /v1/actions/{requestId}` 查询，状态可为 `pending`、`completed`、`denied`、`failed` 或 `expired`；读取终态时原子删除请求行，成功结果仅返回一次。手机可用 `GET /v1/device/actions/next?actions=file.read,file.write,camera.capture,code.run` 按动作组轮询；不带参数时返回任一最早请求，未知/重复过滤项返回 `400 invalid_action_filter`。手机以 `POST /v1/device/actions/{requestId}/result` 回传结果，Worker 按动作专属 schema 和 32 KiB JSON 总大小校验。MCP 工具包括 `request_phone_file_read`、`request_phone_file_write`、`request_phone_camera_capture` 和 `run_phone_javascript`。动作参数和结果以 D1 JSON 临时存储：未处理参数在轮询、后续请求或五分钟 Cron 清理时删除；未消费结果正文约 10–15 分钟后清除，队列行 24 小时后清理。

截图完成结果可通过 `get_phone_action_result` 读取元数据；随后 MCP `get_phone_screenshot({assetId})` 会校验绑定设备与 24 小时 TTL，并以 MCP image content 返回私有 R2 对象。不会返回底层公开 URL；截图资产由 Cron 同时删除 R2 对象和 D1 metadata。Android 配套实现将在独立 Android 仓库完成。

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
| `400` | `invalid_json` / `invalid_request` / `invalid_device_id` / `invalid_context` / `invalid_action` / `invalid_result` / `invalid_request_id` / `invalid_client_metadata` / `invalid_client_or_redirect_uri` / `invalid_grant` / `invalid_webhook_config` / `body_too_large` | body 无法解析、字段/类型不符合约束、OAuth grant 无效或超过长度。 |
| `401` | `unauthorized` / `invalid_credentials` / `github_reauthentication_required` / `github_pat_invalid` | bearer token 或可选身份链接的短期认证凭据无效/已消费。 |
| `404` | `not_found` / `device_not_found` / `device_id_not_found` | 未知 endpoint、设备 ID 未注册或请求已被消费/清理。 |
| `403` | `device_id_not_allowed` / `forbidden_origin` / `access_denied` / `github_identity_mismatch` | DeviceID 不在 allowlist、浏览器 Origin 被拒绝、用户拒绝授权或可选链接身份不匹配。 |
| `409` | `device_id_in_use` / `action_pending` / `already_closed` / `device_already_linked` / `identity_owner_conflict` | DeviceID 冲突、有待处理动作、操作已提交或 subject 已属于另一 owner。 |
| `410` | `github_auth_disabled` / `invalid_or_expired_code` / `invalid_session` / `session_expired` / `github_login_required` / `identity_confirmation_expired` | 旧认证已停用，或一次性码/会话已过期、消费。 |
| `429` | `rate_limited` / `poll_too_soon` | 配对、OAuth、inbox 或可选兼容流程超过频率限制。 |
| `405` | `method_not_allowed` | 方法错误；`Allow` header 列出接受的方法。 |
| `502` | `github_identity_unavailable` | 可选身份链接的 GitHub owner 核验服务不可用。 |
| `503` | `pairing_not_configured` / `oauth_not_configured` / `whitelist_misconfigured` / `webhook_not_configured` / `database_unavailable` / `voidnexus_unavailable` | Worker 配对/OAuth secret 缺失或过短、白名单格式错误、Webhook/可选 OIDC 不可用或数据库不可用。 |
| `500` | `pairing_failed` / `device_id_update_failed` / `internal_error` | 配对或 DeviceID 更新失败，或未分类服务端错误；不会回显请求内容和密钥。 |

失败的 Webhook MCP 调用会返回通用文本及状态码，不返回上游正文、URL 或 query token。
