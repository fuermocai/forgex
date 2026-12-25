# ForgeX CLI

TUI-first 的 Coding + DevOps Agent。用自然语言让 Agent 读代码、改代码、跑测试、排查进程/端口/日志，并在执行写操作或命令前请求确认。

## 环境要求

- Node.js **>= 22.13.0**（依赖原生 fetch 与 AbortSignal.any）
- Git（使用 `git_status` / `git_diff` 时需要）
- 可选：ripgrep（`grep_search` 会优先使用；没有则回退到 Node 搜索）

### Windows YOLO 命令隔离

Windows 的 YOLO 模式 `run_command` 使用锁定版本 `@anthropic-ai/sandbox-runtime@0.0.83`。首次使用前，在管理员 PowerShell 中安装 SRT 沙箱：

```powershell
npx --yes @anthropic-ai/sandbox-runtime@0.0.83 windows-install --skip-profile-grant
```

安装完成后 ForgeX 会为每次 `run_command` 启动独立的 SRT helper；未安装、初始化失败或 Rust Executor 不可用时会拒绝执行。此接入目前只覆盖 `run_command`，Windows SRT 仍处于 Alpha 阶段。

如需显式使用现有 WSL 2 + Bubblewrap 后端，可在 `forgex.config.json` 的 `security` 中设置 `"windowsSandboxBackend": "wsl-bubblewrap"`，或设置环境变量 `FORGEX_WINDOWS_SANDBOX_BACKEND=wsl-bubblewrap`。

SRT 会保留授权工作区的 Windows ACL 写入授权，供后续会话复用。授权范围是 ForgeX 配置中的工作区根目录；停止使用某个工作区前，应按 SRT 的 `srt-win acl forget <workspace>` 流程撤销其保留授权。`srt-win user status` 的 `persistent_grants.roots` 列出全部保留根，`srt-win acl forget --all` 清理全部。若某条记录的根目录已删除，或当前用户打不开该目录（例如由沙箱账户在 `C:\Windows\Temp` 下创建的目录），普通清理会以退出码 1 结束并保留该记录：改用管理员 PowerShell 执行 `srt-win acl forget --all --force`，`--force` 会丢弃无法定位的根的记录。避免在共享机器上授权不应被其他 SRT 会话读取的目录。

由于这些保留授权允许其他 SRT 会话读取已授权根目录，Windows 默认 SRT 模式暂不注册 `delegate_task`，避免子 Agent 的独立 worktree 被同机其他子 Agent 读取。需要 Multi-Agent 时显式切换到 `wsl-bubblewrap` 后端。

## 安装

```bash
npm install -g forgex-agent
forgex --version
```

npm 会通过 `optionalDependencies` 自动安装本次构建中实际生成的 Rust 执行器子包（`forgex-executor-<platform>-<arch>`）。Linux/macOS 找到 Rust 执行器时优先使用 Rust；没有时由受限 Node runner 启动真实的 bubblewrap / Seatbelt 后端。后端探针失败仍会拒绝执行，不会回退到裸进程。Windows SRT 仍要求 Rust 执行器。其他情况也可手动编译执行器并通过 `FORGEX_EXECUTOR` 指定路径。

## 快速开始

```bash
# 方式一：直接启动。即使尚未配置模型，也会先进入 TUI；在会话中用 /connect 或 /key 配置
forgex

# 方式二：先单独配置，会做一次连通性测试
forgex connect

# 方式三：使用 ChatGPT 计划内额度
forgex auth login
```

`forgex connect` 会将模型配置写入 `~/.forgex/config.json`，并把 API Key 保存到 `~/.forgex/credentials.json`；ChatGPT OAuth 令牌单独保存在 `~/.forgex/chatgpt-auth.json`。

`forgex auth login` 会通过系统浏览器执行 Sign in with ChatGPT，并请求用户授权使用 ChatGPT 计划额度；令牌保存在 `~/.forgex/chatgpt-auth.json`，模型配置只记录 Responses API 协议和模型名。登录成功后，`chatgpt-plan` 会加入 `models` 并设为默认模型，可在 `/models` 中查看。`forgex auth status` 查看连接，`forgex auth logout` 清除本机令牌；要撤销 OpenAI 侧的应用授权，还需在 ChatGPT 设置中管理连接。可以用 `--model <slug>` 指定模型；默认选择授权账号模型目录中排在最前的可见模型。

该授权受 OpenAI 当前支持的国家/地区与账号资格限制；在不支持的地区，授权可能在换取令牌时被拒绝。ForgeX 不绕过这些限制。

如果只想用环境变量，也可以完全不建配置文件——启动时会按 Key 自动识别 Provider：

```bash
export DEEPSEEK_API_KEY=sk-xxx   # 自动使用 https://api.deepseek.com + deepseek-flash
forgex

# 也支持 DASHSCOPE_API_KEY / OPENAI_API_KEY
# 自定义端点仍用 FORGEX_BASE_URL / FORGEX_MODEL / FORGEX_API_KEY（或 forgex connect）
```


## 运行时文件改动

聊天、`--plain`、`chat --prompt` 和 `run` 会在文件写入成功后显示局部差异。左列是修改前的行号，右列是修改后的行号，`-` 表示删除，`+` 表示新增。TUI 还会用红绿两色标记。任务模式把预览写到标准错误流，`--json` 不追加预览。

支持 `edit_file`、`edit_file_hashline`、`write_file` 和已应用的 `apply_workspace_edit`。每个文件最多预览 40 行，长行会省略。读取文件、命令间接改动、审批被拒或写入失败时不生成差异。敏感文件、无法读取旧内容或行数过多的整文件覆盖可能只显示摘要。预览会遮盖常见凭据，分享终端记录前仍需检查内容。

## TUI 命令

在 TUI 输入框中输入：

| 命令 | 作用 |
| --- | --- |
| `/models` | 查看已配置模型、切换任务角色或检查连通性 |
| `/models role <角色> [model-id]` | 切换 default/cheap/reasoning/coding/vision 角色 |
| `/models check <model-id>` | 检查凭据并测试模型连通性 |
| `/mode [模式]` | 查看/切换权限模式（readonly / standard / trusted / yolo），`Shift+Tab` 循环 |
| `/plan` | 进入/退出计划模式：只读分析，不改文件、不执行命令 |
| `/connect` | 配置 Provider、API Key、模型，并测试连通性 |
| `/key <API Key>` | 保存 API Key（持久化到凭据文件，重开会话仍可用） |
| `/context` | 查看当前上下文 token 估算 |
| `/sessions`、`/session` | 打开当前工作区会话选择器；用 ↑/↓ 选择，Enter 切换，Esc 返回 |
| `/session current` | 查看当前会话标题 |
| `/session <序号或 id>` | 直接切换会话 |
| `/workers`、`/worker <id>` | 查看本地 worker 状态、资源用量和摘要 |
| `/steer <id> <指令>`、`/cancel-worker <id>` | 指引或取消运行中的 worker |
| `/retry-worker <id>`、`/wait-worker <id>` | 重试或等待 worker |
| `/memory ...` | 查看、搜索、修改、导出和审核项目记忆 |
| `/help` | 查看帮助 |
| `/exit` | 退出（`/quit` 同义） |

任务运行中按 `Ctrl+C` 取消任务；空闲时按 `Ctrl+C` 退出。审批面板中按 `Ctrl+C` 视为拒绝。

输入框编辑：`←`/`→` 移动光标，`Backspace`/`Delete` 删除光标前一个字符，`Ctrl+A`/`Ctrl+E` 跳到行首/行尾，`Ctrl+U` 清空整行。

## CLI 子命令

```bash
forgex connect                 # 配置模型连接
forgex auth login              # 登录 ChatGPT 并授权计划用量
forgex auth status             # 查看 ChatGPT 连接状态
forgex auth logout             # 清除本机 ChatGPT 令牌
forgex                          # 启动 TUI（非 TTY 时自动纯文本模式）
forgex run "检查端口 8080"       # 单次任务
forgex run --json "..."         # JSON 输出
forgex run "修复空指针" --worktree  # 在独立 Git worktree + 分支中执行，产物可审阅
forgex task list|show|diff|clean  # 审阅/清理 worktree 任务产物
forgex task usage [--limit 50]    # 汇总最近任务的 tokens；传入两个 USD/1M token 费率可估算费用
forgex workflows                 # 列出内置工作流
forgex workflows feature-dev     # 查看工作流阶段
forgex run "实现功能" --workflow feature-dev --requirements
forgex skills list               # 列出工作区与用户级 Skills
forgex skills validate           # 校验可发现的 Skill 目录和元数据
forgex sandbox                  # 查看沙箱能力（区分工作区隔离 / 资源限制 / OS 级隔离）
forgex doctor                   # 环境自检
forgex tools                    # 列出内置工具
forgex sessions                 # 查看历史会话
forgex config                   # 查看最终生效配置（Key 脱敏）
forgex policy explain [--json]  # 查看生效权限矩阵（模式 × 风险级、审批开关与覆盖项）
forgex rpc                      # 启动 stdio JSONL RPC 服务
```

`forgex run` 支持 `--session <id>` 继续历史会话，`--yes` 自动批准本次需要人工确认（ask）的调用；它不能覆盖策略 `deny` 或硬拒绝，也不改变沙箱隔离级别（仅建议在隔离环境使用）。
`forgex task usage` 默认不估算费用；可显式传入输入和输出费率，例如
`forgex task usage --limit 50 3.00 15.00`（分别为 USD/1M 输入 tokens 和 USD/1M 输出 tokens，费率应用于所列所有模型）。
历史任务没有完整输入/输出 token 明细、明细未持久化或无法与任务总量核对时，会标为不可估算；不会用总 tokens 猜测输入/输出比例。
任务闭环会生成计划、逐步执行并运行项目质量门禁（如 `npm test`），最终状态以 JSON 输出与
`forgex task list` 为准：`completed` / `unverified` / `failed` 等；`unverified` 表示项目没有可运行的
门禁命令，不能当作验证通过。
`--worktree` 只隔离工作区与改动（独立 worktree + 分支，产物用 `forgex task diff` 审阅），
仓库有未提交改动时会直接拒绝，不会 stash/reset。
`delegate_task` 只在实际会话运行时注册；静态 `forgex tools` 清单不会列出没有执行器的动态工具。会话式 Agent 可一次提交多个独立任务，每个子 Agent 从派发时的 Git 快照创建单独 worktree，完成后返回状态、改动路径和 patch 预览；patch 完整文件默认保存在 `.forgex/subagents/`（与事件日志同目录），不会自动合并回父工作区。父工作区可以有未提交和未跟踪改动，所有 worker 共用同一派发基线。文件工具的读写根限制为 worker 自己的 worktree；命令仍走当前执行策略与审批，worktree 不会限制进程访问外部文件或网络。

父 Agent 对 `delegate_task` 的审批通过后，worker 使用内部 `yolo` 权限模式，不再逐项弹出写入/命令审批。CommandGuard/PolicyEngine 硬拒绝规则以及文件工具的保护路径和 WorkspaceGuard 检查仍然生效；命令进程仍可能访问 worker 目录之外的文件或网络，请只委派可信任务。

子 Agent 并发通过 `agent.subagentMaxConcurrency` 配置，默认 `3`，可设为 `0` 表示不设并发上限；最大配置值为 `32`。子 Agent 不会继续派生子 Agent。包含 Git 子模块或配置了外部 Git clean/smudge/process filter 的仓库会拒绝派发，避免生成不完整快照或运行仓库配置的外部程序。Git worktree 只隔离工作目录，不是 OS 沙箱，也不限制进程访问工作区以外的文件或网络。

### MCP stdio 工具服务器

CLI 可通过 `mcp.servers` 启动 MCP stdio 工具服务器，并把发现的工具注册到现有 `ToolDispatcher`。`chat`、`run`、`rpc` 及桌面运行时会显式连接；未配置服务器时不启动子进程。配置示例、环境变量白名单、超时范围及平台限制见 [MCP 集成说明](../../docs/MCP.md)。MCP 子进程以当前用户权限运行，工具需要逐次人工审批且 `yolo` 模式拒绝调用；`forgex config` 会将 `env` 值脱敏显示。当前不提供 MCP server、HTTP/SSE、OAuth、resources 或 prompts。

### Skills (`SKILL.md`)

CLI 和桌面 Agent 会发现 `.agents/skills`、`.forgex/skills` 项目目录及对应用户目录，把名称和描述放入 `load_skill` 工具目录；相关任务需要技能时再读取 Markdown 正文，正文需要补充信息时可按需读取 `references/` 下的 Markdown 文件。技能正文与引用文件按不可信本地内容处理，不能改变权限或工具访问。当前不运行捆绑脚本，也不加载 `assets/` 文件；完整目录和限制见 [Skills 说明](../../docs/SKILLS.md)。

`forgex skills list [--json]` 显示与当前有效配置一致的项目和用户技能；`forgex skills validate [--json]` 检查可发现的 `SKILL.md` 及其引用目录，发现无效、重复、越界、缺文件、引用文件不安全或超限条目时返回退出码 `1`。可用 `--config <path>` 指定配置；`list` 会显示有效技能并把发现阶段的诊断警告写到标准错误。

`forgex workflows [<id>]` 可查看内置工作流。`run --workflow <id>` 会按工作流节点依赖顺序执行：CLI 在副作用发生前检查节点工具是否已注册、节点是否声明工具以及当前审批通道是否可用；任务/验证节点按节点声明的工具白名单执行，并复用步骤验收、预算与检查点。工作流中的人工审批节点必须由人工确认，`--yes` 不能替代；当前含 `condition` 条件分支的工作流会在预检阶段被拒绝。`run --requirements` 根据计划生成需求分析与验收标准草案，并将追踪记录写入事件日志；模型生成的验收标准全部标记为未批准，不会伪装成用户确认，也不会阻止当前任务执行。

## Stdio RPC

`forgex rpc` 在标准输入和标准输出上运行 JSONL 协议，供 Python、Go 等宿主进程控制当前 CLI Agent。一个 RPC 子进程绑定一个工作区和一个运行时；模型、权限和配置在启动时读取。

```bash
forgex rpc [--config <path>] [--mode readonly|standard|trusted|yolo] [--session <id>] [--plan]
```

标准输出只包含协议记录，诊断日志写到标准错误。协议提供 `run`、`abort`、输入排队、计划模式、模型角色、消息与会话管理，以及最近一轮指标查询。审批请求会作为 `approval_request` 消息推送；客户端未在配置的审批时限内答复时，审批会被拒绝。RPC 运行继续使用当前 Dispatcher 的策略、路径校验、审批、审计、取消和沙箱执行链。

此接口运行单 Agent 对话，不执行 `forgex run` 的任务计划与质量门禁闭环。当前不支持通过 RPC 注册语言自定义工具或手动压缩上下文。Python 和 Go 客户端位于 `sdks/python` 与 `sdks/go`，详见各自 README。

## 配置

默认路径：`~/.forgex/config.json`

```json
{
  "model": {
    "baseUrl": "https://api.deepseek.com",
    "apiKeyEnv": "DEEPSEEK_API_KEY",
    "model": "deepseek-flash",
    "contextWindow": 1000000,
    "maxOutputTokens": 8192
  }
}
```

支持 OpenAI-compatible Chat Completions、原生 Anthropic Messages，以及使用 Sign in with ChatGPT 令牌的 OpenAI Responses。ChatGPT 计划授权只向 `https://api.openai.com/v1/responses` 发送请求；请求使用流式传输并设置 `store: false`。Provider 预设见 `forgex connect`。多个模型可在 `models` 中配置，并通过 `modelRoles` 为不同任务指定模型：

```json
{
  "models": [
    {
      "id": "main",
      "baseUrl": "https://api.example.com/v1",
      "apiKeyEnv": "FORGEX_API_KEY",
      "model": "coding-model",
      "contextWindow": 128000,
      "maxOutputTokens": 8192,
      "capabilities": ["chat", "coding", "reasoning"],
      "costTier": 3,
      "speedTier": 3
    }
  ],
  "modelRoles": {
    "default": "main",
    "coding": "main",
    "reasoning": "main"
  }
}
```

旧式 `model` 配置仍然可用。`/models check <model-id>` 可在实际任务前检查连通性；凭据只从指定环境变量或现有凭据文件读取。

为限制超大数组的配置校验开销，`models`、`security.remoteHosts`、`tools.languageServers` 和 `tools.debugAdapters` 最多各 64 项；`security.workspaceRoots` / `writableRoots` 最多 32 项，`allowedPrograms` 最多 128 项。远程主机的 `aliases` 最多 64 项、`allowedPaths` 最多 128 项；verification 命令最多 32 项，每条 `args` 最多 256 项。超出上限的配置会被拒绝。

ChatGPT 计划授权是本地开源工具的 Sign in with ChatGPT 流程，用户需在浏览器中同意 `chatgpt.tokens.use.direct` 权限。访问令牌到期后 ForgeX 会刷新并原子更新本机凭据。它只提供模型推理授权，不会启动 Codex Harness；ForgeX 继续使用自己的 Agent Runtime、工具权限和沙箱策略。远程托管或商业部署的授权资格应按 OpenAI 当前接入说明另行确认。

### Worker Hub 与 Advisor

父 Agent 可将独立任务派发给本地 worker。每个 worker 在隔离 Git worktree 中运行，Hub 提供状态、进度、用量、摘要和 transcript 查看，以及 steer/cancel/retry/wait 控制；产物需要审阅，不会自动合并。Hub 仅管理本地父子 Agent，不提供远程实时共享会话。

Advisor 默认关闭。启用后可按轮检查计划、工具调用、工具结果和最终答复，输出提醒或阻塞意见；Advisor 失败或超时不会阻塞主 Agent。可用 `advisor.modelId` 指定已配置模型，否则使用 reasoning 角色或默认模型。

仓库上下文检索默认关闭。设置 `agent.autoRepositoryContext` 为 `true` 后，主 Agent 每轮会通过只读 `hybrid_search` 检索当前工作区，并把最多 6 条、约 5,000 字符的命中作为不可信上下文提示。检索仍经过工具分发、工作区校验、策略和审计；显式工具白名单未包含 `hybrid_search` 时不会运行，策略要求审批时仍会请求审批。

### 项目记忆

项目记忆默认开启，按工作区隔离，默认写入启动目录下的 `.forgex/memory.jsonl`。设置 `memory.enabled` 为 `false` 可完全关闭记忆读写；`autoRecall` 可单独关闭召回，`autoSave` 默认关闭。以 `记住：...` 或 `remember: ...` 开头的明确陈述会生成待审核候选，不会直接成为长期记忆。审核命令：

```text
/memory candidates
/memory approve <candidate-id>
/memory reject <candidate-id>
```

`/memory list|search|show|edit|forget|export` 用于管理当前工作区的记忆；`/memory clear confirm` 软删除当前工作区活动记忆并保留历史。修正会创建新版本并标记旧版本为 superseded。敏感内容会被过滤，写入会保留来源和证据引用。

### 编码与外部工具

- LSP 支持诊断、符号、定义、引用、hover、code actions 和 rename；WorkspaceEdit 先显示逐文件 diff，再由独立写入工具申请审批后应用。
- 可配置持久 Python/JavaScript 会话和 DAP adapter；每次执行/调试操作需审批，输出限长。它们以 ForgeX 当前 OS 用户权限运行，不是 OS 沙箱。
- `web_search` 使用 DuckDuckGo，`github_query` 只读查询 GitHub API。浏览器自动化默认关闭；启用时要求配置浏览器和精确主机 allowlist，使用无凭据临时 profile，每次操作都需审批。
- 高风险工具的完整审批预览必须可核对；预览过长或需要脱敏时会拒绝操作。

## 安全说明

- 审批按「模式 × 工具风险级」判定，不是所有写操作都会弹窗：默认 `standard` 模式下，`write_file`、`edit_file`、`edit_file_hashline` 会直接修改授权工作区内的代码文件；其他写入工具（如 LSP `apply_workspace_edit`、`ssh_write_file`、记忆写入）与命令执行仍需人工审批。设置 `security.requireApprovalForWrite: true` 可恢复逐次写入审批；`requireApprovalForExecute: false` 可关闭标准模式的命令审批。
- `readonly` 拒绝全部写入与执行；`trusted` 放行写入，命令与高权限操作仍按配置审批；`yolo` 关闭审批，但硬拒绝规则、受保护路径与执行层沙箱检查仍然生效。
- 受保护路径（默认 `.git`、`.forgex`、`.env`、`.env.local`、`.env.production`、`.ssh`、`node_modules`）与硬拒绝程序在任何模式下都拒绝，配置无法放宽。
- 运行 `forgex policy explain [--json]` 查看当前生效的模式 × 风险级矩阵、审批开关与实际覆盖项；矩阵由运行时同一个 `PolicyEngine.evaluate()` 计算。
- 审计日志写入 `~/.forgex/audit.jsonl`，敏感字段会脱敏。
- 会话、审计、指标与任务状态默认保存在当前工作区的 `.forgex/events.jsonl`。
- 临时目录 / Git worktree 只隔离文件视图；Rust 执行器或受限 Node runner 只提供超时、输出限额与进程树清理——
  都**不是** OS 沙箱。OS 级隔离由 Linux bubblewrap、macOS Seatbelt 或 Windows SRT / WSL 2 bubblewrap 提供，需满足对应后端的可用性检查；
  平台不支持或后端不可用时，不可信代码执行（`trustLevel: untrusted`）一律拒绝，不降级、不静默裸跑。
- 命令白名单不是内核级沙箱；不要在不可信目录中随意授予执行权限。

### 验证 Linux/macOS Node 回退

ForgeX 1.0.5 及之后版本可用以下命令对单次调用禁用 Rust 执行器发现，无需删除系统中已有的执行器：

```bash
FORGEX_EXECUTOR=/tmp/forgex-no-executor "$(npm prefix -g)/bin/forgex" sandbox --json
```

先确认该安装路径运行的是 1.0.5 或更新版本。Linux 预期报告 `rustExecutor.available=false`、`osSandbox.available=true`、`osSandbox.mechanism="bubblewrap"`，并且 `osSandbox.details.execution_runner="node-sandbox-runner"`；macOS 的机制应为 `seatbelt`。此命令会实际运行沙箱探针。`FORGEX_EXECUTOR` 只对该命令生效；若后端缺失或探针失败，`osSandbox.available` 会是 `false`。

## 本地编码计划的收敛与预算

CLI 在普通 compact 计划中确认末步绑定唯一显式配置的 tests 命令、且依赖覆盖所有本地源码步骤后，才启用计划级写入预留。后续步骤的额度从当前可用量中扣一次。写入前按已校准的输入估算与本轮实际输入的较大值，加本轮输出和 1,024 tokens，给正常收尾留出空间。末步由运行时调度，无需另留一轮模型调用来发起测试。下一次请求仍按实际构造的消息、工具定义和可用输出额度重新准入。token_admission 表示预计空间不足，实际消耗以预算账本为准。

计划生成时优先把同一目标的读取和批量修改放在同一步。每个目标仍独立验收，跨文件依赖保留先后顺序。只读步骤仍可用于探索。跨步骤传递已观察到的文件元数据，直接交接目标源码前经 Dispatcher 重读并核对哈希。模型能看到其他待改目标，但不能据此扩展当前步骤权限。

隔离的源码步骤只在构造请求时压缩历史。若请求中有后续完整读取，才移除运行时追加的同路径源码。纯读取批次中，内容、哈希和锚点均一致的完整读取可共享正文。大段 edit_file 参数只有在成功修改且后续保留的完整读取与写入结果路径和哈希相符时才改为历史摘要。原始调用和工具结果不变。后续写入尝试会使先前检查提示失效，检查点与自动修复排除 test.js 等测试入口。模型仍须正常结束，步骤验收和最终质量门禁照常执行。

### 写入后的步骤核对

在上述已绑定测试的 compact 计划中，modify 步骤使用 file_changed 验收时，单次 edit_file 或 edit_file_hashline 确认修改目标、返回有效内容哈希且本轮没有失败检查点，下一轮模型请求进入核对阶段。该轮不提供工具，仍计入原任务的模型调用、迭代和 Token 预算。模型必须正常停止，回复以一个标记和空格开头，并给出理由。

- STEP_READY 表示模型已核对当前步骤。之后仍需通过步骤验收、计划末尾测试及最终质量门禁。
- STEP_VERIFY 只用于之前有检查点、当前版本仍待复验的情况。模型须说明修改依据，后续确定性测试仍必须通过。此时回复 STEP_READY 会被拒绝。
- STEP_CONTINUE 表示发现具体遗漏或必要证据缺失。下一轮恢复原有工具白名单，模型需要调用工具处理缺口。再次满足写入条件后重新核对。
- STEP_BLOCKED 表示模型无法安全完成。阻塞或核对期间提出工具调用会使步骤失败。格式无效时每步允许一次无工具的重新核对，按正常请求计费，仍无明确结论则失败。输出截断及预算终止仍按原有失败路径处理。

初次修改前，若同时有精确编辑和 Hashline 权限，首次完整读取超过 32 行的文件时，模型收到全部原文，暂缓发送逐行哈希。需要锚点时可再次读取相应范围。原始工具结果保持完整。若单独读取目标文件且完整内容与哈希均和此前读取相同，下一轮优先提供原有编辑工具。缺少依赖或范围时，模型可回复 STEP_NEED_READ 加理由恢复读取。每步最多提示一次。

末个符合条件的源码步骤通常提供两次建议性检查。若两次都确认失败，仅对随后首次符合条件的全新内容哈希增加一次检查。仍通过原有调度器执行并计入预算。失败后只读操作不能清除失败状态。注册表参数校验失败、明确在写入前拒绝的旧文本不匹配或失效锚点不会单独导致后续版本失去检查资格。

检查点失败时保留工具供纠错。若 edit_file_hashline 明确报告锚点过期，需要重新读取覆盖失效范围的完整行段，文件缩短时允许读到新的文件末尾。若单次 edit_file 在目标上明确报告 oldText 不存在，且步骤授权 read_file，运行时暂时只提供已授权的 read_file 和 grep_search。工具可根据多行原文给出 suggestedRead 范围，候选位置不能用于模糊写入。读取同一目标的完整非空行段后恢复编辑权限。未知副作用会中止该步骤，禁止自动重试。

本地合成样本包含 150 行、3,979 个 ASCII 字符的源码，交接一次并在同一批次完整读取两次。未加入系统提示、工具定义和行哈希时，measureRequest 估算输入从 3,281 降至 1,227 tokens。该样本仅衡量重复正文的投影效果，无法推断真实任务的调用次数或总费用。

## 链接

- 仓库：<https://github.com/fuermocai/forgex>
- 问题反馈：<https://github.com/fuermocai/forgex/issues>

## License

MIT
