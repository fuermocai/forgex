# Day 01 · 整体架构、模块边界与核心执行链路

第一篇只做一件事：**把全局地图画清楚**——模块怎么切、依赖朝哪走、一次请求从哪进、在哪拐弯。后面 19 篇都建立在这张地图上。

## 证据基线

| 项 | 值 |
| --- | --- |
| 分支 / HEAD | `main` @ `92a5a7a` |
| 统计口径 | 各包 `src/` 下 `*.ts` 文件数与行数（含注释、空行，用于估算规模） |
| 依赖统计 | 各包源码中 `from '@forgex/<包>'` 的静态导入出现次数 |
| 事实来源 | 源码与目录结构；发布产物仅作参考 |

## 模块与职责

| 包 / 应用 | 文件 | 行数 | 职责 |
| --- | --- | --- | --- |
| `apps/cli` | 69 | 12925 | 入口、命令、运行时装配、任务持久化、worktree、恢复 |
| `packages/core` | 48 | 11444 | Agent 门面、推理循环、工具调度、计划、预算、子 Agent、记忆 |
| `packages/tools` | 49 | 7648 | 文件、命令、Git、浏览器、LSP、DAP、检索等工具 |
| `packages/sandbox` | 14 | 2345 | OS 沙箱 Provider 与能力探测 |
| `packages/models` | 7 | 1887 | 三种协议 Provider + 路由 |
| `packages/workflows` | 14 | 1726 | 工作流定义、节点执行、检查点 |
| `packages/shared` | 14 | 1540 | 跨包类型与运行时契约 |
| `packages/security` | 9 | 1237 | 策略、守卫、审批、审计 |
| `packages/recovery` | 10 | 1116 | 中断诊断与安全恢复 |
| `packages/sdk` | 5 | 930 | 宿主门面（`createForgeXRuntime`） |
| `packages/approval` | 8 | 676 | 持久化授权策略 |
| `packages/quality-gate` | 6 | 555 | 生产质量门禁（执行器由宿主注入） |

规模本身说明一件事：**CLI 承担装配与持久化，core 承担决策与编排，tools 承担副作用**。这三类职责分开，是后面所有设计的前提。

## 关键类型与职责

| 组件 | 位置 | 职责 |
| --- | --- | --- |
| `main()` | `apps/cli/src/main.ts` | 参数解析、命令分发、退出码 0/1/2 |
| `createRuntime()` | `apps/cli/src/runtime/create-runtime.ts` | 唯一装配点：Provider、策略、审批、审计、注册中心、调度器、Agent、会话、记忆 |
| `Agent` | `packages/core/src/agent/agent.ts` | 外观：组装 EventBus / ContextManager / ToolDispatcher / AgentLoop |
| `AgentLoop` | `packages/core/src/agent/agent-loop.ts` | 单 Agent 推理循环：请求 → tool_calls → 调度 → 回填 → 再请求 |
| `ToolDispatcher` | `packages/core/src/runtime/tool-dispatcher.ts` | 所有工具调用的唯一入口，固定流水线 |
| `ToolRegistry` | `packages/tools/src/registry/tool-registry.ts` | 注册、去重、元数据、白名单子集 |
| `UnifiedHarness` | `packages/core/src/runtime/unified-harness.ts` | 与入口无关的任务控制层：计划 → 执行 → 门禁 → 修复 → 重跑 |
| `PolicyEngine` | `packages/security/src/policy/` | 权限判定、工作区/命令校验、审批、审计 |

> `apps/cli/src/task-run/unified-harness.ts` 是面向既有导入路径的兼容再导出（约 10 行），实现只有 `@forgex/core` 一份。

## 依赖方向

```text
apps/cli      → core 20, shared 32, models 9, tools 7, recovery 6, quality-gate 5,
                security 5, workflows 4, sandbox 3, requirement-engine 2, observability 1, integrations 1
packages/core → shared 44, models 5, tools 5, security 4
packages/tools→ shared 50, devops 13, security 2
packages/models → shared 7
packages/security → shared 7
packages/sdk  → core 4, shared 4, models 3, tools 2, security 1
```

三条结论：

1. **`shared` 是叶子契约层**，跨包类型集中在这一层，依赖方向基本单向。
2. **没有 `packages/*` 依赖 `apps/*`**，应用层是消费者，库不会反向调用 CLI。
3. **`cli` 是唯一装配点**，也是唯一同时依赖 core、models、tools、security、sandbox、quality-gate、recovery、workflows 的地方。装配集中在应用层，库保持可替换。

## 链路 A：交互式对话（`chat`）

```text
process.argv
  → main.ts: main()（未知参数/缺值先拒绝，退出码 2）
  → switch(command) → 动态 import('./commands/chat.js')
  → chatCommand → createRuntime()
  → Agent（core Facade）
  → Agent.run()
      → ContextManager 构建上下文（系统提示 + 会话历史 + 记忆/证据）
      → ModelProvider.chat()（流式）
      → 含 tool_calls → ToolDispatcher.dispatch()
      → tool 消息回填 → 下一轮请求
  → SessionStore 持久化消息，EventBus 推事件给 TUI / 纯文本
```

约束：每个 `assistant.tool_calls[].id` 都会得到一条 tool 消息；工具异常不冒泡到推理循环；审批失败/超时按拒绝处理。

## 链路 B：单次任务（`run`）

```text
main.ts → runCommand
  → prepareRun()（解析 --resume/--plan/--worktree/--workflow/--requirements/--execution）
  → loadConfig() + createRuntime()（含 MCP、Skills 根、沙箱后端选择）
  → [恢复分支] assertResumable()：只接受已校验快照
  → TaskPlanGenerator.generate()（LLM 计划 + 结构校验）
  → [--plan] 展示后退出
  → [--worktree] 干净性检查 → 建独立 worktree（失败即终止）
  → UnifiedHarness.run({ generatePlan, executePlan, runGate, assessRepair, repair, persistSnapshot })
      phase: idle → planning → awaiting_approval → executing → gate
             → repair → rerun_gate → completed | failed | blocked | unverified | aborted
  → TaskRunStore 持久化（run 记录、步骤结果、预算快照、harness 快照）
  → exit code：0 仅当 completed 且门禁 passed；1 失败/blocked/unverified；2 计划非法
```

`UnifiedHarness` 的十二个阶段是显式枚举，终态由 `isTerminalPhase` 统一判定。`chat` 在显式任务目标下也走同一个控制层，所以 CLI、桌面端、SDK 宿主共用一套阶段机。

## 设计思想

| 模式 / 原则 | 落点 | 作用 |
| --- | --- | --- |
| 分层架构 | `apps`（装配/IO） / `packages`（能力） / `crates`（进程执行） | 编排与副作用分离，副作用可换实现 |
| Composition Root | `create-runtime.ts` 单点装配 | 避免隐式单例，权限配置不会被绕过 |
| Facade | `Agent`、`packages/sdk` | 上层只依赖稳定接口 |
| 依赖注入 | `AgentOptions`、`HarnessDeps`、`ToolDispatcherOptions` | 可注入假模型、临时库、只读策略 |
| 端口—适配器 | `ModelProvider`、`ToolRegistry`、沙箱 Provider | 外部差异收敛在适配层 |
| 显式状态机 | `HarnessPhase`、`TurnEndReason`、任务状态 | 可观测、可恢复 |
| 单一入口纪律 | `ToolDispatcher` | 权限、审计、预算不可旁路 |
| 契约下沉 | `packages/shared` | 依赖单向，避免实现包互咬 |

## 设计选择与适用条件

| 选择 | 收益 | 适用条件 | 可选路径 |
| --- | --- | --- | --- |
| Monorepo 多包 + 单 CLI | 边界清晰、可单测、发布可控 | 模块边界已稳定、需要独立发布 | 单包分层目录：团队小、迭代快时更省事 |
| 装配集中在 `apps/cli` | 库无全局单例，权限不易被绕过 | 只有一个主宿主 | 增加 `packages/assembly`：出现多个宿主时再抽 |
| `UnifiedHarness` 放 core + 依赖注入 | 入口无关、可恢复、可观测 | 多个入口需要同一套阶段机 | 留在 CLI：仅交互式使用时更简单 |
| `security` 独立包 | 判定单一来源，`forgex policy` 与运行时同源 | 需要统一权限矩阵 | 策略内联：单模式、无审批需求时 |
| `quality-gate` 独立、执行器注入 | 不绑定具体构建系统 | 需要支持多种技术栈 | 内置构建逻辑：只服务单一栈时 |
| 入口动态 `import()` | 启动只加载当前命令 | 启动耗时敏感（TUI/Ink 较重） | 静态导入 + 路由表：结构更简单 |

## 可靠性保证

| 场景 | 行为 |
| --- | --- |
| 工具抛异常 | 转成 `ToolResult`，不上抛循环 |
| 审批超时/失败 | 按拒绝处理 |
| 输出过大 | 按字节截断并标注 |
| 模型死循环 | 同工具同参数重复达阈值（默认 3）即判定循环 |
| 协议非法 | 请求前本地自检与修复 |
| 门禁失败 | 仅在允许时修复，最多一次修复 + 一次重跑 |
| 恢复 | 只从已校验快照继续；快照不一致直接 `blocked` |
| worktree | 隔离文件与分支，不隔离进程、网络与 worktree 外路径 |

## 二次开发入口

| 目标 | 改哪里 | 关键约束 |
| --- | --- | --- |
| 加一个工具 | `packages/tools/src/` + 注册 | 必须声明风险级、超时、输出上限、资源访问 |
| 接一个新模型 | `packages/models/src/` + `types.ts` 契约 | 错误归一与流式中断语义要和现有实现一致 |
| 加一个命令 | `apps/cli/src/commands/` + `main.ts` | 退出码与帮助信息保持一致 |
| 加一个任务阶段 | `packages/core/src/runtime/unified-harness.ts` | 阶段枚举、终态判定、快照字段要同步 |
| 接一个新宿主 | `packages/sdk` | 走 `createForgeXRuntime`，不自己拼装内部组件 |
| 调权限策略 | `packages/security/src/policy/` | 硬拒绝必须在模式判定之前 |
