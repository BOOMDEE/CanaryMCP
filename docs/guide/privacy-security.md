# 隐私与安全

此页说明仓库当前代码设计，不是独立安全审计、正式隐私政策、法律意见或生产部署认证。维护者发布之前还需完成真机权限撤销测试、生产 Cloudflare 集成测试、正式隐私/跨境说明、私密漏洞报告渠道、支持渠道与无障碍服务分发规则核验。

## 数据如何流动

Android 配对请求只携带六位 Base32 DeviceID 和设备标签；不需要 GitHub PAT、GitHub 账号绑定或用户输入的固定配对密钥。`PAIRING_SECRET` 至少 32 字符且只配置在 Worker，用于 OAuth 一次性码哈希/加密和配对限流；不会发送给 Android。ChatGPT OAuth 在浏览器收集 DeviceID，手机 inbox 展示来源与六位一次性码并要求用户明确批准或拒绝。批准码十分钟过期、只可使用一次。自托管 Worker 可用 `WHITELIST` 限定允许的 DeviceID；未设置时配对接口对可访问 Worker 的任何人开放注册，公开部署建议启用白名单。上下文由用户在 Android 内逐类开启并手动同步 → Worker 用设备写令牌授权上传 → D1 每设备每类仅保存最新一份、最多七天 → REST/MCP 输出前按当前 schema 再验证。设备写令牌与 `/mcp` 的资源绑定 OAuth token 分离；MCP token 只能由标准 OAuth 流程签发。手机动作执行受 App 独立开关、系统权限和本机审批模式控制；默认逐次审批，自动允许只能在手机本机开启，且不能绕过 Android 权限、文件选择器或相机界面。关闭类别会发起删除；撤销设备会删除关联记录。离线删除无法保证立即完成。

配对时 App 通过 HTTPS 只向 Worker 发送 DeviceID 与设备标签，不发送 `PAIRING_SECRET`。该 secret 仅由 Worker 使用；`POST /v1/pair` 没有用户密钥认证。DeviceID 是六位 `A–Z`、`2–7` 字符，可在 App 随机更换，Worker 保证唯一。已配置 `WHITELIST` 时，不在名单内的 ID 会被拒绝；未配置时任何能访问 Worker 的人都可注册设备。普通本地调试 API 可使用 Android 模拟器本机 HTTP 地址；生产 Worker 地址始终使用 HTTPS。公开部署应启用白名单。

## 远程手机动作

MCP 令牌可排队有限的屏幕、短信、文件、相机和内联 JavaScript 动作；文件读取仅能访问用户每次通过 Android 系统选择器选定的单个文本文件，不接受任意路径或目录浏览；代码只执行 MCP 请求内联脚本，不能执行手机文件里的代码，也不能远程修改本机策略。Android 先检查 App 独立开关和系统要求，再按手机本机审批模式执行。默认“始终审批”会逐次显示动作详情；“自动允许（包括高风险操作）”跳过已授权动作的 App 内确认，但不绕过 Android 权限、系统文件选择器或相机界面。拒绝、撤权或请求过期不会执行。

动作排队需设备联网。远程屏幕开关开启且无障碍服务已由用户在系统设置启用时，服务每 1.5 秒轮询屏幕/短信动作；文件、相机和代码动作由前台 App 轮询，若无障碍服务未接管，短信动作也由前台 App 轮询。后台或离线时请求两分钟后过期。

文件读取每次由用户在 Android 系统选择器中选单个文本文件，最多回传 12 KiB；写入最多 4,000 UTF-8 字节，用户仍须选择“另存为”位置。相机只在系统相机界面拍摄，并返回最多 20 KiB 的压缩 JPEG 预览。JavaScript 只运行 MCP 请求内最多 4,000 UTF-8 字节脚本，限制 100,000 条指令、2 秒和 4,000 字节输出，不提供 Java/Android、文件、网络或原生桥接；Rhino 没有独立硬内存配额，只运行可信请求。

Worker 的 D1 动作表暂存 JSON 请求参数和结果（可能含短信正文/号码、屏幕文字、所选文件内容、待写入文本、相机预览及 JavaScript 代码/输出），没有应用层加密：待处理参数在完成/拒绝后清空，未处理请求两分钟到期；结果可被 MCP 原子读取一次，之后请求行被删除。未读取的结果正文由每五分钟 Cron 在完成满十分钟后清除（实际约 10–15 分钟）；状态行 24 小时后清理。设备撤销会级联清除动作队列。

读取短信要求 `READ_SMS` 和默认短信角色，读取最多 20 条；短信发送需 `SEND_SMS`。默认“始终审批”时，手机会在发送前显示完整号码/正文；自动允许时会跳过 App 内确认，但独立开关和系统权限仍须满足。Android 将 `READ_SMS` 列为 hard-restricted，安装器可能无法授予；默认短信角色还要求系统认可 App 组件。CanaryMCP 不是完整短信/MMS 客户端，角色申请前会披露该限制。Android 默认短信应用规则见[官方 Telephony 文档](https://developer.android.com/reference/android/provider/Telephony)与 [RoleManager](https://developer.android.com/reference/android/app/role/RoleManager)；[Google Play SMS 政策](https://support.google.com/googleplay/android-developer/answer/10208820)只允许符合条件且属于核心功能的用途，并要求申报，因此商店资格尚未确定。

远程屏幕读取是辅助功能服务能力，读取的是无障碍节点树而不是截图；敏感文字过滤不能覆盖所有 App。Android 只会在用户明确启用无障碍服务后绑定；手势声明 `canPerformGestures` 是系统要求，见 [AccessibilityService](https://developer.android.com/reference/android/accessibilityservice/AccessibilityService)。应用未标记为无障碍工具；Google Play 对一般助手/自动化用途的[Accessibility API 政策](https://support.google.com/googleplay/android-developer/answer/10964491)要求显著披露并取得肯定同意，且限制自主规划/执行动作。默认逐次审批与本机可选的自动允许都是产品行为，不代表商店审核已通过。

## 默认拒绝与类别范围

| 类别 | 可能敏感点 | 保护措施 |
| --- | --- | --- |
| 电量 | 可推断设备状态 | 独立开关，仅手动同步；只留最新值。 |
| 位置 | 位置具有高度敏感性 | 精确/大致分开；大致经纬度网格化；关闭精确模式会请求删除旧快照，替代的大致快照仅在手动同步后上传；无后台位置/轨迹。 |
| 使用情况 | 包名可透露兴趣、健康或工作习惯 | 特殊设置授权 + App 开关；最近 24 小时最多 15 个活跃 app。 |
| 无障碍快照 | 可包含屏幕中几乎任何可见文本 | 一次性武装、两分钟超时、限节点/文本量；跳过密码/可编辑节点及其子节点文本；仍可能包含敏感数据，商店政策风险未解除。 |
| 设备摘要 | 厂商型号与语言/时区会构成画像线索 | 不读取 IMEI、Android ID、序列号或广告 ID。 |
| 网络状态 | 可推断网络可用性及计费情况 | 只上传 transport/validated/metered；不收集 SSID、IP、MAC、DNS 或路径。 |
| 存储空间 | 暴露设备剩余空间 | 按 64 MiB 粗略取整；不读任何目录/文件。 |

所有上下文类别默认关闭。Android 仅在明确的同步操作中读取/上传上下文，不存在常驻后台上下文采集或定时上传；远程屏幕轮询仅在独立开关和系统无障碍服务均开启时进行，轮询本身不读取屏幕。

## 存储、访问与删除

- 每台设备有六位 Base32 public DeviceID、设备标签和随机内部 ID。设备写令牌与通过标准 OAuth 签发的 Remote MCP token 分离；D1 只存 token 哈希，Android Keystore 加密保存设备凭证。`/mcp` 仅接受未过期、resource 精确匹配的 OAuth token；GitHub 登录已停用。DeviceID 轮换会原子更新 ID 并删除该设备全部未完成 OAuth session，以阻止旧 ID 的待批准或已批准未兑换请求继续使用。
- D1 `context_latest` 主键为 `(device_id, category)`，新值覆盖旧值；API/MCP 七天后不返回，Cron 每日清理过期快照。
- Webhook URL/签名密钥使用 `WEBHOOK_ENCRYPTION_KEY` 做 AES-GCM 加密，关联认证数据包含配置版本和 device ID；密文不由 REST/MCP 返回。
- Webhook audit 仅记录随机 ID、时间、状态码与成功位，不记录正文、URL、secret 或 response body；30 天后每日清理。
- App 可以删除一类、删除全部快照、删除 Webhook 配置/投递历史或撤销设备。Worker 错误响应不会回显机密；上线后仍应复核 Cloudflare 平台日志与权限设置。

## MCP 与外发边界

MCP 可读取配对设备上下文并排队受限手机动作；没有任意 SQL、跨设备读取、上下文写入或由 AI 指定 Webhook URL 的工具。手机动作需独立授权，并按本机模式逐次审批或自动允许；自动允许不能绕过系统权限、文件选择器或相机界面。Webhook 发送是另一种外发副作用：App 默认关闭；设备所有者必须手动设置 HTTPS 目的地并显式启用。MCP 工具只接受短 `title`/`message`，要求 AI 仅在用户明确提出发送请求时调用，不添加上下文或凭证。服务器配置 8 秒超时、手动重定向、每设备每分钟 5 次/每小时 20 次的原子限额，且只回传上游 HTTP 状态。

自定义 Webhook DNS 名称可能由目的地所有者更改解析。应用层目前没有 DNS pinning；目的地语法检查不能证明接收方身份，也不能替用户审计目的地。当前 Wrangler 配置没有 VPC 私网绑定。Cloudflare [Workers 安全模型](https://developers.cloudflare.com/workers/reference/security-model/)说明普通出站 HTTP 由平台代理限制在公网服务或 Worker 自身源站；访问私网服务需要显式的 [VPC Service 绑定](https://developers.cloudflare.com/workers-vpc/configuration/vpc-services/)，CanaryMCP 不支持这类绑定。仍应只配置可信的公网 HTTPS 服务；添加自定义代理或 VPC 绑定前必须另行做 SSRF 威胁评估。端点 URL 常含长期 bearer credential，需视同密码。

`PAIRING_SECRET` 是 Worker 端配置（至少 32 字符，推荐独立随机 32 字节 base64url），不是用户共享的客户端密钥。Android 配对不发送它；`POST /v1/pair` 只接受 `deviceId` 与 `label`，且由速率限制和可选 `WHITELIST` 约束。未设置白名单时，配对对任何可访问 Worker 的人开放注册。DeviceID 为唯一的六位 Base32 字符，可由手机端轮换；未完成 OAuth session 会随轮换清除。六位数字批准码使用 `PAIRING_SECRET` 派生 SHA-256 哈希保存，十分钟到期、一次性消费，并按设备限流。白名单格式错误时 Worker fail closed；生产仍应配置 Cloudflare WAF/rate limiting 并监控异常流量。

## 密钥配置与轮换

新 ChatGPT 手机批准 OAuth 生产部署需要 Worker Secret `PAIRING_SECRET`（至少 32 字符），另有 Webhook 时需要 `WEBHOOK_ENCRYPTION_KEY`。新配对与手机批准不需要 GitHub OAuth Client ID、GitHub PAT 或 VoidID 登录；旧 GitHub PAT/Device Flow 登录和签发路由返回 410。唯有 `/v1/auth/github/reauth` 作为可选 VoidNexus 身份链接入口保留，不参与新流程。部署中的 `CANARYMCP_GITHUB_OAUTH_CLIENT_ID` 是兼容性可选值：若提供给 Actions workflow，会写入部署配置；Wrangler `keep_vars: false` 维持主线行为，不隐式保留 dashboard-only 变量。自托管可另设 Worker Secret `WHITELIST`，内容为逗号、空格或分号分隔的六位 Base32 DeviceID；公开部署建议设置。不要把真实密钥放在源码、`wrangler.jsonc`、截图、Issue 或提交里。

更换根加密 key 后，原密文不能直接解密。先在 App 删除所有已配置 Webhook，再更新 Worker secret 并重新配置；不要直接替换 key 后假设旧配置仍可用。读写令牌丢失时应撤销/重新配对，而不是写明文数据库。

## 安全报告

`SECURITY.md` 当前说明尚未配置私密报告渠道，也没有承诺响应时限。不要在公开 Issue 发布漏洞利用、凭证或用户信息。上线前维护者应启用 GitHub Private Vulnerability Reporting 或提供专用私密邮箱，并更新该文件。

进一步阅读：[项目数据与权限说明](https://github.com/BOOMDEE/CanaryMCP/blob/main/DATA-PRIVACY.md)、[安全政策](https://github.com/BOOMDEE/CanaryMCP/blob/main/SECURITY.md)、[Webhook 设计说明](/guide/webhooks)、[Cloudflare secrets 官方指南](https://developers.cloudflare.com/workers/configuration/secrets/)。
