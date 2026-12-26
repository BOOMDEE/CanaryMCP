# 部署、开发与发布

## 仓库结构

- `src/`：Cloudflare Worker REST/MCP 服务、D1 数据访问、安全与校验。
- `migrations/`：D1 schema。`0001_initial.sql` 初始化设备/快照；`0002_webhooks_and_context_categories.sql` 增加类别与 Webhook 配置/审计/限流；`0009_oauth_codes_github_user.sql` 为 OAuth 授权码绑定 GitHub 数值用户 ID；`0010_extended_device_actions.sql` 扩展手机动作白名单。
- Android App 源码与 APK Release 位于 [`BOOMDEE/CanaryMCP-Android`](https://github.com/BOOMDEE/CanaryMCP-Android)。
- `docs/`：VitePress 中文/英文文档站。
- `.github/workflows/ci.yml`：Worker 类型检查、单元测试、Wrangler dry-run 与文档构建；Android Debug 构建由独立 App 仓库负责。
- `.github/workflows/deploy-worker.yml`：仅手动触发的 Cloudflare Worker/D1 部署。
- `.github/workflows/deploy-docs.yml`：仅文档改动或手动触发的独立 VitePress 文档 Worker 部署。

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

新 migration 应追加连续编号 SQL 文件，并对旧数据做兼容迁移。先在本地 D1 测试；生产通过 Deploy Worker workflow 应用 migration。Cloudflare 官方提供 [`wrangler d1 migrations apply`](https://developers.cloudflare.com/workers/wrangler/commands/d1/)，此工作流默认按人工 workflow dispatch 运行，不因 push 自动更改生产。

动态 OAuth 客户端由 `0008_oauth_abuse_limits.sql` 增加 `last_used_at`。每次注册、授权和授权码兑换都会刷新它；每日 Cron 回收 180 天未使用且没有未过期 session/code 的客户端。回收后客户端需重新注册和授权；活跃授权不会被回收。旧行的空 `last_used_at` 回退到 `created_at`，因此不会与已应用的旧 schema 产生冲突。

线上 GitHub Actions 需要变量 `CLOUDFLARE_ACCOUNT_ID` 和 `CANARYMCP_GITHUB_OAUTH_CLIENT_ID`（仅用于 Remote MCP OAuth），密钥 `CLOUDFLARE_API_TOKEN`、`CANARYMCP_PAIRING_SECRET` 和 `WEBHOOK_ENCRYPTION_KEY`。可选的 VoidNexus OIDC 配置来自 Actions variables `VOIDNEXUS_ISSUER`、`VOIDNEXUS_HEALTH_URL`、`VOIDNEXUS_CLIENT_ID`、`VOIDNEXUS_REDIRECT_URI`，以及 secret `VOIDNEXUS_CLIENT_SECRET`；必须全部配置，且 workflow 会校验固定端点、callback 路径、client ID 和 secret 长度。全空时部署不注入任何 OIDC 变量，也不触碰旧 secret；部分或 malformed 配置会在部署前失败。完整配置使用 Wrangler 4.173.1 的 `--secrets-file` 从 runner 上 0600 的临时 JSON 原子上传，成功或失败后都会删除，值不会写入仓库、日志或命令参数。保持 `keep_vars=false`，不依赖 Cloudflare 控制台普通变量。GitHub OAuth App 需启用 Device Flow；无需配置全局 GitHub 用户白名单。API Token 应只授予所需 Workers Scripts Edit 与 D1 Edit 权限。生产 `WEBHOOK_ENCRYPTION_KEY` 请用安全密码生成器产生 32 bytes 并 base64url 编码后，作为 GitHub Secret 添加；不可使用本地示例占位符。Cloudflare 官方：[Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/)。

## 文档站开发

VitePress 是 npm devDependency，配置采用 TypeScript `.mts` 与 built-in local search：

```bash
npm run docs:dev
npm run docs:build
npm run docs:preview
```

开发服务默认显示本地站点地址；`docs:build` 输出到 `docs/.vitepress/dist`。VitePress 根据 Markdown 路径生成页面，语言选择在 `.vitepress/config.mts` 的 `locales` 配置。本站中文默认为 `/`，英文位于 `/en/`。官方：[安装和目录结构](https://vitepress.dev/guide/getting-started)、[i18n](https://vitepress.dev/guide/i18n)、[local search](https://vitepress.dev/reference/default-theme-search)。

文档部署使用根目录的 `wrangler.docs.jsonc`，只托管 `docs/.vitepress/dist`，Worker 名称为 `canary-mcp-docs`，域名为 `https://docs.canarymcp.boomdee.dpdns.org`。它与应用的 `wrangler.jsonc`、Worker、D1、R2、OAuth 和生产部署流程完全分离；不要用文档配置部署应用。`Deploy Documentation Worker` workflow 需要标准的 `CLOUDFLARE_API_TOKEN` Secret 和 `CLOUDFLARE_ACCOUNT_ID` Repository variable；缺少任一项时仍完成构建，但会明确跳过部署。

## 验证与待补项目

项目使用 Node.js 22.12+（Vitest 5 要求）。CI / 本地可验证依赖审计、Worker 类型检查、测试、dry-run、D1 本地 migration 与 VitePress 静态构建。Android CI 在独立 App 仓库运行。单元测试不证明生产 Cloudflare 集成，也不替代真机权限首次授权/拒绝/撤销、不同 MCP 客户端握手和 Webhook 接收方验证测试。

Android 源码与 APK 历史已迁至 [CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android)。本仓库的 `v0.3.0` Worker 代码 tag 于 2026-12-13 发布；Android `v0.2.0`、`v0.2.1` 与 `v0.3.0` Release 历史已迁至新仓库。真机验证及正式隐私/分发审查仍以各版本说明为准。

## Release 记录

Worker 最新代码 tag 为 `v0.3.0`（2026-12-13）。Android APK 下载与历史 Release 位于 [CanaryMCP-Android Releases](https://github.com/BOOMDEE/CanaryMCP-Android/releases)；本仓库旧 Release 页面已转为草稿，不再公开提供 APK。
