# 部署、开发与发布

## 仓库结构

- `src/`：Cloudflare Worker REST/MCP 服务、D1 存取、安全校验与 OAuth 流程。
- `migrations/`：版本化 D1 SQL。主线 `0011_voidnexus_auth.sql` 保留 VoidNexus OIDC 数据；设备授权改动排在 `0012_device_ids_and_pairing_codes.sql` 与 `0013_oauth_device_requests.sql`，截图资产使用 `0014_screen_capture_assets.sql`，不得覆盖或重排已发布迁移。
- Android App 源码与签名 APK Release 位于独立仓库 [CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android)。
- `docs/`：VitePress 中文/英文文档站。
- `.github/workflows/ci.yml`：Worker 检查、Wrangler dry-run 和文档构建；Android 构建由独立 App 仓库负责。
- `.github/workflows/deploy-worker.yml`：仅手动触发的 Cloudflare Worker/D1 部署。

## Worker 与 D1

```bash
npm ci
npm audit --audit-level=moderate
npm run typecheck
npm test
npm run docs:build
npx wrangler deploy --dry-run
npm run db:local
npm run dev
```

新 migration 使用连续编号，先在本地 D1 测试。生产 migration 仅由手动 Deploy Worker workflow 应用，不因 push 自动更改生产。可参考 Cloudflare [`wrangler d1 migrations apply`](https://developers.cloudflare.com/workers/wrangler/commands/d1/) 文档。

动态 OAuth 客户端的活跃状态按 `last_used_at` 维护；每日 Cron 清理 180 天未使用且没有有效授权会话/授权码的客户端。回收后客户端需重新注册和授权，活跃授权不会被回收。

## 部署配置与生产保护

Deploy Worker 需要 Actions variable `CLOUDFLARE_ACCOUNT_ID`，以及 secrets `CLOUDFLARE_API_TOKEN`、`CANARYMCP_PAIRING_SECRET` 和 `WEBHOOK_ENCRYPTION_KEY`。生产 workflow 会运行检查与构建、按需创建 D1、应用 migrations，再执行部署。Worker/MCP `0.4.5` 已于 2026-12-27 部署；生产 D1 已应用 `0014_screen_capture_assets.sql`，截图资产绑定到私有 R2。

`CANARYMCP_PAIRING_SECRET` 至少 32 字符，只配置在 Worker，用于新 OAuth 一次性码保护和限流；Android 配对只发送 DeviceID 与设备标签，不接收该值。自托管可设置 Worker Secret `WHITELIST`，其内容为逗号、空格或分号分隔的六位 Base32 DeviceID。未配置时允许自助注册；公开部署应配置白名单，并在边缘层防范分布式配对滥用。

VoidNexus OIDC 是可选身份链接能力。Actions variables `VOIDNEXUS_ISSUER`、`VOIDNEXUS_HEALTH_URL`、`VOIDNEXUS_CLIENT_ID`、`VOIDNEXUS_REDIRECT_URI` 与 secret `VOIDNEXUS_CLIENT_SECRET` 必须全部配置或全部留空；部分、格式错误或服务端健康检查/discovery 不通过时，部署校验失败。完整配置会验证固定端点、回调路径和密钥要求，并通过 runner 上权限为 0600 的临时 JSON 与 Wrangler `--secrets-file` 上传；无论成功或失败都会清理临时文件，秘密不进入日志、命令参数或仓库。OIDC RS256/EdDSA 验签实现与主线迁移 `0011` 保留。

旧 `CANARYMCP_GITHUB_OAUTH_CLIENT_ID` 只作兼容性可选配置；workflow 若提供才写入部署配置，新设备配对与手机 OAuth 批准不依赖它，也不要求 GitHub PAT 或 GitHub 账号绑定。Wrangler 的 `keep_vars: false` 保持主线原样：部署不隐式保留只存在于 dashboard 的变量，workflow 显式 materialize 其支持的配置。不要把 `keep_vars` 改回 `true`，也不要用旧 workflow 覆盖当前部署流程。

Cloudflare API Token 应仅授予所需 Workers Scripts 与 D1 权限。生产 `WEBHOOK_ENCRYPTION_KEY` 必须是 32 随机字节的 43 字符 base64url 值；切换该密钥前，要在 App 删除并重新配置已保存 Webhook。参见 [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)。

## 文档站

VitePress 使用 `.mts` 配置、中文/英文 locale 和本地全文搜索：

```bash
npm run docs:dev
npm run docs:build
npm run docs:preview
```

构建输出为 `docs/.vitepress/dist`；中文根路径为 `/`，英文路径以 `/en/` 开头。文档使用独立 `wrangler.docs.jsonc` 和独立部署 workflow，不要拿文档站配置部署应用 Worker。

## Android 与发布检查

Android Debug 构建需要 JDK 17+ 和 Android SDK 35；源代码、签名配置与 Release 说明均在独立 Android 仓库。升级必须保留 `com.boomdee.canarymcp` 的 namespace/applicationId、现有 Release 签名，以及 `canary_settings` 偏好文件与 Keystore alias `canary_mcp_token_v1`，以保证已安装 App 的数据和令牌兼容。

新配对路径为 `/v1/pair`，只发送 DeviceID/标签；新手机授权通过 OAuth inbox 显示来源和六位数字码并要求用户批准/拒绝。VoidID/VoidNexus 登录链接（若部署启用）与此路径分离、可选，不能作为设备配对或 OAuth 批准的前置条件。旧 GitHub PAT/Device Flow 登录与签发路由 fail closed 并返回 410；仅单独的 `/v1/auth/github/reauth` 仍用于可选身份链接，且新流程不会调用它。

CI 和本地验证不证明真实 Cloudflare 集成、真机权限授予/拒绝/撤销、MCP 客户端互操作或 Webhook 接收端签名验证。上述真机测试、隐私与数据处理说明、无障碍服务分发政策审查、配对接口边缘层限流与最终工件检查仍有后续工作，不能由 v0.4.5 的签名或 CI 结果替代。

## Release 记录

Worker/MCP 当前运行时与 npm 包版本为 `0.4.5`（2026-12-27 部署）。Android `v0.4.5`（versionCode `6`）已作为[签名 GitHub Release](https://github.com/BOOMDEE/CanaryMCP-Android/releases/tag/v0.4.5)发布。Android APK 下载与历史 Release 位于 [CanaryMCP-Android Releases](https://github.com/BOOMDEE/CanaryMCP-Android/releases)；此仓库不再提供 APK。
