# 架构总览

ForgeX 是 pnpm Monorepo：TypeScript 负责决策与调度，Rust 负责进程执行，CLI 负责装配。

```text
apps/cli            CLI 入口、运行时装配、任务持久化、worktree 与恢复
apps/desktop        Electron 桌面端（预览）
packages/shared     跨包类型与运行时契约
packages/models     模型 Provider 与路由
packages/tools      文件、命令、Git、浏览器、LSP、DAP、代码会话等工具
packages/security   策略、工作区校验、命令校验、审批与审计
packages/sandbox    OS 沙箱 Provider 与能力探测
packages/core       Agent facade、推理循环、工具调度、计划、预算
packages/workflows  工作流定义、节点执行器、检查点
packages/recovery   中断诊断与恢复
packages/quality-gate 生产质量门禁
crates/executor     Rust 进程执行器
```

## 一次任务的生命周期

```text
用户目标
  → 计划生成（结构化步骤 + 验收规则 + 必需工具）
  → 步骤执行（每步走 ToolDispatcher 的唯一通路）
  → 步骤验收（确定性检查，不看模型声称）
  → 质量门禁（类型检查、测试、构建等生产检查）
  → 可选修复（显式开启，最多一次修复 + 一次门禁重跑）
  → 持久化快照（事件存储 + 预算快照）
```

关键约束：

- **模型声称完成 ≠ 任务完成**。必需验证失败或门禁返回 `unverified` 时，任务不会被标记为 `completed`。
- **每一步只能调用本步骤允许的工具**，白名单之外的调用在调度器层被直接拒绝。
- **修复有条件**：权限拒绝、取消、超时、输出截断或结果未知时不进入修复流程。

## 工具调度：唯一通路

任何模型发起的 `tool_call` 都经过同一条链路：

```text
参数解析 → Zod 校验 → 审计(tool_call) → 策略判定 → 审批 → 执行
        → 输出限流截断 → 审计(tool_result)
```

它保证了无论成功、失败、拒绝、超时还是取消，每个 `tool_call_id` 都有对应的 tool 消息，协议不会被打断；工具内部异常也不会冒泡到推理循环。

同一批工具调用可以并发执行，但并发受资源冲突与并发上限约束：读写同一资源的调用会被串行化。

## 后台任务

工具并发只在同一批调用内并行，模型必须等这一批结束才能进入下一轮推理。后台任务补齐了这个缺口：

- `run_command` 可设置 `runInBackground`，由模型显式决定，不做"慢命令关键词"猜测；
- 返回 `ok: true` 只表示**已被接受**，退出码通过独立事件回传；
- 完成通知与工具结果解耦，作为"运行时事件"注入上下文，并显式标注不是用户输入、不代表授权；
- 任务结束前继续持有资源锁，避免"构建结果对应的是旧代码"；
- 日志落盘、截断、按字节分页读取，且始终被视为不可信数据。

运行时在进程异常退出后，会把未结束的后台任务标记为 `unknown`：**禁止自动重试**，必须先核对副作用。

## 恢复与预算

- 任务、Agent 与子 Worker 共用分层预算账本；Worker 局部上限与任务全局上限分别处理。
- 恢复只从已持久化并通过校验的状态继续；外部副作用结果未知时必须先由用户核对。
- 子 Agent 使用独立 Git worktree，补丁需要人工审阅，不会自动合并回父工作区。

## 工作流与集成状态

- `forgex run --workflow <id>` 将工作流节点确定性映射为任务步骤，并由 `WorkflowRunner` 按依赖顺序调度；每个任务/验证节点委托现有 `StepExecutor`，复用工具白名单、步骤验收、预算与检查点。
- 工作流执行前会 fail closed 预检。缺少所需工具、空工具白名单、未注册工具、没有人工审批通道的 approval 节点，以及当前不支持的 condition 分支，都会在副作用发生前拒绝；approval 节点必须人工确认，`--yes` 不能绕过。
- CLI 和桌面运行时可通过 `mcp.servers` 显式启动 MCP stdio 工具服务器。发现的工具经 `createMcpTools` 包装后加入标准 `ToolRegistry`，调用继续经过 `ToolDispatcher`；唯一的 yolo 权限模式会拒绝 MCP 调用。MCP 子进程以当前 OS 用户权限运行，不受宿主 OS 沙箱隔离；当前不支持 MCP server、HTTP/SSE、OAuth、resources 或 prompts。配置和限制见 [MCP 集成说明](https://github.com/fuermocai/forgex/blob/main/docs/MCP.md)。
- CLI 和桌面 Agent 支持按需加载 `SKILL.md` 与 `references/` 下的 Markdown 引用：名称与描述进入 `load_skill` 工具目录，正文和单个引用仅在需要时读取。技能内容作为不可信数据处理，不执行脚本或扩展权限；目录与格式见 [Skills 说明](https://github.com/fuermocai/forgex/blob/main/docs/SKILLS.md)。

## 当前限制

- Windows 原生 SRT 沙箱后端仍处于 Alpha，当前主要覆盖 `run_command`；另有 WSL 2 + Bubblewrap 路径，仅隔离 Linux 命令，详见[平台沙箱矩阵](/security/)。
- 不能仅凭某个 package 存在就认定它已接入 CLI 主链路；以实际运行路径与命令输出为准。

## 延伸阅读

- [安全模型](/security/)
- [开发者指南](/developer/)
- [CLI 与 TUI](/cli/)
