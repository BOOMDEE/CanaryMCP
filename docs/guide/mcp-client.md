# MCP 客户端

CanaryMCP 使用 Model Context Protocol 的 Streamable HTTP 传输。Endpoint 是 `https://<Worker 域名>/mcp`；请求需要在 Android 中完成独立 GitHub 登录后签发的 **MCP bearer token**，可读上下文并排队有限手机动作。MCP token 有效 30 天；重新登录会撤销同设备之前的 MCP token。不要把设备写令牌错放在 MCP 客户端。

## 通用配置

为支持 HTTP headers 的 Remote MCP 客户端配置：

```json
{
  "mcpServers": {
    "canarymcp": {
      "url": "https://<your-worker-domain>/mcp",
      "headers": {
        "Authorization": "Bearer <paste-the-MCP-token>"
      }
    }
  }
}
```

具体客户端可能把字段命名为 `remoteMcpServers`、`httpHeaders` 或通过 UI 录入 URL/Header；按客户端本身格式调整。此配置仅用于解释连接参数，不是可直接复制的有效凭证。私有令牌不要提交到 Git、Issue 或截图。

## 工具目录

| 工具 | 输入 | 返回 |
| --- | --- | --- |
| `read_device_context` | 必填 `category`：location、battery、usage、accessibility、device、network 或 storage | 该类别尚未过期的最新快照。一次只读一个类别，以减少意外读取并控制单次响应大小。没有数据不代表权限已开启或设备当前状态。 |
| `get_device_status` | 无 | 设备标签、当前有数据的类别和各自过期时间，不返回快照内容。 |
| `get_webhook_status` | 无 | Webhook 是否配置/启用和更新时间；不会返回 URL 或签名密钥。 |
| `get_webhook_delivery_history` | 无 | 最近十次投递的随机 ID、时间、成功与 HTTP 状态；不保存/返回消息正文。 |
| `send_webhook_message` | `title`（最多 120 字符）和 `message`（最多 1600 字符） | 把短文本发给 App 所有者配置的单一 URL；不接受目标参数，不携带设备上下文。 |
| `request_screen_read` | 无 | 排队请求手机读取当前屏幕；必须在手机逐次确认。 |
| `request_screen_action` | `action`：screen.tap/swipe/back/home/type；点按/滑动坐标归一化范围 0–10000，滑动时长 100–1500 ms，输入文本最多 500 字符 | 每个动作在手机单独确认；输入文本在确认框原样展示，密码字段不会输入。 |
| `request_sms_read` | `limit`（1–20），可选 `address` | 排队读取请求；须在手机确认，且手机需单独开启短信读取、默认短信角色与 Android 权限。 |
| `request_sms_send` | `address` 和 `text` | 每条短信都须在手机显示完整号码/正文并确认；可能产生运营商费用。 |
| `get_phone_action_result` | `requestId` | 查询排队请求状态；终态结果只能读取一次。 |

这类工具的首次调用只表示“已排队”，不是动作已完成。手机必须在线；等待结果时用返回的 `requestId` 调用 `get_phone_action_result`。请求两分钟未接收会过期；已完成结果正文最多保留约 10 分钟，D1 请求行 24 小时后清理。屏幕读取/操作、短信读取/发送在 App 中独立授权；手机端拒绝、撤权或权限不足时，动作不会执行。

## 让模型读取上下文

由于上下文可能过期或包含敏感资料，应要求 AI 只读处理当前任务必需的类别，并把数据视作私密设备信息。例如，不需要位置时，不要让模型调用位置类别读取。对缺失类别不要推断它未授权还是当前无法采集；可调用 `get_device_status` 看当前可用类别。

## Webhook 的发送规则

`send_webhook_message` 会产生外部副作用：只有用户已在 App 显式启用目标，并且当前在对话中明确要求发送该条消息时，AI 才应调用。MCP 工具描述对此有明确限制；它没有“测试目标”“任意 URL”或上下文附带参数。重复调用可能产生多条通知；每个请求有独立 `deliveryId`，目标可用它做去重。

发送结果中的 `delivered=true` 表示配置的服务器返回 2xx，不保证第三方应用最终展示消息。3xx 重定向不会跟随；上游响应体不返回给模型。失败时检查 `get_webhook_delivery_history` 及目标服务端日志，但不要复制 URL query token 到聊天。

## 权限和撤销

MCP 令牌需额外 GitHub 登录签发，最多有效 30 天；重新登录会轮换并撤销该设备的旧 MCP token。它可读取本设备的上下文、排队受限手机动作，并按权限向已配置 Webhook 发送文字；不能绕过手机逐次确认、读取其他设备、写入设备快照或访问任意 SQL。撤销配对会撤销两类 token 并清除本设备服务端配置。
