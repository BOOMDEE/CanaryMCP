# 快速开始

## 需要什么

- Node.js 22.12 或更新版本，用于 Worker、Vitest 5 与文档站。
- Android Studio、JDK 17 和 Android SDK 35 仅在构建独立 Android App 时需要；源码与 APK 下载位于 [CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android)，最低支持 Android 8.0（API 26）。
- Cloudflare Workers 与 D1 账号仅在部署 Worker 时需要。

## 本地启动 Worker

在仓库根目录安装锁定依赖、准备本地配置并迁移本地 D1：

```bash
npm ci
cp .dev.vars.example .dev.vars
# 设置仅供 Worker 使用的 PAIRING_SECRET 与 WEBHOOK_ENCRYPTION_KEY；Android 不输入或发送 PAIRING_SECRET。
# 自托管可选设置 WHITELIST=ABC234,BBBBBB。
npm run db:local
npm run dev
```

开发服务器默认监听 `http://localhost:8787`。本地数据库独立于线上数据库。检查服务可用性：

```bash
curl http://localhost:8787/health
```

正常时响应包含 `{"ok":true,"service":"canary-mcp"}`。不要把 `.dev.vars` 提交到 Git。

::: tip 生成本地 Webhook 加密密钥
在安全的本地终端生成 32 字节随机 key 的 base64url 形式，并将结果写入你自己的未跟踪 `.dev.vars`：

```bash
printf 'WEBHOOK_ENCRYPTION_KEY=%s\n' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')" >> .dev.vars
```

线上密钥必须另行生成并保存在 Cloudflare/GitHub secret 管理中。该 key 用 AES-GCM 加密 D1 中的 Webhook URL 与签名密钥；丢失后旧配置无法解密，轮换需要重新配置 Webhook。
:::

## Android 配对

Android App 源码和签名 APK Release 位于 [CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android)。在 App 中填写 Worker 根 URL（不要追加 `/mcp`）和设备标签。App 显示六位 Base32 DeviceID，可随时随机更换；配对请求只发送 DeviceID 与标签，不要求 GitHub PAT、身份提供商登录或用户输入的固定配对密钥。`PAIRING_SECRET` 只保存在 Worker 服务端，用于 OAuth 一次性码保护和限流。

自托管可在 Worker Secret `WHITELIST` 中设置逗号、空格或分号分隔的六位 Base32 DeviceID。未设置时允许自助注册；公开部署建议配置白名单。Debug 模拟器连接本机 Worker 时可使用 `http://10.0.2.2:8787`，Release 必须使用 HTTPS。

## 用手机批准 MCP OAuth

在 OAuth 授权页按三步完成连接：① 输入 App 显示的六位 Base32 DeviceID；② 页面显示六位一次性验证码后，打开手机 inbox，核对请求来源和同一验证码，再明确批准或拒绝；③ 手机上批准后，浏览器自动完成授权并返回 MCP 客户端。验证码十分钟有效且只能使用一次；没有手机批准，授权不会完成。更换 DeviceID 会取消该设备未完成的 OAuth 授权会话。

VoidID/VoidNexus 身份链接（如果 Worker 管理者启用）是独立的可选功能，不是设备配对或 MCP OAuth 批准的前置条件。新流程不需要 GitHub 账号绑定或重复粘贴 PAT。

## 选择数据并同步

每个类别开关默认关闭。按需在 App 中打开某类后，单独点按“同步已授权数据”；没有后台定时任务。关闭类别会尽力删除对应的云端快照，七天后快照不再可读并由每日 Cron 物理清理。

新手可先尝试“电量状态”“设备摘要”“网络状态”或“存储空间”；它们不需要额外运行时权限。位置、应用使用情况与无障碍能力需要额外系统授权，请先阅读 [Android App 指南](/guide/android-app)。

## 连接 MCP 客户端

MCP 客户端使用标准 OAuth 连接 `https://<你的 Worker 域名>/mcp`，由客户端完成授权并取得绑定到该资源的访问令牌；不需要 GitHub 登录、PAT 或从 Android 手动复制 MCP token。MCP 可读上下文并排队有限手机动作；执行受 App 独立开关、系统权限与手机本机审批模式控制，默认逐次审批。自动允许只能在手机本机开启，不能由 MCP 更改，也不能绕过系统选择器或相机界面。不要把令牌放进 URL、仓库或不可信工具。详细示例见 [MCP 客户端指南](/guide/mcp-client)。

## 开启 Webhook（可选）

先在 Cloudflare Worker 设置 `WEBHOOK_ENCRYPTION_KEY`，完成数据库 migration 部署；再在已配对 App 中输入 HTTPS Webhook URL，必要时加签名密钥，点“保存并启用 Webhook”。默认关闭。之后 AI 只有在你明确提出发送要求时，才可调用 `send_webhook_message`；它不能选择 URL，也不会读取或附带设备快照。详见 [Webhook 指南](/guide/webhooks)。

## 常见问题

| 现象 | 检查方式 |
| --- | --- |
| 配对失败 | 确认 Worker 已设置服务端 `PAIRING_SECRET`、Worker 根 URL 正确、DeviceID 格式有效；若启用 `WHITELIST`，确认此 ID 在列表内。 |
| OAuth 未完成 | 确认浏览器输入的 DeviceID 与 App 当前显示的一致、网页与手机 inbox 的六位验证码相同，并在手机 inbox 明确批准；过期或更换 ID 后需重新发起。 |
| MCP 401 | 由 MCP 客户端重新执行标准 OAuth；不要把 Android 设备写令牌当作 MCP token。 |
| App 无法连本机 Worker | 模拟器使用 `10.0.2.2`；真机需要开发电脑可访问的 HTTPS 地址，Release 不允许 HTTP。 |
| Webhook 返回不可用 | 检查 `WEBHOOK_ENCRYPTION_KEY` 是否以 Secret 配置、格式是否正确，且设备端设置已保存启用。 |

Cloudflare 官方说明：[Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)；[D1 migration 命令](https://developers.cloudflare.com/workers/wrangler/commands/d1/)。
