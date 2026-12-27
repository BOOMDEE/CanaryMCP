---
layout: home
title: CanaryMCP
titleTemplate: Android 手机能力的 Remote MCP
description: 设备上下文手动同步；手机动作默认逐次审批，支持本机自动允许模式
hero:
  name: CanaryMCP
  text: 把你的 Android 上下文安全地带到 MCP
  tagline: 上下文手动同步；屏幕、短信、文件、相机与代码分开授权；审批方式由手机本机控制。
  actions:
    - theme: brand
      text: 快速开始
      link: /guide/quickstart
    - theme: alt
      text: 查看 API
      link: /guide/api-reference
    - theme: alt
      text: GitHub
      link: https://github.com/BOOMDEE/CanaryMCP
features:
  - title: 手动、分类型同步
    details: 电量、位置、使用情况、无障碍快照、设备、网络和存储默认关闭，由 App 的同步按钮触发。
  - title: Remote MCP 工具
    details: 读取设备快照并排队受限手机动作；默认逐次审批，自动允许只能在手机本机开启。
  - title: 明确的安全边界
    details: 无后台上下文采集或定时上传；远程屏幕只轮询、不自动读取，短信与屏幕动作分别授权；快照最多保留七天。
---

## 先了解项目

CanaryMCP 将 **Android 设备上下文** 与 **Cloudflare Remote MCP** 连接起来。七类上下文默认关闭，用户手动触发同步；屏幕、短信、文件、相机和代码动作另设独立开关。手机动作默认逐次审批；本机可切换自动允许，系统权限、文件选择器与相机界面仍须用户操作。

::: tip 仓库拆分
Worker/MCP 当前运行时与 npm 包版本为 `0.4.5`。Android 源码与 APK Release 已迁至 [CanaryMCP-Android](https://github.com/BOOMDEE/CanaryMCP-Android)；旧 APK Release 历史已迁移到新仓库的 Releases 页面。
:::


## 这个项目能做什么

- 在 App 中分别开启电量、位置、使用情况、一次性无障碍快照、设备摘要、网络状态和存储空间快照。
- 在 Cloudflare Worker 上运行 Streamable HTTP MCP 服务；AI 客户端可读取配对设备快照，并排队受限屏幕、短信、文件、相机和代码动作；本机审批模式由手机控制，Remote MCP 不能修改。
- 由设备所有者在 Android App 中设置单个 HTTPS Webhook 目标，并显式启用后，MCP 客户端才可在用户明确要求时向该目标发送短文本。
- 删除单类或全部云端快照、停用并删除 Webhook、撤销整个设备；快照的可读期限为七天。
- 通过 VitePress 提供中文和英文指南、本地搜索、API 参考与安全说明。

## 设计边界

CanaryMCP 不做后台上下文定时同步、位置轨迹、通讯录/通知读取、设备唯一标识采集、任意 SQL 或跨设备查询。启用远程屏幕能力时无障碍服务每 1.5 秒轮询 Worker，但不会自行读取或操作。手机默认逐次审批；用户也可在手机启用自动允许（包括高风险操作），跳过 App 内逐次确认，但不能绕过系统权限、文件选择器或相机交互。Webhook 工具不接受 AI 提供的 URL，也不随消息附带任何设备上下文。

## 快速入口

- [快速开始](/guide/quickstart)：本地 Worker、Android 配对和首次同步。
- [Android App](/guide/android-app)：七类数据、系统权限与权限撤销。
- [MCP 客户端](/guide/mcp-client)：远程服务器连接示例和可用工具。
- [Webhook 消息](/guide/webhooks)：目的地设置、签名、限流和消息格式。
- [API 参考](/guide/api-reference)：路由、令牌权限、请求示例和错误码。
- [隐私与安全](/guide/privacy-security)：数据流、保留期限、威胁边界。
- [部署、开发与发布](/guide/operations)：Cloudflare 配置、VitePress、测试及尚未完成的检查。

## 项目状态

Worker/MCP 当前版本为 `0.4.5`（2026-12-27 部署）。Android `v0.4.5`（versionCode `6`）已作为[签名 GitHub Release](https://github.com/BOOMDEE/CanaryMCP-Android/releases/tag/v0.4.5)发布；`v0.2.0`、`v0.2.1` 与 `v0.3.0` 历史 Release 已迁至 [CanaryMCP-Android Releases](https://github.com/BOOMDEE/CanaryMCP-Android/releases)，本仓库不再提供 APK 下载。

## 官方资料

- [VitePress 入门与安装](https://vitepress.dev/guide/getting-started)、[多语言配置](https://vitepress.dev/guide/i18n) 和[本地搜索](https://vitepress.dev/reference/default-theme-search)
- [Cloudflare Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/) 与 [D1 migrations](https://developers.cloudflare.com/workers/wrangler/commands/d1/)
- [Android 网络状态读取指南](https://developer.android.com/develop/connectivity/network-ops/reading-network-state)
