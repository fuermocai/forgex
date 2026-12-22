# ForgeX 开发指南

## 1. 环境要求

- Node.js >= 22（使用 `AbortSignal.any`、原生 fetch）
- pnpm >= 9（仓库使用 pnpm workspace）
- Rust stable（仅构建 `crates/executor` 时需要）
- ripgrep（可选；缺失时 `grep_search` 自动降级为纯 Node 搜索）
- git（可选；`git_status` / `git_diff` 需要）

## 2. 常用命令

```powershell
pnpm install
pnpm build            # tsc -b（Project References，含类型检查）
pnpm typecheck        # 同 build
pnpm test             # vitest run（packages/*/test + tests/**）
pnpm test:watch       # vitest 监听模式
pnpm eval:task:selftest   # 任务闭环评测自检（不调用真实模型）
pnpm eval:task        # 任务闭环评测
pnpm bench -- --tasks 20
pnpm benchmark        # benchmark/run-benchmark.mjs
pnpm cargo:build      # cargo build --release
pnpm cargo:test
```

桌面端（Electron，独立于 CLI 主链路）：

```powershell
pnpm desktop:dev              # electron-vite dev
pnpm desktop:build            # typecheck + electron-vite build
pnpm desktop:package:win      # electron-builder --win nsis
```

发布相关：`pnpm build:npm`（构建主包并生成当前平台执行器子包 `dist-npm-executor/<platform>-<arch>/`）、`pnpm prepare:npm:executor`（仅生成执行器子包）、`pnpm pack:npm` / `pnpm pack:npm:dry`（打包主包与已生成的平台子包）、`pnpm publish:npm`（先发布平台子包再发布主包；平台包未齐时可用 `pnpm publish:npm -- --allow-missing-platforms` 发布已生成的平台包和主包）、`pnpm smoke:npm`（安装冒烟，含执行器子包验证）。`build:npm` 需要先有 `target/release/forgex-executor(.exe)`，可先运行 `pnpm cargo:build` 或设置 `FORGEX_EXECUTOR_BIN`。Linux/macOS 缺少 Rust 平台包时，OS 沙箱由 Node runner 启动真实后端；后端不可用或探针失败时仍拒绝不可信执行。

单独运行某个包的测试：`pnpm vitest run packages/core/test`。

## 3. 目录与职责

### 3.1 CLI 主链路直接依赖（`apps/cli/src` 有实际 import）

| 包 | 职责 | 不应包含 |
| --- | --- | --- |
| `shared` | 类型、错误码、日志、脱敏、Token 估算、协议校验、JSONL 事件存储 | 业务逻辑、文件 IO |
| `models` | OpenAI-compatible Provider（流式、tool_calls、重试）、`ModelRouter` / `RoutedModelProvider` 路由 | 工具、权限 |
| `security` | 策略、Workspace/Command Guard、审批、审计 | 工具具体实现 |
| `tools` | 工具执行体、注册表、LSP/DAP/浏览器/代码会话客户端 | 权限判定、审批 |
| `devops` | 只读系统诊断原语、SSH、Docker/K8s、日志关联 | 工具包装、权限 |
| `sandbox` | OS 沙箱 Provider（bubblewrap / Seatbelt / WSL）与能力探测 | 策略决策 |
| `core` | Agent Loop、上下文、会话、Dispatcher、计划与步骤执行、子 Agent、记忆、预算账本 | CLI 渲染 |
| `workflows` | 工作流状态机、校验、注册表与内置定义 | 任务持久化 |
| `requirement-engine` | 需求解析、分析、验收条件与追溯 | CLI 渲染 |

### 3.2 应用与执行器

| 路径 | 职责 | 不应包含 |
| --- | --- | --- |
| `apps/cli` | 配置、运行时装配、命令、TUI、任务 Harness（`task-run/`） | 业务规则 |
| `apps/desktop` | Electron 桌面预览；自带 react / ssh2，通过 IPC 与主进程通信，**不依赖任何 `@forgex/*` 包** | CLI 逻辑复用 |
| `crates/executor` | Rust 进程执行器，独立进程，仅依赖 serde | TypeScript 依赖 |

### 3.3 库包（已实现，但当前 CLI 未 import）

以下包在 `packages/` 下已实现并有测试，但 `apps/cli/src` 没有任何 import，也没有出现在 `apps/cli/package.json` 的 dependencies 中。**不要把它们的完成度等同于"已接入 CLI 主链路"**：

| 包 | 已提供的导出 | 接入状态 |
| --- | --- | --- |
| `approval` | `ApprovalManager`、审批策略、参数哈希、审批存储与审计 | 未接入；CLI 使用 `@forgex/security` 的审批实现 |
| `quality-gate` | `TestRunner`、`StaticAnalyzer`、`SecurityScanner`（可注入扫描器） | 未接入；门禁编排由 CLI 的 `task-run/production-quality-gate.ts` 自行实现 |
| `autonomous` | 执行预算、自主 runner、续跑管理 | 未接入 |
| `recovery` | CheckpointStore、RecoveryPlanner、RollbackCoordinator | 未接入；CLI 的 `task-run/recovery.ts` 自行处理恢复 |
| `orchestrator` | 依赖图、项目编排 | 未接入 |
| `observability` | TraceManager、SpanRecorder、MetricsCollector | 未接入；CLI 使用 `@forgex/core` 的指标实现 |
| `integrations` | Git/GitLab/Jenkins/CI 适配器 | 未接入 |

依赖方向只能自上而下；`shared` 不得 import 其他包。

## 4. 新增一个工具

1. 在 `packages/tools/src/<category>/` 新建文件，定义 Zod 输入 schema。
2. 实现 `ToolDefinition`：

```ts
export function createMyTool(): ToolDefinition<Input> {
  return {
    name: 'my_tool',
    description: '一句话说明用途与返回结构',
    parameters: inputSchema as unknown as ToolDefinition<Input>['parameters'],
    riskLevel: 'read',          // read | write | execute | privileged
    timeoutMs: 10_000,
    maxOutputBytes: 64 * 1024,
    tags: ['category'],
    async execute(input, ctx) {
      // 1) 路径必须通过 ctx.workspace.resolve(...)
      // 2) 不要抛异常，返回 toolOk / toolError
      // 3) 输出超过 maxOutputBytes 时保留结构并截断
    },
  };
}
```

3. 在 `packages/tools/src/index.ts` 导出，并加入 `createBuiltinTools()`。注意两种注册方式：
   - **无条件注册**：直接放进 `tools` 数组（如 `createReadFileTool()`）。
   - **条件注册**：依赖配置或外部进程的工具必须用展开语法按条件注入，避免把用不到的 Schema 发给模型。例如 `...(hasLanguageServers ? [createLspTool(...)] : [])`。如果新增条件工具，需要同时在 `create-runtime.ts` 传入对应选项。
4. 高风险工具的额外声明：`alwaysRequireApproval: true`（无视 `trusted`/`yolo` 逐次审批）、`requireCompleteApprovalPreview: true` + `maxApprovalPreviewChars`（预览不完整则拒绝执行）、`getApprovalPreview` / `getApprovalPaths`（给审批卡片提供预览）。
5. 在 `packages/tools/test/` 下新增或扩展测试（按能力分文件，不要都塞进 `tools.test.ts`）：
   - 正常路径（真实文件/系统）；
   - 权限拒绝路径（通过 Dispatcher 或 PolicyEngine）；
   - 超时/取消路径（如适用）；
   - 输出上限与截断标记。
6. 运行 `pnpm build && pnpm test`。

已有测试文件参考：`tools.test.ts`（文件/系统/命令）、`workspace-edit.test.ts`、`code-session.test.ts`、`dap-debug.test.ts`、`browser-automation.test.ts`、`web-query.test.ts`、`search-*.test.ts`、`memory-tools.test.ts`。

**禁止**在工具内部判断权限或调用审批；Dispatcher 是唯一入口。

## 5. 消息协议约束

OpenAI-compatible 服务端对 tool 消息有硬约束：

- `assistant.tool_calls[].id` 必须是非空且唯一；
- 每个 `tool_call` 必须在下一个非 tool 消息前得到一条同 `tool_call_id` 的 `tool` 消息；
- 不允许出现没有对应 `tool_call` 的孤立 `tool` 消息。

开发时：

- 新增任何"提前结束"的路径（取消、循环、最大迭代）时，必须为已发出的 tool_calls 补齐结果；
- 修改上下文压缩逻辑后，必须用 `validateMessageProtocol` 断言；
- 恢复会话时调用 `repairProtocol`，不要把非法历史直接发给模型。

## 6. 配置

优先级：默认值 < `forgex.config.json` < 环境变量 < 命令行。

配置文件搜索顺序：

1. `--config <path>`
2. `FORGEX_CONFIG`
3. `<cwd>/forgex.config.json`
4. `~/.forgex/config.json`

主要环境变量：

```
FORGEX_CONFIG      # 额外配置文件路径（优先于 cwd 与用户目录）
FORGEX_BASE_URL / FORGEX_API_KEY / FORGEX_API_KEY_ENV / FORGEX_MODEL
FORGEX_CONTEXT_WINDOW / FORGEX_MAX_OUTPUT_TOKENS / FORGEX_TEMPERATURE
FORGEX_TIMEOUT_MS / FORGEX_MAX_RETRIES / FORGEX_STREAM
FORGEX_PERMISSION_MODE / FORGEX_WORKSPACE / FORGEX_ALLOWED_PROGRAMS
FORGEX_WINDOWS_SANDBOX_BACKEND   # srt（默认）| wsl-bubblewrap
FORGEX_COMMAND_TIMEOUT_MS / FORGEX_AUDIT_LOG
FORGEX_DB_PATH / FORGEX_MAX_ITERATIONS
FORGEX_WORKTREE_ROOT             # 子 Agent worktree 根目录
FORGEX_EXECUTOR                  # Rust 执行器绝对路径
FORGEX_WSL_DISTRO                # Windows WSL 后端指定的发行版
```

以下环境变量由 Rust 执行器自身读取，不经过配置加载器：

```
FORGEX_EXECUTOR_TOKEN            # 调用方身份校验 token
FORGEX_EXECUTOR_MAX_CONCURRENT   # 执行器内并发上限
```

API Key 取值优先级：`~/.forgex/credentials.json` > 环境变量 > 配置文件明文。凭据文件由 `/connect` 与 `/key` 写入（`0600`），会覆盖终端里遗留的同名环境变量。

相对路径（工作区、数据库、审计）按**进程 cwd** 解析；工具的相对路径按**工作区根目录**解析。

## 7. 离线部署

MVP 不依赖在线 CDN 或运行时下载。离线环境准备：

1. 在联网机器执行 `pnpm install`、`pnpm build`、`cargo build --release`，保留 `node_modules`、`dist`、`target/release/forgex-executor` 与 `pnpm-lock.yaml`；
2. 将模型服务部署在内网（或本机），配置 `baseUrl` 指向内网地址；
3. 可选安装 ripgrep / git（未安装也能运行，只是功能降级）；
4. 使用 `FORGEX_API_KEY_ENV` 注入密钥；
5. 运行 `forgex doctor` 确认工作区、数据库、模型配置、诊断能力全部可用。

### Windows SRT 沙箱离线准备

Windows 上 `security.windowsSandboxBackend` 默认为 `srt`，`run_command` 会走 `@anthropic-ai/sandbox-runtime`（锁定 `0.0.83`）。离线部署需要额外准备：

1. 依赖已随 `pnpm install` 落到 `node_modules`（`@anthropic-ai/sandbox-runtime` 是 `apps/cli` 的直接依赖，不是全局工具）。
2. 首次使用前在管理员 PowerShell 执行一次安装（**需要联网或预先离线安装**）：

```powershell
npx --yes @anthropic-ai/sandbox-runtime@0.0.83 windows-install --skip-profile-grant
```

3. **Rust Executor 必须可用**：`apps/cli/src/runtime/isolated-command.ts` 在 SRT 后端下要求 Rust Executor，缺失时抛 `SANDBOX_UNAVAILABLE` 并拒绝执行，不会降级为普通进程。
4. SRT 会保留授权工作区的 Windows ACL 写入授权供后续会话复用。停用某工作区前按 SRT 的 `srt-win acl forget <workspace>` 撤销。
5. SRT 模式下 `delegate_task` 不注册（保留授权会让同机其他 SRT 会话读到子 Agent 的 worktree）。需要 Multi-Agent 时改用 `wsl-bubblewrap`：

```json
{ "security": { "windowsSandboxBackend": "wsl-bubblewrap" } }
```

### ssh2 native addon 离线处理

`ssh2` 是 native addon（通过 `node-gyp` 编译 C++ 绑定 `sshcrypto.node`），不能像纯 JS 依赖那样直接 copy `node_modules`。

三种处理方式：

**方式 A：目标机执行一次 approve-builds（最简单，推荐）**

```powershell
pnpm install
pnpm approve-builds ssh2 cpu-features
```

pnpm 的 supply-chain 安全策略默认阻止所有 build script，`approve-builds` 会弹出候选列表，选择允许 ssh2 和 cpu-features 即可。这是一次性操作，后续 `pnpm install` 不会再询问。

**方式 B：预编译二进制拷过去（适合严格离线）**

在联网开发机执行方式 A，编译好的 `sshcrypto.node` 位于：

```
node_modules\.pnpm\ssh2@<version>\node_modules\ssh2\lib\protocol\crypto\build\Release\sshcrypto.node
```

连同 `cpu-features` 的 `cpu_features.lib` / `cpu_features.dll`（Windows）一起拷到目标机对应的 `node_modules` 路径下即可。

**方式 C：关闭 SSH 远程诊断（最小依赖）**

不在 `forgex.config.json` 里配置 `security.remoteHosts`（默认空），`ssh_inspect` 工具不会注册，ssh2 依赖不会被 import。此时 forgeX 正常运行所有本机诊断能力，只是远程 SSH 禁用。

## 8. Rust 执行器

构建：

```powershell
cargo build --release --manifest-path crates/executor/Cargo.toml
```

启用方式（任选其一）：

- 通过 npm 安装时自动获取的当前平台子包 `forgex-executor-<platform>-<arch>`（位于 `node_modules/forgex-executor-<platform>-<arch>/bin/`）；
- 设置 `FORGEX_EXECUTOR=<绝对路径>`；
- 安装到 ForgeX 安装目录、`~/.forgex/bin`、用户/系统 bin 目录，或源码树内 cargo 构建产物。

协议：

```json
{"program":"node","args":["--version"],"cwd":"D:/ws","env":{"PATH":"..."},"timeoutMs":30000,"maxOutputBytes":262144}
```

返回：

```json
{"code":0,"stdout":"v22.19.0\n","stderr":"","truncated":false,"timedOut":false,"durationMs":25}
```

启动失败时 `code=null` 且带 `spawnError`。取消/超时**不会**降级重试，因为命令可能已产生副作用。

## 9. Benchmark

```powershell
pnpm build
pnpm bench -- --tasks 20
pnpm bench -- --tasks 20 --compare .forgex/bench/results/<旧结果>.json
```

Benchmark 使用本地假模型 + 真实工具：

- coding 任务：`read_file` 必须读到标记内容；
- diagnosis 任务：为每个任务申请一个刚释放的空闲端口，`inspect_port` 必须返回 `found=false`；
- 同时测量上下文压缩耗时、协议合法性、Token 估算吞吐。

结果写入 `.forgex/bench/results/*.json`，不会污染仓库。

## 10. 第三方依赖与许可证

| 依赖 | 用途 | 许可证 | 风险说明 |
| --- | --- | --- | --- |
| zod | 工具参数校验 + JSON Schema 生成 | MIT | 纯运行时校验，无网络行为 |
| ink / react | TUI 渲染（`apps/cli`） | MIT | 仅 CLI 层使用，不进入 Agent Runtime |
| JSONL event log | 会话/审计/指标/任务持久化 | Node 内置文件 API | 追加写入；索引可从事件重建 |
| ripgrep | 代码搜索 | MIT / Unlicense | 外部二进制，缺失时降级 |
| ssh2 | SSH2 协议实现（远程诊断） | MIT | **native addon**，需预编译或在目标机执行 `pnpm approve-builds ssh2` |
| @anthropic-ai/sandbox-runtime | Windows SRT 沙箱后端 | 见上游仓库 | **锁定 0.0.83**；首次使用需在管理员 PowerShell 执行 `windows-install`，未安装则 `run_command` 拒绝执行 |
| react / react-dom / react-markdown / remark-gfm | 桌面端渲染（`apps/desktop`，自带依赖） | MIT | 不进入 CLI 与 Agent Runtime |
| electron / electron-vite / electron-builder | 桌面端构建（devDependencies） | MIT | 仅开发与打包链路 |
| serde / serde_json | Rust 执行器协议 | MIT / Apache-2.0 | 仅 executor crate |
| tree-sitter | **未引入** | MIT | 结构检索改用正则实现（`search/structure-search.ts` 有说明）；引入前需评估离线构建成本 |

未使用 pi-agent-core、Claude Agent SDK、Codex SDK 等 Agent Runtime。

## 11. 排查

- `forgex doctor`：优先运行，检查 Node、配置、工作区、事件日志、rg/git、诊断能力。
- `forgex config`：确认配置来源与最终值（Key 脱敏）。
- 模型请求失败：检查 `baseUrl` 是否包含 `/v1`、网关是否要求额外 header、是否禁用 SSE。
- 工具总是被拒绝：检查 `mode`、`requireApprovalForWrite/Execute`、是否处于非交互环境（默认拒绝）。
- 端口诊断为 `found=false`：确认服务是否真的监听、是否绑定到其他地址/协议。
- 事件日志不可读：确认 `FORGEX_DB_PATH`（默认 `.forgex/events.jsonl`）指向的文件及其目录可读写。
- Windows 下中文乱码：源文件使用 UTF-8；诊断工具对 UTF-16LE 日志做了兼容。
- `lsp` / `apply_workspace_edit` 未出现在工具列表：确认 `tools.languageServers` 非空。两者同批注册。
- `apply_workspace_edit` 报预览过期：`previewId` 有有效期且绑定 sessionId，重新调用 `lsp` 的 `rename` / `code_actions` 生成新预览。
- `code_session` 不可用：确认 `tools.codeExecution.enabled`，以及 `nodeCommand` / `pythonCommand` 指向的解释器真实存在。
- `dap_debug` 不可用：确认 `tools.debugAdapters` 已配置；工具只支持显式配置的 adapter，不会自动发现。
- `browser_automation` 不可用：需同时满足 `tools.browserAutomation.enabled` 与配置了 `command`；未在 `allowedHosts` 中的站点会被拒绝。
- Windows 上 `run_command` 报 `SANDBOX_UNAVAILABLE`：SRT 后端未安装，或 Rust Executor 不可用。见第 7 节「Windows SRT 沙箱离线准备」。
- Windows 上 `delegate_task` 不存在：这是 SRT 后端的预期行为，切换 `wsl-bubblewrap` 后恢复。
