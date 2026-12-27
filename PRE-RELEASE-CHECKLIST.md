# 公开发布前检查清单

在发布版本或启动面向用户的服务前，逐项确认：

- README、数据隐私说明准确反映实际功能、保存时间、撤回方式和限制。
- 已补齐 `CODE_OF_CONDUCT.md` 中可用的私人报告联系方式。
- 已补齐 `SECURITY.md` 中实际可用的私密漏洞报告渠道。
- 已确认 `SUPPORT.md` 支持渠道和响应预期。
- 已准备正式隐私政策、数据处理/跨境说明，并审查目标地区法律要求。
- 已确认 Android 无障碍服务的产品适用性与应用商店政策；不合规时从发行包移除该能力。
- 已完成 Android 真机权限首次允许、部分允许、拒绝、设置撤权、离线和重启测试。
- 已完成 Cloudflare staging/production D1 migration、Worker 部署、MCP 握手和设备隔离集成验证。
- 已在真实部署环境验收 MCP OAuth 边界：未授权客户端可读取公开的 OAuth 发现和资源元数据，但在无令牌、伪造或无效令牌、过期/撤销令牌及非 OAuth 令牌下，不能通过 `tools/call` 调用受保护工具；有效 OAuth 令牌须能调用合适的只读工具。仅 `initialize` 或 `tools/list` 成功不足以通过验收。
- 已设置最小权限 Cloudflare API Token；生产配对密钥仅保存在 Secret 管理器中并有轮换方案。
- 已在 Cloudflare 等边缘层对 `/v1/pair` 配置失败尝试限流和监控；应用本身当前没有配对失败速率限制。
- 已只配置可信的公网 HTTPS Webhook 目标；未添加自定义出站代理或 VPC 私网绑定，除非另行完成 SSRF 审查。
- 已使用真实接收端验证 HMAC-SHA256 原始请求体签名、重定向拒绝、超时、失败响应与每分钟/每小时限额。
- 已检查拟发布文件无密钥、令牌、个人信息、内部备注、生产数据或不应公开的内容。
- 已检查第三方依赖、开源许可、依赖漏洞与签名流程；Release APK 已由维护者签名（如需发布 APK）。
- 已确认公开仓库、版本/tag、完整 Release notes 和精确附件列表，并在公开发布前得到明确审阅确认。

Worker/MCP `0.4.5` 已于 2026-12-27 部署；生产 D1 迁移 `0014_screen_capture_assets.sql` 已应用，截图资产使用私有 R2 绑定。Android `0.4.5`（versionCode `6`）已于 2026-12-27 发布为 [GitHub Release](https://github.com/BOOMDEE/CanaryMCP-Android/releases/tag/v0.4.5)。真机端到端授权/撤权测试、私密报告渠道、正式隐私政策和其余清单项仍未完成；签名和 CI 不能替代这些检查。Debug APK 不可作为正式附件。
