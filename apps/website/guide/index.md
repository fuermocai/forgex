# 安装与快速开始

## 环境要求

| 项目 | 要求 |
| --- | --- |
| Node.js | 22 或更高版本 |
| 包管理器 | npm 即可；从源码开发需要 pnpm 9 或更高版本 |
| Git | 建议安装，worktree 隔离与 diff 审阅依赖它 |
| Rust 工具链 | 可选，仅用于自行构建 Rust 执行器 |

## 安装

```bash
npm install -g forgex-agent
forgex --help
```

从源码运行：

```bash
pnpm install
pnpm build
node apps/cli/dist/main.js
```

## 配置模型

`forgex connect` 会交互式填写模型服务信息，并写入 `~/.forgex/config.json`，API Key 单独持久化保存：

```bash
forgex connect
```

确认最终生效的配置（API Key 会脱敏）：

```bash
forgex config
```

## 检查环境

`doctor` 会检查 Node 版本、工作区、数据库、`rg`/`git` 可用性与系统诊断能力：

```bash
forgex doctor
```

沙箱能力单独检查，它会区分**工作区隔离**、**资源限制**与 **OS 级隔离**，不会把"有沙箱模块"说成"已隔离"：

```bash
forgex sandbox
```

## 第一个任务

```bash
# 交互式会话（TTY 下使用 TUI）
forgex chat

# 单次任务：计划 → 步骤执行 → 验收 → 质量门禁
forgex run "修复并验证登录问题"

# 只读分析，输出计划，不修改任何文件
forgex run "评估这次重构的风险" --plan

# 在独立 Git worktree + 分支中执行，产物可审阅
forgex run "升级依赖到最新小版本" --worktree
```

## 权限模式

权限模式由用户决定，模型无权修改：

| 模式 | 行为 |
| --- | --- |
| `readonly` | 只读分析，拒绝写文件与执行命令 |
| `standard` | 写操作与命令逐次审批（默认） |
| `trusted` | 减少审批，但硬性拒绝规则仍然生效 |
| `yolo` | 最大限度放开，但要求可用的 OS 沙箱，否则拒绝执行命令 |

```bash
forgex run "构建并测试" --mode trusted
```

会话内也可以使用 `/mode` 或 `Shift+Tab` 切换。

<div class="fx-note">
无论选择哪种模式，硬性拒绝规则（如工作区外写入、被策略禁止的程序）都不会被审批覆盖；人工审批也不能替代沙箱隔离。
</div>

## 下一步

- [CLI 与 TUI](/cli/)：命令一览与交互方式
- [架构总览](/architecture/)：运行时如何执行与验证任务
- [安全模型](/security/)：审批、路径校验与沙箱边界
