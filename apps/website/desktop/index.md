# 桌面端（预览）

ForgeX 桌面端基于 Electron，把同一套运行时包装成原生窗口体验：会话列表、任务面板、工具调用与审批交互都在同一个界面里完成。

<div class="fx-note">
桌面端当前为<strong>预览版</strong>。CLI 是功能最完整的入口；桌面端与 CLI 共享核心运行时，但界面能力仍在补齐。
</div>

## 与 CLI 的关系

- 共享同一套 Agent 运行时、工具、策略与沙箱检查，不存在"桌面端专用后门"。
- 任务、会话与预算快照写入同一份事件存储。
- 权限模式切换、审批、任务审阅与恢复等行为与 CLI 保持一致。

## 获取方式

- 从 [GitHub Releases](https://github.com/fuermocai/forgex/releases) 下载安装包。
- 从源码运行：

```bash
pnpm install
pnpm desktop:dev        # 开发模式
pnpm desktop:build      # 构建
pnpm desktop:package:win  # 打包 Windows 安装包
```

## 平台说明

| 平台 | 状态 |
| --- | --- |
| Windows | 主要开发与验证平台 |
| macOS / Linux | 可从源码构建，未做完整发布验证 |

Windows 下的进程隔离仍依赖平台沙箱后端，`forgex sandbox` 可以查看本机实际能力。

## 下一步

- [安装与快速开始](/guide/)
- [安全模型](/security/)
