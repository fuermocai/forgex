# ForgeX

ForgeX 是面向本地代码库与 DevOps 工作流的 Coding Agent。模型层支持 OpenAI-compatible Chat Completions、Anthropic Messages，以及通过 Sign in with ChatGPT 使用本机 ChatGPT 计划额度的 Responses API；CLI 提供交互式会话与可恢复的单次任务运行。

ForgeX 自己维护 Agent Runtime、工具权限、任务 Harness、预算治理和恢复流程。系统命令和第三方基础设施仍受平台沙箱能力、配置与用户审批约束。

## 当前状态

- **CLI** 是主要使用入口，提供 TUI、纯文本会话、单次任务、配置、诊断和任务审阅命令。
- **任务 Harness** 编排计划、逐步执行与验证、质量门禁、可选的一次修复，以及阶段快照。
- **子 Agent** 使用独立 Git worktree；父子 Agent 共用任务级 Token、工具调用、时长与并发预算。
- **桌面应用** 位于 `apps/desktop`，处于预览阶段；“任务”视图复用 CLI 的任务执行、验收与恢复流程。
- 项目包含 Rust Executor 和多个可选平台沙箱后端。它们的可用性取决于平台与运行时探测；Git worktree 本身不提供 OS 级隔离。

## 产品边界

ForgeX 只做一个楔子：**受控内网里的运维 + 改码 Agent**。核心是本地改码、`run_command`、SSH 远端检查/执行、DevOps 诊断，以及贯穿始终的审批、审计与策略解释。

浏览器自动化、代码执行会话、DAP、MCP、LSP、工作流/自治编排属于实验性能力，默认关闭；MCP 仅支持 stdio，且子进程不受 ForgeX 沙箱隔离。完整边界、非目标与版本决策规则见 [产品边界](docs/PRODUCT-SCOPE.md)。

## 平台支持

- CLI：Windows / Linux 为主要支持平台；macOS 基础编码功能仍为预览，本机 DevOps 诊断暂不支持。
- Desktop：当前仅提供 Windows x64 安装包；其他平台不要视为已验证支持。
- OS Sandbox：按本机探针结果启用，Windows SRT 为 Alpha；远程 SSH 命令不受本地 OS Sandbox 隔离。
- 发布前门禁、安装验证与维护者操作见 [Release checklist](docs/RELEASE-CHECKLIST.md)。

## 安装

### npm

需要 Node.js 22.13 或更高版本：

```bash
npm install -g forgex-agent
forgex --version
forgex connect
```

安装时会通过 `optionalDependencies` 自动安装 Rust 执行器子包（`forgex-executor-<platform>-<arch>`）。Linux/macOS 找不到该子包时，OS 沙箱可由 Node runner 启动真实的 bubblewrap / Seatbelt 后端，并继续执行超时、输出限额与进程组清理；Windows SRT 仍需要 Rust 执行器。所有平台都必须通过真实沙箱探针，后端缺失或探针失败时仍按 fail-closed 拒绝执行，不会裸跑目标命令。

`forgex connect` 会引导配置模型端点和凭据。API Key 可通过环境变量提供，避免把密钥写入项目文件。

本机开源使用也可运行 `forgex auth login`，在浏览器中登录 ChatGPT 并授权计划用量；访问令牌保存在用户目录的 ForgeX 凭据文件中，不会写入项目配置。登录成功后，ChatGPT 计划模型会加入模型目录并设为默认模型。该授权受 OpenAI 当前支持的国家/地区与账号资格限制；ForgeX 不绕过这些限制。

### 从源码运行

需要 Node.js 22.13 或更高版本和 pnpm 9 或更高版本；Rust 工具链仅在构建 Rust Executor 时需要。

```bash
git clone https://github.com/fuermocai/forgex.git
cd forgex
pnpm install
pnpm build
node apps/cli/dist/main.js
```

Windows PowerShell 可使用 `pnpm.cmd`。仓库也提供平台安装脚本，见 `scripts/install-cli.ps1` 和 `scripts/install-cli.sh`。

## 快速开始

```bash
forgex                         # 进入 TUI
forgex chat                    # 交互式会话
forgex chat --prompt "分析并修复登录问题"
forgex run "修复并验证登录问题"
forgex run "大型迁移任务" --budget extended
forgex rpc                    # 为 Python、Go 等宿主提供本地 JSONL Agent 接口
forgex doctor                  # 检查运行环境
forgex sandbox                 # 查看当前沙箱能力
```

`forgex rpc` 以子进程方式运行 CLI Agent，通过标准输入输出传输 JSONL 请求和事件；模型、工作区与权限沿用启动时的 ForgeX 配置。Python 和 Go 客户端分别位于 `sdks/python` 与 `sdks/go`。该接口提供单 Agent 对话，不包含 `forgex run` 的任务 Harness 和质量门禁。

ForgeX 支持通过 stdio 连接配置的 MCP 工具服务器，并将远端工具注册到现有 `ToolDispatcher`。此连接会在 CLI/桌面运行时显式启动；MCP 进程以当前用户权限运行，工具逐次审批且 `yolo` 模式拒绝调用。子进程默认不继承模型/API 凭据，额外环境变量需按服务器显式放行。当前没有 MCP 服务端或 HTTP/SSE transport；`forgex config` 会脱敏显示 MCP 环境变量值。配置和安全边界见 [MCP stdio 集成](docs/MCP.md)。

CLI 与桌面端支持按需加载 Agent Skills：会扫描项目和用户级 `SKILL.md`，只在工具目录暴露名称与描述，匹配任务时再加载正文；正文需要补充信息时，可按需读取 `references/` 下的 Markdown。技能内容仍受现有指令优先级与权限边界约束；当前不执行捆绑脚本或加载资产文件。目录、格式和限制见 [Skills 说明](docs/SKILLS.md)。

用 `forgex skills list` 查看当前工作区和用户技能，用 `forgex skills validate` 检查技能目录与元数据；两者都支持 `--json` 和 `--config <path>`。

单次任务可以用 `--plan` 只生成计划，用 `--yes` 自动批准本次需要人工确认（ask）的调用（策略 `deny` 与硬拒绝不受影响，也不改变沙箱隔离级别），用 `--worktree` 在独立 Git worktree 中工作，或用 `--repair` 显式允许质量门禁失败后进行一次受限修复和一次门禁重跑。项目测试、类型检查或构建未通过时，任务不会被报告为已验证完成；没有可执行测试时，门禁会报告 `unverified`。

## 任务恢复与预算

`forgex run` 和 `forgex chat --prompt` 通过统一 Harness 执行任务闭环。每个步骤由任务执行器运行并按验收规则核验；任务和预算快照记录在事件存储中。

```bash
forgex task list
forgex task diagnose <runId>
forgex task reconcile <runId>
forgex task resume <runId>
```

遇到执行中断或副作用结果未知时，恢复流程要求先诊断；需要时由用户通过 `reconcile` 核对步骤结果，ForgeX 不会擅自重放不确定的操作。

任务预算默认关闭（不限制单回合的累计 Token、工具调用、迭代次数与时长）。需要上限时可在 `forgex.config.json` 的 `agent.taskBudget` 中显式配置，例如 90 分钟、250,000 Token、500 次工具调用、120 次模型迭代和 4 个并发 Worker；配置后每个回合的累计用量超过任一上限即中止。`forgex run` 仍可通过 `--budget extended` 使用扩展档：4 小时、1,000,000 Token、2,000 次工具调用、480 次模型迭代和 6 个并发 Worker。恢复任务会继续使用持久化用量；只有缺少旧版预算快照的任务才可在核对历史用量后显式使用 `--reset-budget`。

## 配置示例

默认配置位置是用户目录下的 `~/.forgex/config.json`。也可以在项目根目录创建 `forgex.config.json`，或使用 `--config <path>` 指定配置文件。

```json
{
  "model": {
    "baseUrl": "https://api.example.com/v1",
    "apiKeyEnv": "FORGEX_API_KEY",
    "model": "coding-model",
    "contextWindow": 128000,
    "maxOutputTokens": 8192
  },
  "security": {
    "mode": "standard",
    "workspaceRoots": ["."]
  },
  "agent": {
    "autoRepositoryContext": true,
    "subagentMaxConcurrency": 3,
    "taskBudget": {
      "maxDurationMs": 5400000,
      "maxTokens": 250000,
      "maxToolCalls": 500,
      "maxIterations": 120,
      "maxConcurrentWorkers": 4,
      "maxTotalWorkers": 64
    }
  }
}
```

设置对应凭据环境变量，例如 `FORGEX_API_KEY`。配置加载器会校验字段；无效配置会报错，不会静默降级。CLI、Agent、工具和审批应使用同一工作区配置及策略边界。

`agent.autoRepositoryContext` 默认关闭。启用后，主 Agent 会在每轮前经由只读 `hybrid_search` 检索当前工作区，并将最多 6 条、约 5,000 字符的命中作为不可信上下文提示；检索仍经过工具分发、工作区校验、策略和审计，且受工具白名单限制。策略要求审批时仍会请求审批。

API Key 取值优先级：`~/.forgex/credentials.json`（`/connect`、`/key` 写入）> 环境变量 > 配置文件明文。凭据文件代表用户在 ForgeX 内的显式配置，会覆盖终端里遗留的同名环境变量，避免「重新配置后仍被旧 Key 盖掉」。

需要指定 OpenAI-compatible 服务的缓存路由分组时，可在 `model` 或 `models[]` 对应项中配置 `promptCacheKey`。ForgeX 会将它作为 `prompt_cache_key` 发送；默认不发送该字段。只有确认服务支持此参数时才配置。缓存命中 Token 会在 TUI 指标中单独显示，但仍计入上下文和任务 Token 预算。

## 安全与隔离

- 工具参数先经 Schema 校验，再进入权限策略、审批和审计流程。
- 命令通过结构化程序名与参数执行；不要把不可信输入拼成 Shell 命令。
- `readonly`、`standard`、`trusted` 和 `yolo` 控制 ForgeX 的策略与审批行为；`yolo` 不会关闭硬性拒绝规则。默认 `standard` 只自动放行授权工作区内的 `write_file` / `edit_file` / `edit_file_hashline`，其他写入与命令执行仍需审批；运行 `forgex policy explain` 查看当前生效矩阵。
- 不可信代码要求已探测成功的 OS 沙箱；能力缺失或探测失败时，执行会被拒绝。
- Linux、macOS 和 Windows 使用不同沙箱后端。Windows 原生 SRT 后端仍处于 Alpha，当前主要用于 `run_command`；在 Windows SRT 配置下，子 Agent 功能会受限。运行 `forgex sandbox` 查看本机实际能力。
- Git worktree 只隔离文件改动与分支，不隔离进程、网络或工作区外文件访问。子 Agent 的 patch 需要审阅，不会自动合并。
- 项目记忆、会话和审计数据可能包含项目内容，应按项目数据策略保护。

详见 [安全设计](docs/SECURITY.md) 和 [架构说明](docs/ARCHITECTURE.md)。

## 仓库结构

| 路径 | 职责 |
| --- | --- |
| `apps/cli` | CLI 命令、TUI、配置和任务 Harness 装配 |
| `apps/desktop` | Electron 桌面应用（预览），含 CLI 任务 Harness 界面 |
| `packages/core` | Agent Loop、上下文、任务计划与执行、记忆和预算账本 |
| `packages/tools` | 文件、命令、Git、浏览器、LSP、DAP、代码会话等工具 |
| `packages/security` | 工作区守卫、命令策略、权限与审批支持 |
| `packages/sandbox` | 沙箱能力探测及平台 Provider |
| `packages/models` | 模型 Provider、路由与模型配置类型 |
| `packages/shared` | 公共类型、错误、日志与运行时协议 |
| `packages/recovery`, `packages/workflows` | 恢复与工作流相关能力 |
| `packages/devops`, `packages/integrations` | DevOps 诊断及外部集成 |
| `crates/executor` | Rust 命令执行器 |
| `eval/task` | 任务闭环评测工具 |

## 开发与验证

```bash
pnpm install
pnpm build
pnpm test              # 单元测试（并行）
pnpm test:integration  # 真实 worktree / 子 Agent / 沙箱 / MCP（串行）
pnpm test:all          # 提交前完整集合，CI 与发布门槛使用
pnpm eval:task:selftest
```

Rust Executor：

```bash
cargo build --release --manifest-path crates/executor/Cargo.toml
cargo test --manifest-path crates/executor/Cargo.toml
```

修改后优先运行与改动相关的测试，再根据改动范围运行全量构建和测试。Agent 参与开发前应先阅读根目录的 [AGENTS.md](AGENTS.md)。

## 文档

- [开发 Agent 指南](AGENTS.md)
- [测试与发布稳定性](docs/TESTING.md)
- [安全设计](docs/SECURITY.md)
- [架构说明](docs/ARCHITECTURE.md)
- [CLI 指南](apps/cli/README.md)
- [任务闭环评测](eval/task/README.md)

## License

MIT
