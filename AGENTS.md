# CanaryMCP — Agent 工作约定

## 项目目标

- 本仓库维护 Cloudflare Worker、D1 与 Remote MCP 服务；Android 配套应用源码和 APK Release 位于 [BOOMDEE/CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android)。
- Worker 源码在 `src/`，D1 migrations 在 `migrations/`，双语 VitePress 文档在 `docs/`。
- 保持最小数据范围、明确授权时机、短期保留与跨设备隔离。

## 隐私与安全

- 不得加入未明确授权的数据类别、后台位置/轨迹、通讯录/通知、设备唯一标识、任意 SQL 工具或跨设备读取。
- 令牌只以散列形式存于 D1；不得记录或提交真实凭证、令牌、个人数据、生产 D1 数据或本机配置。
- Worker 对载荷做类别、大小、时间校验；仅用 D1 prepared statements；MCP 只暴露有界工具；响应不得缓存。
- Cloudflare/GitHub 凭证只能通过对应 Secret 管理；示例配置必须使用明显占位值。

## 工程约定

- 修改功能时补充测试、使用说明和变更记录；不能执行的检查必须明确标注。
- 文档准确区分已实现、已验证、未验证和计划内容；不虚报生产部署或集成验证。
- 保持项目名 `CanaryMCP`、Apache-2.0 标识和仓库既有许可约定。

## 公开与发布

- 维护者已明确允许在目标公开仓库内直接提交和推送实现，无需本次再行确认。
- 发布版本或配置真实线上账号仍须按对应外部服务授权流程操作；不得把真实凭证放进提交。
- 公开发布前按 `PRE-RELEASE-CHECKLIST.md` 核对隐私/数据处理说明、支持与私密安全报告渠道、生产 Worker/D1/MCP 集成及附件。
