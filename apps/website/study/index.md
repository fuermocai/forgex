# 源码精读：面向二次开发的实现导读

这个模块写给要改代码的人，不是写给要用 CLI 的人。它按 20 个问题域拆开 ForgeX 的实现，回答三件事：

- **这段逻辑在哪些文件里**（源码地图）
- **一次请求怎么走到这里、又走到哪去**（执行链路）
- **为什么这样组织，扩展时该动哪里**（设计要点与扩展点）

用法看[安装与快速开始](/guide/)、[CLI 与 TUI](/cli/)、[架构总览](/architecture/)；这里补的是源码层的细节。所有结论以 `main` 分支当前源码为准，路径与行号随提交变化，阅读时以实际文件为准。

## 每篇的结构

| 部分 | 内容 |
| --- | --- |
| 一句话结论 | 这一层的职责边界与核心承诺 |
| 源码地图 | 涉及的文件、类、入口函数 |
| 执行链路 | 从入口到出口的控制流与数据流 |
| 设计要点 | 关键机制为什么这样设计 |
| 扩展点 / 二开建议 | 要改这一层时应该动哪里、注意什么 |

## 20 个专题

| 序号 | 主题 | 覆盖内容 |
| --- | --- | --- |
| [01](/study/day01-architecture) | 整体架构与模块划分 | 模块规模、依赖方向、两条主链路 |
| [02](/study/day02-agent-loop) | Agent Loop | 一轮 turn 的完整步骤、终止条件、协议保证 |
| [03](/study/day03-model-provider) | Model Provider | 三种协议适配、路由与回退 |
| [04](/study/day04-sdk) | SDK | 宿主门面、类型翻译、错误契约 |
| [05](/study/day05-tool-registry) | Tool Registry | 注册校验、元数据、白名单子集 |
| [06](/study/day06-tool-execution) | Tool Execution | 调度流水线、并发与截断 |
| [07](/study/day07-hooks) | 拦截与校验链路 | 校验顺序、扩展点、审计成对 |
| [08](/study/day08-skills) | Skills | 目录发现、frontmatter、资源上限 |
| [09](/study/day09-mcp) | MCP | stdio 连接、原子注册、审批与超时 |
| [10](/study/day10-subagent) | SubAgent | 权限收敛、并发配额、独立 worktree |
| [11](/study/day11-task-system) | Task System | 计划校验、DAG 调度、步骤验收 |
| [12](/study/day12-background-tasks) | Background Tasks | 任务状态、通知注入、资源锁 |
| [13](/study/day13-session) | Session | 追加式事件日志、轮换与分叉 |
| [14](/study/day14-context-compact) | Context Compact | 确定性压缩、证据外置、轮换交接 |
| [15](/study/day15-memory) | Memory | 写入校验、冲突处理、召回约束 |
| [16](/study/day16-token-budget) | Token Budget | 分层账本、并发名额、快照恢复 |
| [17](/study/day17-permission) | Permission | 四模式矩阵、命令校验、审批生命周期 |
| [18](/study/day18-sandbox-worktree) | Sandbox 与 Worktree | 能力分级、隔离边界、清理复核 |
| [19](/study/day19-error-recovery) | Error Recovery | 中断分类、恢复流程、未知结果处理 |
| [20](/study/day20-benchmark) | Benchmark | 评测证据、红线规则、CI 接入 |

## 按目标选阅读路径

| 你想做的事 | 建议顺序 |
| --- | --- |
| 先跑通、再理解主链 | 01 → 02 → 06 → 13 |
| 加工具或改工具行为 | 05 → 06 → 07 → 17 |
| 接模型或做多模型路由 | 03 → 16 → 14 |
| 做任务编排与自动修复 | 11 → 19 → 20 |
| 做子任务与并发 | 10 → 12 → 16 |
| 收紧安全边界 | 17 → 18 → 06 |
| 接自己的宿主或 IDE | 04 → 01 → 13 |

完整路径索引见[源码索引](/study/roadmap)。

## 阅读约定

1. **以源码为准**：文档描述的是行为意图，实际接线要看调用方与注册过程。
2. **区分"存在"与"生效"**：某个 package 存在，不等于已接入 CLI 主链路。
3. **区分隔离类型**：工作区隔离（worktree）、资源限制（超时/输出/进程树）、OS 级隔离是三件不同的事。
4. **改动前先找契约**：跨包类型在 `packages/shared`，核心公开 API 从 `packages/core/src/index.ts` 导出。
