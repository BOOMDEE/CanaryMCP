# CanaryMCP 变更记录 / Changelog
## [Unreleased] — Repository split

### 仓库调整 / Repository changes
- 将 Android 源码按 `Android/` 子目录历史拆分至 [`BOOMDEE/CanaryMCP-Android`](https://github.com/BOOMDEE/CanaryMCP-Android)，保留 `v0.2.0`、`v0.2.1`、`v0.3.0` Android 历史标签。
- 将历史 APK Release 与原始 APK 附件迁至新仓库；此 Worker 仓库不再包含 Android 源码或提供 APK 下载，旧 Release 记录转为草稿。
- Remove Android build jobs from this repository's CI; Android CI now runs in the standalone app repository.


重要变化按版本与发布日期记录。`0.2.0` 于 2026-11-14 发布，`0.2.1` 已发布；Worker/MCP `0.4.5` 于 2026-12-27 部署。Android `0.4.5`（versionCode `6`）已于 2026-12-27 发布为 [GitHub Release](https://github.com/BOOMDEE/CanaryMCP-Android/releases/tag/v0.4.5)。

## [0.4.5] — 2026-12-27

### Worker/MCP

- 将 npm 包与 MCP 初始化响应的服务版本更新为 `0.4.5`；生产 Worker 已部署。
- 生产 D1 已应用截图资产迁移 `0014_screen_capture_assets.sql`，截图使用私有 R2 绑定。

### Android v0.4.5 Release

- 版本号设为 `0.4.5` / versionCode `6`；加入私有 R2 截图 URI 与受本机审批模式控制的点按/手势操作。
- APK 已通过 clean signed release build 与签名验收，并已发布到 [GitHub Releases](https://github.com/BOOMDEE/CanaryMCP-Android/releases/tag/v0.4.5)；SHA-256 为 `976f092e4ddf54936162d12dc370eb00d26402ca30023cce327df6cc19aacfee`。

## [Unreleased]

### 新增 / Added

- 新设备配对改为 Worker 配对密钥，不再要求 GitHub PAT 或 GitHub 账号绑定；DeviceID 使用六位 RFC 4648 Base32 字符（`A–Z`、`2–7`），Android 可生成新 ID，已配对设备可向 Worker 轮换。
- ChatGPT OAuth 提供待批准请求 inbox：Android 显示来源域名、六位数字一次性码和到期时间，并为每个请求提供明确的批准/拒绝操作。浏览器轮询能识别拒绝状态；轮换 DeviceID 会取消该设备所有未完成的 OAuth 会话。
- 自托管 Worker 可通过可选 `WHITELIST` Worker Secret 限制允许配对的 DeviceID；支持逗号、空格或分号分隔，未设置时不启用白名单，配置格式无效时拒绝配对。
- 新增 D1 migration `0011_device_ids_and_pairing_codes.sql` 与 `0012_oauth_device_requests.sql`；后者保存请求码密文、拒绝状态和 inbox 限流计数。更新 Android 配对/inbox 界面及中英文文档站。

### 安全与隐私 / Security and privacy

- OAuth 批准码以 `PAIRING_SECRET` 派生的 SHA-256 哈希和 AES-GCM 加密密文保存；仅认证设备可读取该设备的未过期请求。批准或拒绝后清除码哈希/密文，并按设备每分钟限流 inbox 读取。DeviceID 冲突时拒绝轮换，轮换 ID 与清除该设备未完成授权在同一 D1 batch 中执行。

### 候选验证 / Candidate checks

- Worker：`npm test` 通过（60 项），`npm run typecheck`、`npm run docs:build` 与 `git diff --check` 均通过；测试加载 D1 migration `0001`–`0012`。
- 独立 Android 仓库：`assembleDebug` 成功；`testDebugUnitTest` 任务为 `NO-SOURCE`（当前仓库没有 Android 单元测试源）。ARM64 验证环境通过临时 QEMU AAPT2 override 完成；本轮未构建 Release APK 或在实体设备安装验证。

## [0.3.0] — 2026-12-13

### 新增 / Added

- 将 Android APK 的 GitHub Device Flow 改为粘贴 GitHub PAT 验证：Worker 仅调用 GitHub `/user` 并将数值账号 ID 绑定到设备，不设全局用户白名单；Remote MCP OAuth 保持独立，并只授权相同账号的设备。
- MCP PAT 签发同时要求当前设备写令牌与匹配的设备 ID，避免只凭公开设备 ID 换取 MCP token。
- 保留 Worker GitHub Device Flow 兼容接口；Android 配对及 MCP token 签发改用 PAT，PAT 不写入 D1 或返回给 App/MCP。
- 将设备写 token 与 MCP token 分离；Android GitHub 登录产生的 MCP token 有效 30 天且每设备只保留一个有效值，重新登录会轮换该旧 token。旧设备须 GitHub 认领并轮换写 token 后才能恢复云端访问。
- 新增 ChatGPT 自定义 MCP 所需的 OAuth 2.0 元数据、动态客户端注册、Authorization Code + S256 PKCE；授权码一次性消费并绑定注册回调、state、challenge、GitHub 数值账号 ID 与明确设备 ID。OAuth 另发放 30 天、限定 MCP resource 的令牌，不轮换旧版令牌，并要求用户在已配对设备批准会话；OAuth GitHub 账号必须与该设备 owner 相同。
- 新增受限手机文件读取/写入、系统相机预览和 Rhino JavaScript 执行 MCP 动作；文件每次用系统选择器由用户选取，文件路径不接受为远程参数，读取最多 12 KiB、写入最多 4,000 UTF-8 字节；相机只回传最多 20 KiB 的压缩预览。
- 新增本机“始终审批”（默认）与“自动允许（包括高风险操作）”模式；自动允许只跳过 App 内逐次确认，不能远程修改，也不能绕过独立权限开关、Android 文件选择器、系统相机交互或权限检查。

### 安全与隐私 / Security and privacy

- `/mcp` 仅接受签发给该确切资源的有效 OAuth 令牌；旧版非 OAuth MCP 令牌不能调用 MCP 工具。Android 的 `/v1/...` 配对与设备数据接口认证不变。
- 关闭旧 `/v1/pair` 入口；GitHub 登录启动按 IP 哈希计数限流，轮询遵守 GitHub Device Flow 间隔，会话中的 device code 以 AES-GCM 加密保存并一次性消费。
- GitHub Device Flow 与用户资料请求不跟随上游重定向，兼容 Cloudflare Workers Fetch 运行时。
- D1 增加 GitHub 身份、Device Flow 会话、登录限流和 MCP token 哈希 migration；新增 `0009_oauth_codes_github_user.sql` 将 OAuth 授权码绑定到 GitHub 数值用户 ID，迁移前尚未兑换的授权码需重新发起登录；旧未绑定设备只保留自撤销能力。
- Remote MCP OAuth 需要 GitHub OAuth App 启用 Device Flow，并设置 `CANARYMCP_GITHUB_OAUTH_CLIENT_ID`；Worker 不再要求配置全局 GitHub 用户白名单。
- D1 migration `0010_extended_device_actions.sql` 扩展设备动作白名单；动作请求/结果仍由 Worker 严格校验并限制在 32 KiB JSON 内。JavaScript 仅使用 Rhino 安全上下文，限制输入、指令数、运行时间和输出；不暴露 Java/Android、文件、网络或原生桥接，但没有独立硬内存配额。

### 候选验证 / Candidate checks

- Worker 测试通过（57 项）、TypeScript 类型检查通过、VitePress 中英文文档构建通过；D1 migration `0001`–`0010` 在临时本地数据库应用成功。
- Android Debug 与签名 Release 构建成功；Release APK 的版本为 `0.3.0` / versionCode `4`，签名与 `v0.2.1` 使用同一 RSA-4096 证书、采用 APK Signature Scheme v2，并通过 zip 对齐检查。未在真实设备测试文件选择器、相机、短信/屏幕动作、审批切换或 Rhino 运行，也未部署 Worker/D1。

### 发布记录 / Release details

- Android `versionName` / `versionCode` 为 `0.3.0` / `4`；GitHub tag `v0.3.0` 指向提交 `96b272c`。
- 增加从 `CANARYMCP_RELEASE_*` 环境变量读取本地签名配置的能力；签名密钥与口令不进入仓库，未配置时 Release 构建仍为未签名。
- 已公开发布签名 Android APK：7,480,228 bytes，SHA-256 `d60ade2bafa486004e7b137d7aa8264c499166777ed4d501d4ba7c72e4354da7`；密钥库保存在仓库外，不作为公开附件。

### 发布后仍需维护者处理 / Post-release follow-up

- 依照 `PRE-RELEASE-CHECKLIST.md`，后续仍需配置可用的支持与私密安全报告渠道、正式隐私/数据处理说明，并完成真机撤权/离线流程及新增动作与审批/代码资源占用测试、生产 Worker/D1/MCP 集成、Webhook 收件端验签、分布式登录滥用的 Cloudflare 边缘防护，以及无障碍分发政策审查。

## [0.2.0] — 2026-11-14

### 新增 / Added

- 扩展 Android 设备上下文类别至七项：电量、位置、使用情况、一次性无障碍快照、设备摘要、网络状态和粗粒度存储健康。
- 新增逐项默认关闭的授权开关、手动同步、类别删除、删除全部快照和整台设备撤销。
- 新增 Remote MCP 工具 `get_device_status`、`get_webhook_status`、`get_webhook_delivery_history` 与 `send_webhook_message`；上下文读取要求一次指定一个类别。
- 新增设备所有者配置的单一 HTTPS Webhook 目标、AES-GCM 密文保存、可选 HMAC-SHA256 签名、按设备限流及最小化投递审计。
- 新增 VitePress 中英文文档站，含快速开始、Android 权限、MCP、Webhook、API、安全与运维指南，启用本地搜索。
- 为 Cloudflare 部署配置独立的配对与 Webhook 加密 Worker secrets。

### 安全与隐私 / Security and privacy

- 对七类 context payload 加入字段白名单、类型/数量限制；拒绝额外字段和超出范围的值。
- REST/MCP 输出 D1 记录前再次运行同一 schema 校验；旧版不合规 payload fail closed，不返回给客户端，按原有过期时间清理。
- 在 Android 客户端和 Worker 两侧校验 Webhook HTTPS 目标策略；Webhook MCP 工具不接受 AI 目标 URL，只有用户明确要求时才应调用。
- 回查服务端 Webhook 状态；遮蔽本地目标 URL；复制 MCP bearer token 后 1 分钟尝试清理剪贴板。
- 串行化同步、类别删除、全删与撤销；类别删除会在发请求前检查最新授权，避免旧删除覆盖更新同步。
- 配对密钥少于 32 字符时拒绝；CI 加入 npm audit、VitePress 构建和本地 D1 migration 检查。
- 更新 Vite/Vitest 并锁定依赖；新增对各类别 schema、Webhook 配置、消息与密码学路径的单元测试。

### 候选已验证 / Candidate checks

- Worker TypeScript 类型检查通过；单元测试通过；`npm audit --audit-level=moderate` 为零漏洞。
- D1 migration 在本地执行成功；双窗口限流 SQL 在 Wrangler/Miniflare D1 中实测前 5 次预留成功、第 6 次未增加任一窗口计数，并清理测试行；`wrangler deploy --dry-run` 通过。
- VitePress 中英文构建通过；本地 D1 migration 和 Wrangler dry-run 通过。Android Debug 构建因工作区缺少 Java 编译器与 Android SDK 未能执行；没有生成 APK。

### 发布前待维护者处理 / Maintainer release blockers

- 在真实 Cloudflare 账号完成生产或 staging D1 migration/Worker/MCP 集成测试；应用内登录启动已按 IP 限流，但仍需 Cloudflare 边缘规则覆盖分布式滥用。
- 按可信公网服务完成 Webhook 接收/签名测试。应用自身未实现 DNS pinning；不要附加自定义出站代理或私网 VPC 绑定，除非另行完成 SSRF 审查。
- Android 真机测试授权、系统设置撤权、离线删除、恢复与设备撤销；确认无障碍服务的真实用途满足目标分发渠道政策。
- 配置正式隐私/跨境数据说明、支持方式、私密安全报告渠道和签名/密钥轮换方案。
- Android Release APK 尚未签名。拟议 Release 仅可先附源码归档；附件、tag、完整 notes 要先审阅并得到确认。
