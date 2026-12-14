# 贡献指南 / Contributing

欢迎为 CanaryMCP Worker/D1 与 Remote MCP 服务提交问题、文档改进或代码贡献。Android App 位于独立仓库；本仓库包含服务端与 VitePress 双语文档。功能边界与安全要求以 `AGENTS.md`、`SECURITY.md` 和 `DATA-PRIVACY.md` 为准。

## 提交前

1. 阅读 [`README.md`](README.md)、[`AGENTS.md`](AGENTS.md)、[`DATA-PRIVACY.md`](DATA-PRIVACY.md) 和 [`SECURITY.md`](SECURITY.md)。
2. 对权限、数据格式、数据库 schema、MCP 工具、外发行为或安全边界的重大改动，先说明用户影响、威胁模型和迁移方案。
3. 不要把尚未实现或未经验证的计划描述为现有能力；涉及安全或隐私的外部限制应标为已知边界。

## 开发与验证

需要 Node.js 22.12+ 与 npm。Android 应用源码在 [CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android)，其构建检查不属于本仓库 CI。常用 Worker 检查：

```bash
npm ci
npm audit --audit-level=moderate
npm run typecheck
npm test
npm run docs:build
CI=1 npm run db:local
npx wrangler deploy --dry-run
```

Android 源码与 APK 发布位于 [CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android)。本仓库不再生成或提供 Android APK 下载。


## Pull Request 与提交

Pull Request 应说明问题、改动摘要、验证命令与结果、文档/数据兼容影响，以及未完成的检查。若未运行某项测试，应解释原因，不要标记为通过。Commit 标题使用英文 Conventional Commit 格式，例如 `feat: add webhook delivery limits` 或 `fix: remove stale precise location snapshot`。

## 行为准则

所有参与者均须遵守 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)。
