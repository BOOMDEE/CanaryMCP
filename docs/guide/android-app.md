# Android App

Android 端是用户控制的采集器，不会在后台自动扫描或定时上传。每类有独立开关；默认关闭。开启类别后，只有点按“同步已授权数据”才会读取并上传一份最新快照。

| 类别 | 内容 | 额外权限与边界 |
| --- | --- | --- |
| 电量状态 | 百分比、充电状态与采集时间 | 无运行时权限。 |
| 位置 | 最近已知坐标、精度、来源时间；大致模式按经纬度网格化 | Android 位置权限和独立类别开关。精确位置是单独选择；关闭精确位置或撤销精确权限时会请求删除旧快照；之后仅在手动同步时上传大致位置。不申请后台位置、不记录轨迹。 |
| 应用使用情况 | 最近 24 小时最多 15 个活跃应用的包名、前台毫秒数、最近使用时间 | 用户必须在 Android“使用情况访问”设置中授权；包名可能透露个人习惯。 |
| 无障碍树快照 | 一次窗口切换/内容变化后最多 100 个节点的类型、边界、有限文本/描述、应用包名 | 默认关闭；需系统启用服务、App 开关、每次手动“采集下一屏”。两分钟超时自动解除武装；跳过密码或可编辑节点及其子节点的文本，不执行手势。其他屏幕内容仍可能敏感，且分发政策可能不允许该用途。 |
| 设备摘要 | 厂商/型号、Android 版本、SDK、App 版本、语言、时区 | 不读取 IMEI、Android ID、广告 ID 或序列号。 |
| 网络状态 | 当前 transport（Wi‑Fi/蜂窝/以太网/无/其他）、Internet/validated 与计费状态 | 仅调用 `ConnectivityManager` 读取当下状态；不读取 SSID、IP、MAC、路由或浏览记录。Android 官方说明 `ConnectivityManager` / `NetworkCapabilities` 可用于读取当前网络快照：[网络状态指南](https://developer.android.com/develop/connectivity/network-ops/reading-network-state)。 |
| 存储空间 | 内部存储总量、可用量，向下按 64 MiB 取整，并标记是否低于 1 GiB | 此上下文类别不读取目录、文件名或文件内容；单独的选定文件动作见下表。 |

## 远程手机动作与本机审批

请求走 MCP → Worker/D1 → 手机，不是手动快照同步。手机需联网并已配对；每个请求两分钟后过期。权限开关与审批模式都只在手机生效，MCP/Worker 只能排队，不能更改本机策略。

| 能力 | App 授权 | 手机交互与边界 |
| --- | --- | --- |
| 远程屏幕读取 | 单独开关 + Android 无障碍服务 | “始终审批”逐次确认；读取当前活动窗口最多 100 个无障碍节点，不截取屏幕图像；过滤密码/可编辑节点及其子节点文字，其他屏幕文字仍可能敏感。结果发回配对 Worker/MCP。 |
| 远程屏幕操作 | 与读取分开的开关 + Android 无障碍服务 | 点按、滑动、返回、Home、输入文字；“始终审批”会显示动作、坐标或完整文本等待确认。密码字段不接受输入；手势可能中断当前触摸。 |
| 短信读取 | 单独开关 + 默认短信角色 + `READ_SMS` | “始终审批”逐次确认；最多返回 20 条，可按号码筛选；消息正文可能含验证码或私人信息，并会经 Worker 返回 MCP。 |
| 短信发送 | 单独开关 + `SEND_SMS` | “始终审批”会显示完整号码与正文等待确认；拒绝即不发送。运营商可能收费，长短信可能拆成多条；“已交给系统”不表示对方已收到。 |
| 文件读取 | 单独开关 | 每次由 Android 系统文件选择器让你选一个文本文件；最多返回 12 KiB。只读所选 URI，不申请全盘权限、不保存文件授权。 |
| 文件写入 | 单独开关 | 请求最多 4,000 UTF-8 字节文本、不能指定设备路径；Android“另存为”仍要求你选目标位置。自动允许时不会再显示 App 内逐次内容确认。 |
| 相机预览 | 单独开关 | 打开 Android 系统相机；须在系统界面拍摄，只返回最多 20 KiB 的压缩 JPEG 预览，不由 App 保存原图。 |
| JavaScript | 单独开关 | Rhino 本机沙箱只执行 MCP 请求内最多 4,000 UTF-8 字节脚本，限制 100,000 条指令、2 秒运行时间和 4,000 字节输出；不开放 Java/Android、文件、网络或原生桥接。没有独立硬内存配额，只运行可信请求。 |

审批模式默认是**始终审批**。选择**自动允许（包括高风险操作）**会跳过所有 App 内逐次确认，可在已开启的范围内自动读取屏幕/短信、发送短信、运行代码，以及在你通过 Android 系统文件选择器选定文件后读取或写入。系统文件选择器仍须你选择文件或目标，相机仍须你在系统界面拍摄；Android 权限与各项独立开关不会被绕过。此设置保存在手机本机，Worker/MCP 没有远程修改入口。

启用远程屏幕能力且系统无障碍服务已开启时，服务每 1.5 秒轮询一次 Worker；否则短信和新增文件/相机/代码动作由前台 App 轮询。离线或 App 未运行时请求会过期。结果只可由 MCP 读取一次，D1 在完成约 10–15 分钟后清除未读取的结果正文/屏幕文字，24 小时后清理请求记录；待处理内容最长随请求保留到过期清理。

`READ_SMS` 是 Android 的 hard-restricted 权限，安装器可能不允许授予；默认短信角色也可能因设备或 App 组件资格被系统拒绝。CanaryMCP 不是完整短信/MMS 客户端，申请前会说明这一点。Google Play 对 SMS 权限有核心功能和申报要求；无障碍自动化也受严格限制，当前实现不能据此视为可上架。参见 [Android 默认短信应用要求](https://developer.android.com/reference/android/provider/Telephony)、[RoleManager](https://developer.android.com/reference/android/app/role/RoleManager)、[READ_SMS 权限](https://developer.android.com/reference/android/Manifest.permission#READ_SMS)、[AccessibilityService](https://developer.android.com/reference/android/accessibilityservice/AccessibilityService)、[Google Play SMS 政策](https://support.google.com/googleplay/android-developer/answer/10208820) 与 [无障碍 API 政策](https://support.google.com/googleplay/android-developer/answer/10964491)。

## 权限撤销与删除

在 App 关闭类别会请求删除 Worker 上对应类别的快照。关闭精确位置会先请求删除旧精确快照，大致坐标需你再次手动同步才会上传。撤销位置、使用情况或无障碍系统权限后，App 返回前台时会关闭对应类别并请求删除旧快照；网络失败时服务端删除不能保证即时完成。按“删除所有快照”可请求删除全部云端上下文并清除本地待同步无障碍快照。撤销设备会删除该设备的上下文、令牌、Webhook 配置、投递历史与限流记录，并清除本地 Keystore 凭证。

设备每类只保留最新一份，不保存快照历史；API/MCP 在七天期限后不再返回快照，Worker 每日物理清理过期行。

## GitHub 双验证与令牌

新设备配对时，在隐藏的 PAT 输入框粘贴 GitHub PAT，并填写 Worker 配对密钥；Worker 会将 GitHub 返回的数值 User ID 绑定到该设备，不设全局账号白名单。建议创建仅含 `read:user` 的 classic PAT。App 通过 HTTPS 将 PAT 发给 Worker 核验，Worker 不把它写入 D1 或返回给 App；App 提交时清空输入框。只向你信任的 Worker 地址粘贴 PAT。MCP 不会随配对自动启用：在已配对设备卡片输入与设备相同 GitHub 账号的 PAT 后，App 还会使用当前设备写令牌完成双重校验，签发有效 30 天的 MCP token；每次重新签发会让此前的 MCP token 失效。设备令牌用于 Android 上传/删除和本机动作轮询，MCP 令牌仅用于 MCP 读取与排队动作；所有动作仍受手机本机独立开关、Android 权限及审批模式约束。默认“始终审批”会逐次确认；“自动允许（包括高风险操作）”可跳过 App 内确认，但不能由 Worker/MCP 远程切换，也不能绕过系统文件选择器或相机界面。Android Keystore 加密保存两种 token；D1 只保留各自哈希。旧版设备首次升级后云端访问会暂停；使用原设备令牌和 PAT 做 GitHub 认领，成功会立刻轮换旧写令牌。无法认领时可撤销旧设备后重新配对。此流程要求 Worker 地址为 HTTPS，即使 Debug 版本也不允许通过本地 HTTP Worker 发送 PAT；Remote MCP OAuth 使用独立授权流程，但同样要求 GitHub 账号与手机批准设备绑定的账号一致。

## 无障碍能力的重要风险

无障碍树可能读到屏幕上的验证码、私人通信、医疗/金融信息和其他敏感文字。即便节点文字有上限、密码字段被过滤、只采一屏，也无法保证其他应用不会把敏感内容放在普通节点里。不要在这些屏幕上触发快照。Android 将无障碍服务定位为辅助功能用途；公开分发前要确认目标平台规则和产品用途，维护者可以在发布构建前移除此能力。

## 源码、构建与 APK

Android 源码和签名 APK Release 位于独立仓库 [BOOMDEE/CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android)。本 Worker 仓库不再包含 Android 工程或提供 APK 下载。使用 JDK 17、Android SDK 35 构建：

```bash
git clone https://github.com/BOOMDEE/CanaryMCP-Android.git
cd CanaryMCP-Android
./gradlew assembleDebug
```

签名 Release 构建还需要本地配置签名环境变量；不要提交 keystore 或口令。Release APK 入口为[新仓库 Releases](https://github.com/BOOMDEE/CanaryMCP-Android/releases)。SMS/无障碍分发政策仍需按目标平台单独核验。
