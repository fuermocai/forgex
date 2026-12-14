# 桌面端（预览）

ForgeX 桌面端基于 Electron，把同一套运行时包装成原生窗口体验：会话列表、任务面板、工具调用与审批交互都在同一个界面里完成。

<div class="fx-note">
桌面端当前为<strong>预览版</strong>。CLI 是功能最完整的入口；桌面端与 CLI 共享核心运行时，但界面能力仍在补齐。
</div>

<ReleaseDownload />

## 下载说明

上面的下载卡片在**页面访问时**从 GitHub Releases 实时读取：自动选择非草稿 Release 中最新的一条，取其中的 `win-x64.exe` 安装包，并展示版本、大小、下载次数与发布日期。发布新 Release 后官网无需重新部署。

三点说明：

- 当前 Release 为 **Pre-release**。GitHub 的 `/releases/latest` 接口不返回预发行版，因此站点使用 Releases 列表接口取最新一条，而不是 `latest`。
- 「发行版本」是 Release 的 Git Tag（如 `v0.1.0`）；「客户端版本」取自安装包文件名（如 `ForgeX-0.7.2-win-x64.exe` 中的 `0.7.2`）。当前两者不一致（v0.1.0 vs 0.7.2），后续发布计划统一为 `vX.Y.Z` ↔ `ForgeX-X.Y.Z-win-x64.exe`。
- 卡片加载失败（通常是 GitHub API 匿名限流，60 次/小时/IP）时会退回 [Releases 页面](https://github.com/fuermocai/forgex/releases) 链接，下载入口不会消失。

## 与 CLI 的关系

- 共享同一套 Agent 运行时、工具、策略与沙箱检查，不存在"桌面端专用后门"。
- 任务、会话与预算快照写入同一份事件存储。
- 权限模式切换、审批、任务审阅与恢复等行为与 CLI 保持一致。

## 从源码运行

```bash
pnpm install
pnpm desktop:dev          # 开发模式
pnpm desktop:build        # 构建
pnpm desktop:package:win  # 打包 Windows 安装包
```

## 平台说明

| 平台 | 状态 |
| --- | --- |
| Windows x64 | 主要开发与验证平台，提供安装包 |
| macOS / Linux | 可从源码构建，未做完整发布验证 |

Windows 下的进程隔离仍依赖平台沙箱后端，`forgex sandbox` 可以查看本机实际能力。

## 下一步

- [安装与快速开始](/guide/)
- [安全模型](/security/)
