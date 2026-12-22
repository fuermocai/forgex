# 桌面端（预览）

ForgeX 桌面端基于 Electron，把同一套运行时包装成原生窗口体验：会话列表、任务面板、工具调用与审批交互都在同一个界面里完成。

<div class="fx-note">
桌面端当前为<strong>预览版</strong>。CLI 是功能最完整的入口；桌面端与 CLI 共享核心运行时，但界面能力仍在补齐。
</div>

<ReleaseDownload />

## 下载说明

上面的下载卡片在**页面访问时**从 GitHub Releases 实时读取：自动选择非草稿 Release 中最新的一条，取其中的 `win-x64.exe` 安装包，并展示版本、大小、下载次数与发布日期。发布新 Release 后官网无需重新部署。

下载卡片以 GitHub Releases 中实际发布的安装包为准。仓库准备中的 CLI 与桌面包版本为 **1.0.5**；GitHub 上最新的稳定桌面 Release 目前是 **v1.0.0**。CLI npm 包和桌面安装包分别发布，仓库版本不代表安装包已经公开。

版本门禁说明：

- GitHub 的 `/releases/latest` 接口返回最新稳定版；站点使用 Releases 列表接口，以便在稳定版之后也能展示预发行版。
- 新的 `v*` tag 会触发 `package` 工作流中的版本门禁：根 `package.json`、`apps/desktop/package.json` 与 tag 必须匹配（例如 `1.0.5` ↔ `v1.0.5`）。所有门禁通过后，工作流会生成包含 Windows 安装包和校验和的 GitHub Draft Release；维护者还需发布草稿。仓库版本领先于当前稳定桌面 Release 时，不代表该版本的安装包已经公开发布。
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
| Windows x64 | 当前唯一提供的桌面安装包目标，也是主要开发与验证平台；安装包为预览版。 |
| macOS | 源码构建可用；尚未完成桌面安装包发布验证。运行时沙箱使用 Seatbelt，并以本机探测结果为准。 |
| Linux | 源码构建可用；尚未完成桌面安装包发布验证。CLI 的 Linux Bubblewrap 隔离有真实 CI 集成验证，1.0.5 也验证了无 Rust 执行器时由 Node runner 启动 bwrap；这些结果不代表 Electron 安装包已验证。 |

Windows 下的进程隔离依赖平台沙箱后端：原生 SRT 仍处于 Alpha；WSL 2 + Bubblewrap 可隔离 Linux 命令，不能隔离 Windows 原生程序。`forgex sandbox` 可以查看本机实际能力。

## 下一步

- [安装与快速开始](/guide/)
- [安全模型](/security/)
