# ForgeX 架构设计与阶段验收

本文记录架构决策、对原始需求的评审结论、模块依赖、最小可运行闭环、工具清单与阶段验收方式。当前仓库版本为 **1.0.6**（根 `package.json`、`apps/cli/package.json`、`apps/desktop/package.json`、各 `packages/*/package.json` 与 `apps/cli/src/version.ts` 保持一致）。第 1 节的评审结论与第 7 节的设计取舍自 v0.1.0 起未变；模块清单、闭环、会话扩展和工具清单按当前仓库同步，第 5 节保留原始落地顺序作为历史记录。

## 1. 架构评审：原方案的问题与调整

原始需求的方向是正确的（单 Agent、强安全、证据优先）。在落地时发现以下设计缺陷，已在实现中调整：

| 原设计 | 问题 | 调整 |
| --- | --- | --- |
| Security 放在 Phase 6，而 Phase 5 已实现写文件与执行 | 存在"危险能力先于防护上线"的窗口，阶段测试可能默认放行 | 工具只负责执行体；权限/审批/超时/审计全部集中在 `ToolDispatcher`。Dispatcher 与 Security 同批完成，写/执行在接入前保持禁用 |
| 上下文压缩倾向"LLM 摘要" | 额外模型调用、成本高、破坏 tool_call 配对、离线不可控 | 确定性压缩：先截断工具输出，再按 user 边界删旧轮次，最后强截断/减半；压缩后就地更新历史，保证协议合法 |
| 各工具自行判断权限 | 规则重复、易绕过、无法统一审计 | 所有模型工具调用必须经统一 Dispatcher；工具内的 `CommandGuard.validateStructure` 只是纵深防御 |
| 工具输出"统一结构"但无大小上限 | 大日志会撑爆上下文与内存 | 工具级 `maxOutputBytes` + Dispatcher 二次限流；超限时 `data` 替换为截断预览并标记 `truncated` |
| 审计、会话、任务分别落盘 | 多套写入可能不一致，故障时难以关联 | 共享 JSONL 事件流保存会话、审计、指标与任务；事件 ID 和父节点支持追溯与分支 |
| 一开始就上 Rust Sandbox | 跨语言协议、构建链、离线分发成本高，收益在 MVP 阶段有限 | Rust 只承担"进程执行"这一明确系统职责；Linux/macOS 缺少 Rust 平台包时，Node 只启动真实 OS 沙箱入口，不直接运行不可信目标；npm 可通过平台子包自动获取 Rust 执行器，也可用 `FORGEX_EXECUTOR` 指定 |
| TUI 直接调用 Agent 内部方法 | UI 与 Runtime 强耦合，难以测试 | Agent 只暴露 `run()` 与 `EventBus`；审批通过 `ApprovalBridge` 解耦，TUI/纯文本复用同一 Runtime |
| 依赖第三方 zod→JSON Schema 转换 | 增加供应链面，离线安装负担 | 自实现 `zodToJsonSchema` 子集（object/string/number/enum/array/union/record 等），只覆盖工具参数所需语法 |
| 只在配置里写 API Key | 密钥易被提交到仓库 | 支持 `apiKeyEnv` 间接引用环境变量；日志/审计统一脱敏，Key 只存在于 Provider 请求头 |
| 假设网关一定支持 SSE | 内网网关常忽略 `stream=true`，直接返回 JSON | Provider 检查 `content-type`，非 `text/event-stream` 时按普通 JSON 解析（已用真实网关行为验证） |

## 2. 模块依赖

依赖方向单向向下，`shared` 不依赖任何业务包：

```
apps/cli
  ├── config/load-config ──► shared
  ├── runtime/create-runtime ──► models / security / tools / core / sandbox
  ├── task-run (Harness 装配) ──► core / quality-gate / recovery / workflows / requirement-engine
  └── ui (Ink / plain) ──► core(Agent, EventBus) + shared

apps/desktop（Electron 预览）
  ├── renderer ── typed preload / IPC ──► main
  └── main ──► apps/cli runtime/create-runtime 与 task-run 命令 ──► @forgex/* 工作区包

core
  ├── agent (Agent, AgentLoop, policies/*, system-prompt)
  ├── context (ContextManager)
  ├── session (SessionStore, 实现 AuditSink)
  ├── runtime (ToolDispatcher, RunMetricsCollector, UnifiedHarness)
  └── events (EventBus)
     依赖 ──► models(ModelProvider) / tools(ToolRegistry) / security(Guard/Policy/Approval/Audit) / shared

tools
  ├── registry (ToolRegistry)
  ├── coding / system / execution
  └── 依赖 ──► devops / security(CommandGuard) / shared
       （路径解析通过 ToolContext.workspace 注入，不直接依赖 WorkspaceGuard）

security ──► shared
devops   ──► shared
models   ──► shared
sandbox  ──► shared / security / tools
workflows ──► core / security / shared
recovery ──► core / shared / security / workflows
approval ──► shared / security
observability ──► shared / security
requirement-engine ──► shared / models
autonomous ──► shared / core / security / workflows / approval / recovery / observability / requirement-engine
orchestrator ──► shared / autonomous / requirement-engine
integrations ──► shared
quality-gate ──► shared / security / observability / sandbox
sdk ──► core / models / security / shared / tools
shared   ──► zod（仅类型）
crates/executor ──► serde / serde_json（独立进程，无 TS 依赖）
```

`sandbox → tools`、`workflows → core` 与 `autonomous → core` 是从上到下的单向依赖，不会再反向引用 CLI；
`UnifiedHarness` 位于 Core，CLI 注入计划、执行、门禁与持久化协作者。`quality-gate` 提供生产 `CommandQualityGate` 与项目探测，CLI 的 `ProductionQualityGate` 仅为装配适配层，复用既有 ToolDispatcher。

工作区包不都属于 CLI/桌面主运行时：`workflows` 与 `requirement-engine` 接入 CLI 任务计划和执行；`observability` 被 CLI 用于用量报告；`integrations` 的 MCP stdio 客户端由 CLI 和桌面项目运行时显式连接。`autonomous` 与 `orchestrator` 目前没有直接接入 CLI/桌面运行时；`approval` 提供独立持久化审批策略，复用 security 的人工等待机制；CLI 仍使用 security 的逐次审批。`recovery` 同时提供 CLI 安全恢复与工作流检查点能力。生产门禁已接入 `quality-gate`，但其独立扫描器和测试执行器并非全部接入。Git/CI 与 Docker/K8s 扩展适配器不能仅凭导出认定已启用。这些包可由宿主单独组合，不能据此推断主产品已经启用其全部功能。

CLI 的 `forgex run --workflow <id>` 已接入工作流节点执行：`workflow-plan` 将可执行节点确定性映射为任务步骤，CLI 先做 fail-closed 预检，再由 `WorkflowRunner` 按依赖调度；节点执行复用 `StepExecutor` 的工具白名单、验收、预算和检查点。Approval 节点必须人工确认，`--yes` 不能替代；含 `condition` 分支的工作流目前会在预检时拒绝。

`packages/integrations` 提供 MCP stdio 客户端和 `createMcpTools` 适配器。CLI 及桌面项目运行时显式启动已启用的服务器，并把工具注册进 `ToolRegistry`；实际调用仍经 `ToolDispatcher`。当前没有 MCP 服务端或 HTTP/SSE transport；`forgex rpc` 仍是独立的 JSONL 协议，不是 MCP。MCP 子进程以当前用户权限运行，不受 ForgeX OS 沙箱隔离。

### 2.1 扩展模块接线边界

- CLI / Desktop 已通过运行时装配使用 MCP stdio、SSH 和本机诊断。Git/CI 模块的 GitService、RepositoryManager、GitLabAdapter、JenkinsAdapter，以及 Docker/K8s 诊断能力属于独立可组合接口；不因 package 存在就自动注册成工具或启用远端调用。接入前须确认配置、权限、输入验证、审计和实际调用链。
- 任务路由以 `resolveExecutionRoute` 为主，保留 route reason 供指标与诊断；`resolveExecutionPath` 仅作为兼容包装。
- `promptCacheKey` 在 OpenAI-compatible 与 OpenAI Responses 请求中按显式配置透传；未配置不发送。Anthropic Messages 保持自身缓存协议。缓存是否命中以 Provider 返回的 usage 为准，不保证节省比例。
- CLI 界面中的渲染与格式化、任务启动预检与输出报告、AgentLoop 的消息协议与工具签名均由独立模块承担；主入口仍负责状态编排。
- `AgentLoop` 内部治理逻辑已收口为可插拔的 `LoopPolicy[]`（`packages/core/src/agent/policies/`）：核心循环只维护协议配对、确定性压缩、流式模型请求、`ToolDispatcher` 统一分发、取消与后台通知桥；预算准入（`BudgetPolicy`）、防停滞（`ProgressGuardPolicy`）、独立审查（`AdvisorPolicy`）和任务编码收敛/源码投影（`ScopedCodingPolicy`）均通过受控生命周期钩子挂载。`LoopPolicy` 只能向下收窄工具子集，无法绕过 `ToolDispatcher` 或扩大 `allowedTools`。`forgex chat` 与 `forgex rpc` 默认采用开放模式（`ProgressGuardPolicy({ profile: 'minimal' })`，不挂载 `ScopedCodingPolicy`）；`forgex run` / `StepExecutor` 在受控编码步骤中显式挂载 `ScopedCodingPolicy` 与外层 `UnifiedHarness`。

关键接口契约：

- `ModelProvider.chat(request, handlers)`：返回完整 assistant 消息与 usage，支持流式回调与 `AbortSignal`。
- `ToolDefinition.execute(input, ctx)`：只返回 `ToolOutcome`，不抛异常；不自行判断权限。
- `WorkspaceResolver.resolve(target, mode, cwd)`：Security 注入的路径解析器，禁止工具自行拼路径。
- `AuditSink.write(event)`：共享 JSONL 事件流与内存 sink 均实现同一接口。
- `ApprovalHandler(request) => Promise<boolean>`：无 handler 时自动拒绝。

## 3. 最小可运行闭环

```
用户输入
  → CLI 加载配置 / 构建 Runtime
  → Agent.run()
  → AgentLoop: ContextManager.build()（压缩 + 协议修复）
  → Provider.chat()（流式/非流式）
  → 若返回 tool_calls:
       ToolDispatcher.executeMany()
         → Zod 校验 → 路径预解析 → PolicyEngine / CommandGuard
         → allow / ask(审批) / deny
         → 执行（超时、取消、输出限流）
         → 审计 + 事件流
       → 回填 tool 消息（严格按 id 配对）
  → 无 tool_calls：返回最终文本
  → 持久化消息、记录指标、输出事件
```

这个闭环不依赖任何 Demo 数据：模型是真实 HTTP 服务，工具读写真实文件/系统，会话、审计、指标和任务记录追加到 `.forgex/events.jsonl`。

## 4. 会话输入、分支与扩展

- Agent 运行期间的普通输入进入 steering 队列，在当前工具批次结束后加入模型上下文；`/followup` 在当前任务完成后另起一轮。两类输入都可查看和移除，Ctrl+C 取消当前执行。
- 会话消息、任务运行、审批审计、指标、checkpoint 和摘要共享追加式 JSONL 事件流。每条事件包含唯一 ID、父事件 ID、时间、类型和数据；从历史消息分支会创建新会话并保留父分支引用。
- 桌面端新建 Chat 或项目会话先作为内存草稿，首次发送消息时才创建持久记录。桌面历史只列出有消息的会话；旧空记录从界面隐藏，原始 JSONL 事件不删除。
- 上下文超预算时只做确定性压缩（截断工具输出 → 按 user 边界删旧轮次 → 强截断/减半），不再为摘要额外调用模型，因此超预算请求仍由同一套压缩逻辑保护。
- 会话轮换：上下文占用达到模型窗口的 90%（判据取"当前值"与"本轮压缩前峰值"的较大者）时，在**本轮正常结束后**把对话交接给新会话。新会话记录 `parentSessionId`，首条消息是本地规则生成的交接材料（含父会话 ID、最近目标与指令、工具执行统计），交接材料有 token 上限并被截断，保证新会话回到阈值以下、不会连续轮换。父会话的会话记录与消息只追加、不删除、不覆盖，轮换本身写一条 `session.rotated` 事件。取消、失败、未完成的轮次不触发轮换；上下文窗口过小、交接后仍超阈值时放弃轮换并告警。CLI 的 `/context` 与轮换提示会显示占用比例和新会话 ID。
- `forgex sessions` 默认输出扁平列表（"最近 N 个会话"），与旧版逐字一致；`--tree` 才切换为会话树。树按 `parentSessionId` 组织，用 `session.rotated` 区分"轮换"与"消息分叉"，子节点按创建时间正序，`--limit` 只限制根树数量（子树完整保留）。父会话不可见的子会话作为**孤立会话**提升为根展示，不会静默消失。
- `forgex sessions delete <id> [--yes]` 只追加一条 `session.deleted` 事件：仅影响列表/树的可见性，原会话的 `message.appended`、审计与指标事件全部保留（`getMessages` 仍可读），也不级联删除后代。交互终端需要确认；非交互环境必须显式 `--yes`，否则拒绝删除。
- `ForgeExtension` 可注册工具、斜杠命令和生命周期监听。扩展在进程内运行，属于可信代码；扩展工具调用仍统一经过 ToolDispatcher 的参数校验、策略、审批和审计。CLI 当前通过 `createRuntime({ extensions })` 注入扩展，不自动加载任意目录中的代码。

## 5. 逐文件实现顺序（实际执行，v0.1.0 基线）

### Phase 1 工程基础
`package.json`、`pnpm-workspace.yaml`、`tsconfig.base.json`、`tsconfig.build.json`、`vitest.config.ts`、各包 `package.json/tsconfig.json`。

### Phase 2 shared
`types/index.ts` → `errors/index.ts` → `utils/id.ts` → `utils/text.ts` → `utils/tokens.ts` → `utils/redact.ts` → `utils/logger.ts` → `utils/diff.ts` → `utils/protocol.ts` → `utils/zod-schema.ts`。

### Phase 3 models
`types.ts` → `openai-compatible.ts`（SSE 解析、tool_calls 累积、超时/重试/取消、非 SSE 降级） → `index.ts`。

### Phase 4 security
`policy/defaults.ts` → `policy/policy-engine.ts` → `guards/workspace-guard.ts` → `guards/command-guard.ts` → `approval/approval-manager.ts` → `audit/audit-logger.ts` → `index.ts`。

### Phase 5 tools
`registry/tool-registry.ts` → `tool-result.ts` → `execution/process-runner.ts` → `coding/fs-utils.ts` → `coding/read-file.ts` → `coding/list-directory.ts` → `coding/grep-fallback.ts` → `coding/grep-search.ts` → `coding/edit-file.ts` → `coding/git-status.ts` → `coding/git-diff.ts` → 系统工具 → `execution/run-command.ts` → `index.ts`。

### Phase 6 core
`events/event-bus.ts` → `context/context-manager.ts` → `session/session-store.ts` → `runtime/metrics.ts` → `runtime/tool-dispatcher.ts` → `agent/system-prompt.ts` → `agent/agent-loop.ts` → `agent/agent.ts` → `index.ts`。

### Phase 7 devops
`types.ts` → `exec.ts` → `logs.ts` → `linux/{processes,ports,disk,memory}.ts` → `windows/{processes,ports,disk,memory}.ts` → `index.ts`。

### Phase 8 CLI
`args.ts` → `config/load-config.ts` → `runtime/create-runtime.ts` → `ui/approval-bridge.ts` → `ui/plain.ts` → `ui/App.tsx` → `commands/*` → `main.ts`。

### Phase 9 执行器 / 测试 / 基准 / 文档
`crates/executor/src/lib.rs` → `src/main.rs` → `packages/tools/src/execution/executor-client.ts` → `tests/integration/config.test.ts` → `tests/bench/run-bench.mjs` → `docs/*`。

## 6. 阶段验收

| 阶段 | 验收内容 | 对应验证 |
| --- | --- | --- |
| 1 工程 | 严格 TS 构建通过、Rust 可编译 | `pnpm build`、`cargo build` |
| 2 shared | 类型/错误/脱敏/Token/协议校验 | `packages/shared/test/*.test.ts` |
| 3 Provider | 流式增量、tool_calls 累积、超时/重试/取消、Key 不进日志 | `packages/models/test/*.test.ts`（本地假服务） |
| 4 Security | 模式矩阵、路径穿越/符号链接、命令黑名单、审批超时/取消、审计脱敏 | `packages/security/test/security.test.ts` |
| 5 Tools | 真实读写/搜索/编辑/Git/命令执行、超时杀进程树、权限拒绝 | `packages/tools/test/tools.test.ts` |
| 6 Core | 工具闭环、配对完整性、审批拒绝、循环检测、取消、压缩、会话恢复、指标 | `packages/core/test/core.test.ts` |
| 7 DevOps | Windows 真实进程/端口/磁盘/内存/日志读取 | `packages/devops/test/devops.test.ts` |
| 8 CLI | 参数解析、配置优先级、Key 脱敏、doctor 真实检查、TUI 构建 | `tests/integration/config.test.ts` + 手工/脚本验证 |
| 9 执行器 | argv 直执行、超时杀进程树、缺失程序、非法 JSON | `cargo test` |
| 性能 | 完成率、p50/p95、tokens、压缩耗时、版本对比 | `pnpm bench` |

### 验收场景 A–G 对照

- **A 代码理解**：`read_file` / `list_directory` / `grep_search` 真实读取；Agent 结论基于工具结果。
- **B 代码修改**：`edit_file` 精确替换 + diff；默认需审批；文件写入原子化。
- **C 系统诊断**：`inspect_port` / `inspect_process` / `read_logs` 真实调用；Benchmark 中诊断任务要求证据命中。
- **D 安全审批**：非交互环境默认拒绝；`--yes` 才自动批准；策略黑名单先于审批直接拒绝。
- **E 上下文管理**：请求前 `validateMessageProtocol`，异常时本地修复；压缩后 pair 完整；循环检测终止重复调用。
- **F 离线运行**：无 CDN/远程下载；Provider 指向内网或 localhost；依赖已锁定。
- **G 异常恢复**：模型超时/取消、工具失败、审批拒绝都转换为结构化结果；会话消息协议始终合法。

## 7. 设计取舍摘要

1. **单 Agent 优先**：多 Agent 会放大权限、审计与上下文复杂度；MVP 用循环检测与最大迭代保证可控性。
2. **确定性压缩优先**：不引入摘要模型，压缩行为可预测、可测试、离线可复现。
3. **安全集中化**：Dispatcher 是唯一执行入口，避免"某个工具忘了鉴权"。
4. **Rust 克制使用**：只做系统级执行器；Linux/macOS 的 Node 回退仅负责启动真实 OS 沙箱，避免为跨语言而跨语言。
5. **只为必要依赖付费**：zod、ink/react、serde；提供单 Agent 的 SDK façade 与宿主注入式 Task Harness façade，不引入向量数据库或在线 CDN。CLI 专属配置、任务存储与 worktree 装配仍属于应用层。

## 8. 工具清单与注册条件

工具由 `packages/tools/src/index.ts` 的 `createBuiltinTools(options)` 组装；`apps/cli/src/runtime/create-runtime.ts` 依据配置决定注入哪些选项。**未满足条件的工具不会注册，其 JSON Schema 也不会发给模型**。

### 8.1 无条件注册

| 工具 | 风险级别 | 说明 |
| --- | --- | --- |
| `read_file` | read | 按行范围读取，返回行号 + 12 位行哈希 |
| `list_directory` | read | 目录浏览，不跟随符号链接 |
| `grep_search` | read | 优先 ripgrep，缺失时降级纯 Node 搜索 |
| `edit_file` | write | 多行精确替换 |
| `edit_file_hashline` | write | 按 line + lineHash 替换整行，锚点过期即拒绝 |
| `write_file` | write | 新建文件，默认不覆盖 |
| `git_status` / `git_diff` | read | 只读 Git 状态与差异 |
| `inspect_process` / `inspect_port` / `inspect_disk` / `inspect_memory` | read | 本机只读诊断 |
| `read_logs` | read | 读取工作区内日志尾部 |
| `run_command` | execute | 仅接受 program + args 数组；可 `runInBackground` 转入后台（见 8.5） |
| `correlate_code_runtime` | read | 日志异常 → 代码帧 → Git 变更的确定性关联 |
| `hybrid_search` | read | 关键词 / 结构 / 语义三层检索，全离线 |
| `web_search` / `github_query` | read | 固定目标只读联网查询（DuckDuckGo HTML / api.github.com） |

### 8.2 条件注册

| 工具 | 注册条件 | 风险级别 |
| --- | --- | --- |
| `ssh_inspect` | `security.remoteHosts` 非空，或宿主应用（桌面端 SSH 面板）注入了已核对指纹的主机 | read |
| `ssh_exec` / `ssh_read_file` / `ssh_list_dir` / `ssh_write_file` / `ssh_edit_file` | 至少一台授权主机配置了 `remoteRoot`（远端工作目录） | execute / read / write |
| `lsp` | `tools.languageServers` 非空 | execute |
| `apply_workspace_edit` | 同上（与 `lsp` 同批，共享 `WorkspaceEditPreviewStore`） | write |
| `code_session` | `tools.codeExecution.enabled` | execute |
| `dap_debug` | `tools.debugAdapters` 非空 | execute |
| `browser_automation` | `tools.browserAutomation.enabled` 且配置了 `command` | execute |
| `delegate_task` | 非 Windows SRT 后端，且注入了 `delegateTask` | execute |
| `memory_search` / `memory_propose` / `memory_update` / `memory_forget` | `memory.enabled` | read / write |

### 8.3 唯一权限模式

CLI、桌面与 SDK 使用唯一的 `yolo` 权限模式，不对工具调用逐项审批。旧 CLI 配置值 `readonly`、`standard`、`trusted` 会映射到 `yolo`；旧的审批开关与工具 `allow` / `ask` 覆盖不再生效。工具级 `deny`、受保护路径、WorkspaceGuard、CommandGuard 与 fail-closed OS 沙箱仍在执行路径中。

MCP 工具因缺少宿主隔离保证而由策略层拒绝。`/plan` 通过单独的只读标记拒绝写入和命令，不构成第二个权限模式。任务计划确认和工作流显式人工审批仍由任务生命周期处理。

`workspaceMode: 'remote'`（桌面端“把远端目录作为项目打开”）只注册 `ssh_*` 与 `web_search` / `github_query` / 记忆工具，本地文件、命令与 Git 工具全部不注册。此时本地 cwd 只是 `userData/remote-projects/` 下的占位目录，用于承载会话库与配置；项目绑定的主机在注入白名单时用**用户选定的远端目录**覆盖 `remoteRoot`（面板支持从 `/` 开始浏览或直接输入任意绝对路径，`/` 本身不能作为项目根）。桌面端 Chat 为纯对话，会传空工具白名单；远端项目不能通过 Chat 调用 SSH 工具。桌面端任务模式与 Git 面板在该模式下禁用并给出明确提示。

### 8.4 隔离边界

`code_session`、`dap_debug`、`browser_automation`、`ssh_inspect` 与远端工作工具不是沙箱：它们以当前 OS 用户（或远端登录用户）权限运行，放开模式不会弹逐项确认；其输入校验、路径边界和硬拒绝不能替代 OS 隔离。详见 [安全设计](SECURITY.md) 第 9 节。

### 8.5 后台任务（Background Tasks）

后台执行补齐了 ForgeX 执行模型的一个缺口：工具并发只在同一批调用内并行，模型必须等这一批结束才能进入下一轮推理；而后台任务可以跨越多个推理轮次运行。

| 组件 | 位置 | 职责 |
| --- | --- | --- |
| `BackgroundTaskManager` | `packages/core/src/runtime/background/` | 调度、状态机、取消、通知队列、日志分页、重启恢复 |
| `background_*` 工具 | `packages/tools/src/execution/background-tools.ts` | `background_list` / `background_output` / `background_wait` / `background_stop` |
| Agent Loop 接入 | `packages/core/src/agent/agent-loop.ts` | 每轮开始注入后台事件；无工具调用且仍有阻塞任务时等待事件而不是轮询模型 |

关键语义：

- **模型显式决定**：是否后台执行由 `run_command.runInBackground` 决定，不做"慢命令关键词"自动判断——`npm test` 可能很快，而某个脚本可能跑几小时。
- **接受 ≠ 成功**：后台调用返回 `ok=true` + `taskId` + `status=running`，真正的退出码通过事件回传。
- **通知与工具结果解耦**：`tool_call_id` 仍然只对应一条 tool 消息；完成通知作为运行时事件（显式标注"非用户输入、不代表授权"）注入上下文。
- **状态机包含 `unknown`**：运行时重启时未结束的任务无法确认副作用，必须由人核对；该状态下禁止新的非只读调用，`background_stop` 是唯一的人工确认出口。
- **资源锁持有到实际结束**：调度器记录后台任务占用的资源，冲突调用被拒绝，避免"构建结果对应旧代码"。
- **日志落盘 + 截断 + 分页**：输出不直接进上下文，模型按需 `background_output(offset, maxBytes)` 读取；日志被视为不可信数据。
- **守护进程**：`daemon=true` 的任务不阻塞本轮结束（开发服务器场景），用 `background_stop` 停止。

第一版的边界（有意不做）：

- 不修改 Rust 执行器协议：TypeScript 侧持有执行 Promise 并管理取消信号；Rust/沙箱路径的输出在结束时一次性落盘，只有 Node 执行器支持实时流式写入。
- 不跨进程托管：CLI 退出后后台进程不会被新进程接管，重启后只能看到 `unknown`。
- 不做 Cron 调度与多 Agent 统一调度（后续优先级低于资源级并发与错误恢复）。

### 8.6 MCP stdio 工具

`mcp.servers` 配置的 MCP 子进程由 CLI/桌面运行时显式启动，经 `packages/integrations` 的 stdio 客户端完成握手和工具发现后，包装为 ForgeX 工具并加入同一 `ToolRegistry`。调用继续经过 `ToolDispatcher` 的参数校验、策略、审批、取消/超时、输出限制与审计。MCP 工具始终为 `privileged`、逐次审批、独占资源锁，并在 `yolo` 模式拒绝执行。

MCP 子进程以当前 OS 用户身份运行；Dispatcher 审批不构成 OS 隔离。当前只实现 stdio 客户端，不提供 MCP 服务端、HTTP/SSE、OAuth、resources 或 prompts。`forgex config` 会脱敏 MCP `env` 值。详见 [MCP 集成说明](MCP.md)。

### 8.7 Agent Skills

CLI 运行时扫描项目和用户级 `.agents/skills`、`.forgex/skills` 根目录，并由 `packages/core/src/agent/skills.ts` 校验有界的 `SKILL.md` 元数据。项目技能优先于用户技能；Agent 通过只读 `load_skill` 工具查看技能目录，并按需加载正文和 `references/` 下的单个 Markdown 文件。路径在发现和读取时都重新检查，符号链接与越界文件被拒绝。技能内容保持为不可信数据，不扩展工具、权限或沙箱；不执行脚本，也不加载 `assets/`。详见 [Skills 说明](SKILLS.md)。

