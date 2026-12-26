# MCP 客户端

CanaryMCP 使用 Model Context Protocol 的 Streamable HTTP 传输。Endpoint 是 `https://<Worker 域名>/mcp`。MCP 客户端通过标准 OAuth 连接，授权页按三步引导：输入 Android 中的六位 Base32 DeviceID、在手机 inbox 核对请求来源与六位一次性码并明确批准或拒绝、自动完成授权。网页会显示验证码和等待状态；未在手机确认前，流程不会结束。OAuth MCP bearer token 可读上下文并排队有限手机动作；手机动作默认逐次审批，MCP 无法更改本机审批模式。不要把设备写令牌错放在 MCP 客户端。

## 通用配置

为支持 HTTP headers 的 Remote MCP 客户端配置：

```json
{
  "mcpServers": {
    "canarymcp": {
      "url": "https://<your-worker-domain>/mcp",
      "headers": {
        "Authorization": "Bearer <OAuth-issued-MCP-token>"
      }
    }
  }
}
```

具体客户端可能把字段命名为 `remoteMcpServers`、`httpHeaders` 或通过 UI 录入 URL/Header；按客户端格式调整。支持标准 OAuth 的客户端应自行完成授权；该 Header 示例仅适用于客户端提供 OAuth token 后的手动配置，不是可直接复制的凭证。私有令牌不要提交到 Git、Issue 或截图。

### 浏览器 Origin 限制

`POST /mcp` 对带有浏览器 `Origin` 请求头的请求只允许 Worker 自身同源 Origin 和 `https://chatgpt.com`；其他来源返回 `403 forbidden_origin`。没有 `Origin` 的请求（包括现有 CLI、服务端和旧 MCP 客户端）仍按 bearer token 认证，不会因该限制被拒绝。若确需额外浏览器客户端，可在 Worker 环境变量中设置逗号分隔的 `MCP_ALLOWED_ORIGINS`（仅接受绝对 `http(s)` Origin）；这不会放宽 OAuth 的资源绑定或 Webhook SSRF 防护。第三方浏览器客户端若发送未列入 allowlist 的 Origin，需要改用无 Origin 的服务端连接或由维护者配置允许域名。

## ChatGPT 自定义 MCP（标准 OAuth）

Worker 提供 OAuth 2.0 Authorization Code + `S256` PKCE：授权服务器元数据为 `/.well-known/oauth-authorization-server`，受保护资源元数据为 `/.well-known/oauth-protected-resource`，动态客户端注册为 `/oauth/register`。在 ChatGPT 自定义连接器中使用 `https://<Worker 域名>/mcp`，允许其按 OAuth 元数据注册并完成授权，不要手工粘贴设备写令牌。

授权页显示三步进度：输入 DeviceID、在 Android 确认、完成授权。输入 App 显示的六位 Base32 DeviceID 后，页面会显示与手机 inbox 相同的六位数字一次性码和等待状态；核对请求来源与验证码后，在 Android 中明确批准或拒绝，不需再次输入数字码。只有手机批准后，浏览器才会自动完成授权回调。不需要 GitHub 登录或账号匹配。批准码十分钟有效、只能使用一次；DeviceID 轮换会取消所有未完成授权。回调地址、PKCE challenge、state、客户端和设备会绑定，授权码也只能兑换一次。MCP bearer token 只以哈希存储，默认有效 30 天。

生产切换前按顺序应用全部未应用迁移，包括主线 `0011_voidnexus_auth.sql`、`0012_device_ids_and_pairing_codes.sql` 与 `0013_oauth_device_requests.sql`。后两项增加六位 Base32 DeviceID、批准限流、临时批准码密文、拒绝状态与 inbox 限流；旧版未兑换授权应重新申请。Worker 端需配置 `PAIRING_SECRET`；Android 配对请求不携带该 secret。新流程不需要 `CANARYMCP_GITHUB_OAUTH_CLIENT_ID`；旧 GitHub PAT/Device Flow 登录与签发路由返回 410，只有 `/v1/auth/github/reauth` 作为可选 VoidNexus 身份链接入口仍保留，且不参与新配对或 MCP OAuth。可选设置 Worker Secret `WHITELIST`，格式如 `ABC234,BBBBBB`（逗号、空格或分号分隔）；未设置时配对端点开放注册，公开部署建议设置。外部 ChatGPT 互操作和真实设备授权仍应在 staging/生产环境验证。

动态注册的 OAuth 客户端会在注册、授权和兑换授权码时记录最后使用时间。Worker Cron 会回收连续 180 天未使用、且没有未过期授权 session 或 authorization code 的客户端，以防注册表无界增长；正在进行的授权不会被该回收删除。长期闲置后客户端 ID 失效，客户端需要重新注册并重新授权，不能假定原 client ID 永久有效。旧迁移创建的客户端没有 `last_used_at` 时以 `created_at` 作为回收依据，不会与旧数据冲突。

## 工具目录

| 工具 | 输入 | 返回 |
| --- | --- | --- |
| `read_device_context` | 必填 `category`：location、battery、usage、accessibility、device、network 或 storage | 该类别尚未过期的最新快照。一次只读一个类别，以减少意外读取并控制单次响应大小。没有数据不代表权限已开启或设备当前状态。 |
| `get_device_status` | 无 | 设备标签、当前有数据的类别和各自过期时间，不返回快照内容。 |
| `get_webhook_status` | 无 | Webhook 是否配置/启用和更新时间；不会返回 URL 或签名密钥。 |
| `get_webhook_delivery_history` | 无 | 最近十次投递的随机 ID、时间、成功与 HTTP 状态；不保存/返回消息正文。 |
| `send_webhook_message` | `title`（最多 120 字符）和 `message`（最多 1600 字符） | 把短文本发给 App 所有者配置的单一 URL；不接受目标参数，不携带设备上下文。 |
| `request_screen_read` | 无 | 排队读取当前屏幕；默认逐次审批，执行需要屏幕授权和无障碍服务。 |
| `request_screen_action` | `action`：screen.tap/swipe/back/home/type；点按/滑动坐标归一化范围 0–10000，滑动时长 100–1500 ms，输入文本最多 500 字符 | 受手机本机审批模式控制；默认会显示动作与输入文本，密码字段不会输入。 |
| `request_sms_read` | `limit`（1–20），可选 `address` | 受本机审批模式控制；须单独开启短信读取，并具备默认短信角色与 Android 权限。 |
| `request_sms_send` | `address` 和 `text` | 默认审批时显示完整号码/正文；运营商可能收费。自动允许可跳过 App 内确认。 |
| `request_phone_file_read` | 无 | 每次由用户在 Android 系统选择器中选一个文本文件；最多返回 12 KiB，不接受设备路径。 |
| `request_phone_file_write` | `fileName`、`content`（最多 4,000 UTF-8 字节） | Android“另存为”仍要求用户选择目标位置；文件提供方决定覆盖行为。 |
| `request_phone_camera_capture` | 无 | 用户在系统相机界面拍摄；只返回最多 20 KiB 的压缩 JPEG 预览，不保存原图。 |
| `run_phone_javascript` | `code`（最多 4,000 UTF-8 字节） | Rhino 限制 100,000 条指令、2 秒和 4,000 字节输出；不开放 Java/Android、文件、网络或原生桥接，也没有独立硬内存配额。仅运行可信代码。 |
| `get_phone_action_result` | `requestId` | 查询排队请求状态；终态结果只能读取一次。 |

手机默认使用“始终审批”；设备所有者可在 Android 本机选择“自动允许（包括高风险操作）”，跳过已授权动作的 App 内逐次确认。它不能绕过 App 独立开关、系统权限、文件选择器或相机界面，MCP/Worker 无法修改审批模式。工具首次调用只表示“已排队”，不是动作已完成。手机必须在线；等待结果时用返回的 `requestId` 调用 `get_phone_action_result`。请求两分钟未接收会过期；未读取的结果正文在完成约 10–15 分钟后清除，D1 请求行 24 小时后清理。手机端拒绝、撤权或权限不足时，动作不会执行。

## 让模型读取上下文

由于上下文可能过期或包含敏感资料，应要求 AI 只读处理当前任务必需的类别，并把数据视作私密设备信息。例如，不需要位置时，不要让模型调用位置类别读取。对缺失类别不要推断它未授权还是当前无法采集；可调用 `get_device_status` 看当前可用类别。

## Webhook 的发送规则

`send_webhook_message` 会产生外部副作用：只有用户已在 App 显式启用目标，并且当前在对话中明确要求发送该条消息时，AI 才应调用。MCP 工具描述对此有明确限制；它没有“测试目标”“任意 URL”或上下文附带参数。重复调用可能产生多条通知；每个请求有独立 `deliveryId`，目标可用它做去重。

发送结果中的 `delivered=true` 表示配置的服务器返回 2xx，不保证第三方应用最终展示消息。3xx 重定向不会跟随；上游响应体不返回给模型。失败时检查 `get_webhook_delivery_history` 及目标服务端日志，但不要复制 URL query token 到聊天。

## 权限和撤销

MCP 令牌由标准 OAuth 流程签发，默认最多有效 30 天；不需要 GitHub 登录或 PAT。设备写令牌只用于 Android 与 Worker 的设备 API，不能替代 MCP OAuth token。它可读取本设备的上下文、排队受限手机动作，并按权限向已配置 Webhook 发送文字；手机动作受本机审批模式、App 开关和系统权限限制，MCP 不能更改该模式、读取其他设备、写入设备快照或访问任意 SQL。撤销配对会撤销两类 token 并清除本设备服务端配置。
