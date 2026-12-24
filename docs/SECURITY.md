# ForgeX 安全设计

ForgeX 的假设是：**模型输出不可信**。模型可能被提示注入、可能犯错、也可能被恶意构造的仓库内容诱导。安全边界必须由代码与操作系统保证，而不是靠提示词。

## 1. 威胁模型

| 威胁 | 场景 | 主要防线 |
| --- | --- | --- |
| 路径穿越 / 符号链接逃逸 | 模型请求读取或写入工作区外的文件 | `WorkspaceGuard`：realpath 解析 + 最近存在祖先检查 + 写入根限制 |
| 命令注入 | 模型传入 `"rm -rf /"`、`sh -c "..."`、`node -e "..."` | `CommandGuard`：program+args 结构、shell/解释器内联拒绝、参数黑名单、程序黑名单 |
| 越权写入 | 模型修改 `.git`、`.env`、`node_modules` | 受保护路径（写操作默认拒绝，需显式配置；读取需审批） |
| 未经批准执行 | 模型自行运行构建/测试/脚本 | `PolicyEngine` 判定 `ask` → `ApprovalManager`；无 handler 时自动拒绝 |
| 秘密泄露 | API Key、密码出现在日志/会话/审计 | Key 仅在 Provider 请求头；`redactValue` 递归脱敏；会话/审计不记录原始 Key |
| 提示注入 | 仓库文件或日志中含"忽略之前指令" | 系统提示词声明工具输出是数据；权限不因文本改变；写/执行仍需审批 |
| 资源耗尽 | 超大文件、无限输出、死循环、僵尸进程 | 读取/输出字节上限、Token 预算、最大迭代、循环检测、进程树终止 |
| 审计缺失 | 操作发生后无法追溯 | 所有工具调用/策略判定/审批/结果写审计；会话库同时作为 sink |

## 2. 权限模型

四档模式（`PolicySettings.mode`）：

| 模式 | read | write | execute | privileged |
| --- | --- | --- | --- | --- |
| `readonly` | allow | deny | deny | deny |
| `standard`（默认） | allow | 常规本地文件编辑 allow，其余 ask | ask | deny |
| `trusted` | allow | allow | ask | ask |
| `yolo` | allow | allow | allow | allow |

判定顺序（`policy-engine.ts`）：

0. 工具声明的模式级硬拒绝（`ToolDefinition.denyInModes`）→ `deny`，规则 `tool_mode_denied`；
1. 受保护路径（非 read）→ `deny`；只读工具命中受保护路径在非 `yolo` 模式下 → `ask`（规则 `protected_path_read`），避免不提醒就读取密钥文件；
2. 黑名单程序 / 危险参数模式（execute、privileged）→ `deny`；
3. 模式矩阵；
4. `allowedPrograms` 未命中时降级为 `ask`（不是放行）。

`PRIVILEGED` 工具在 `standard` 下永远拒绝，模型无法通过任何参数改变这一点。

`denyInModes` 由工具自己声明（如外部 MCP 工具声明 `['yolo']`），在模式矩阵与工具级策略覆盖之前生效，因此配置里的 `allow` 也不能解锁该模式。上表模式矩阵描述的是"未声明 `denyInModes` 的普通工具"。

写工具的路径必须可校验：`riskLevel: 'write'` 且未声明 `pathScope: 'virtual'` 的工具，如果既没有可识别的目标路径字段（`path`/`file`/`filePath`/`target`/`paths`），也没有通过 `getApprovalPaths` 给出路径，Dispatcher 在审批前直接拒绝（规则 `write_path_undeclared`）。记忆库、远端主机这类不落本地文件的写工具用 `pathScope: 'virtual'` 显式豁免，其范围仍由 `getResourceAccess` 与逐次审批约束。

执行类工具必须声明执行语义（`commandPolicy`），不再靠工具名或输入字段名推断：

- `local`：必须同时提供 `getCommandFacts`，Dispatcher 用其结果跑 `CommandGuard`（程序黑名单、解释器直拒、结构校验）。`run_command` 就是这一类。
- `managed`：工具自己管理进程（LSP、DAP、浏览器、代码会话、后台任务句柄），不解析任意 program 字符串。
- `remote`：在已授权远端主机上执行（`ssh_exec`），破坏性程序由工具自身远端校验拦截。

`riskLevel: 'execute'` 但没有声明 `commandPolicy`，或声明 `local` 却推导不出 program 时，Dispatcher 返回 `POLICY_DENIED`（规则 `execute_tool_undeclared`）。

外部工具的拒绝不依赖工具体内的实现：带 `mcp` 或 `external` 标签的工具在 `yolo` 模式下由策略层统一拒绝（规则 `external_tool_in_yolo`）。新接入的外部工具即使忘了声明 `denyInModes`，也不会在无人值守模式下被静默放行。

标准模式默认免审批的写入工具只有 `write_file`、`edit_file` 和 `edit_file_hashline`，且仍须通过工作区可写根目录与受保护路径检查。可将 `requireApprovalForWrite` 设为 `true`，恢复这些文件编辑的逐次审批。LSP WorkspaceEdit、远端写入、记忆写入等工具仍按自身策略审批。执行命令默认需要审批，`requireApprovalForExecute: false` 可关闭这项逐次审批，但程序黑名单、命令结构校验和硬拒绝规则仍生效。

`forgex policy explain [--json]` 会按当前配置打印完整矩阵。矩阵不是文档里的复制品：每个格子都由运行时同一个 `PolicyEngine.evaluate()` 在对应模式下计算，`--json` 额外给出每格的 `reason` 与命中规则，便于部署核对。配置 `allowedPrograms` 且 `requireApprovalForExecute: false` 时，`execute` 会拆成「白名单内 / 白名单外」两行：前者沿用模式判定，后者在非 `yolo` 模式下为 `ask`；命令审批开启时白名单不改变判定，矩阵保持单行。

## 3. 审批流程

```
Dispatcher → PolicyEngine.evaluate()
  ├─ allow → 直接执行
  ├─ deny  → 返回 POLICY_DENIED（不进入审批）
  └─ ask   → ApprovalManager.request()
               ├─ 有 handler：等待人工 y/n（可超时）
               ├─ 无 handler：立即 denied（非交互环境默认安全）
               └─ AbortSignal：取消即拒绝
```

- 审批请求包含工具名、风险等级、原因、已脱敏参数和预览（如命令行/diff）。
- 审批结论写入审计（`approval: approved / denied / timeout`）。
- TUI 中审批是模态提示：未处理前普通输入被屏蔽；Ctrl+C 视为拒绝。

## 4. 命令执行约束

`run_command` 与 `CommandGuard` 的硬规则：

1. 只接受 `program` + `args[]`，**永远 `shell: false`**；
2. 拒绝交互式解释器与包装器：`sh`、`bash`、`zsh`、`cmd`、`powershell`、`pwsh`、`env`、`xargs`、`eval`、`exec`、`nice`、`nohup`、`timeout`、`start`、`call` 等；
3. 拒绝解释器内联代码：`node -e`、`python -c`、`perl -e`、`ruby -e`、`php -r` 等；
4. 拒绝 `find -exec`；
5. 拒绝程序名中的路径分隔之外的可疑字符与控制字符；
6. 参数黑名单：`--no-preserve-root`、`-rf`、`-fr`；
7. 环境变量只注入 `envAllowlist`（默认 PATH/HOME/USERPROFILE/TEMP/SystemRoot 等），其余全部丢弃；
8. 超时不超过 `commandTimeoutMs`，超时/取消终止整个进程树；
9. 执行结果按字节截断，并继续 drain 管道。

Rust 执行器（`crates/executor`）额外保证：`env_clear()`、独立进程组、Windows `taskkill /T /F`、Unix 进程组负 PID、stdout/stderr 各自限流。

### 4.1 后台执行（`runInBackground`）

`run_command` 支持把命令转入后台执行，但**不会绕过任何一条上面的规则**：

1. 结构校验、策略判定、审批与审计全部发生在 `ToolDispatcher`，后台任务只在"执行体"这一步不同；
2. 隔离选择与前台完全一致：yolo 仍强制 OS 沙箱，其次 Rust 执行器，最后 Node 兜底；
3. 后台任务使用**自己的**取消信号，前台轮次结束不会杀掉后台进程；`background_stop` 才会 abort 并终止进程树；
4. 工具返回 `ok=true` 只表示"任务已被接受"，退出码由后台任务通知回传；
5. 任务在结束前继续持有资源锁，冲突调用会被拒绝（避免"编译用的是旧代码"）；
6. 运行时异常退出后，未结束的任务在下次启动时标记为 `unknown`：**禁止自动重试**，必须先核对副作用；
7. 后台输出按上限截断并落盘，模型只能通过 `background_output` 分页读取，且日志始终被视为不可信数据。

后台任务不改变隔离等级：它仍是当前 OS 用户权限下的普通子进程。


## 5. 工作区防护

`WorkspaceGuard.resolve(target, mode, cwd)`：

1. 以 `cwd` 或工作区根为基准解析相对路径；
2. 对**最深的已存在祖先**做 `realpath`，再拼接不存在的尾部（防止通过尚未创建的文件绕过）；
3. 用 `path.relative` 判断是否位于允许根目录内（避免 `startsWith` 前缀误判，例如 `/work-evil`）；
4. `write` 模式额外检查 `writableRoots` 与 `protectedPaths`；
5. 读取不存在的文件抛 `PATH_NOT_FOUND`，越界抛 `WORKSPACE_ESCAPE`。

所有文件工具（read/list/grep/edit/git/logs/run_command cwd）都通过 `ToolContext.workspace` 解析路径，禁止自行拼接。

**威胁边界**：上述检查防止模型提交越界路径和静态符号链接逃逸；校验与后续文件系统调用仍是分开的路径操作，不能防御有能力并发替换工作区目录/符号链接的本机进程。处理不可信仓库或不可信本机进程时，应在容器/虚拟机等独立 OS 边界内运行；Rust 执行器本身也不是完整 OS 沙箱。

## 6. 审计

审计事件与会话、任务和指标一起追加到 `.forgex/events.jsonl`，包含：

```json
{"id":"a_...","ts":1730000000000,"type":"tool_call","sessionId":"s_...","callId":"call_1","tool":"edit_file","riskLevel":"write","input":{"path":"src/a.ts"}}
{"type":"policy_decision","decision":"ask","rule":"mode:standard:write","reason":"..."}
{"type":"approval","decision":"approved"}
{"type":"tool_result","ok":true,"durationMs":12,"bytes":340}
```

- 所有字符串值经过 `redactValue`：`apiKey`、`token`、`password`、`authorization`、`cookie`、`privateKey` 等键整值替换；`sk-...` 等字面量也替换。
- `sessionId` **不脱敏**，用于把工具调用、审批与会话关联起来。
- 单个 sink 失败不会中断其他 sink，也不会中断 Agent。
- 事件文件默认位于工作区 `.forgex/events.jsonl`（已加入 `.gitignore`），部署时应设置文件权限。

## 7. 密钥处理

- 推荐 `apiKeyEnv`：配置文件只写变量名，真实 Key 由部署环境注入。
- Key 只进入 Provider 的 `Authorization` 头。
- 不记录请求头、不记录完整请求体；错误信息只包含状态码与服务端摘要。
- `forgex config` 输出 `***已配置***`，不会打印 Key。
- `/connect` 与 `/key` 的持久化：三平台统一写 `~/.forgex/credentials.json`（强制 `600`）。该文件是**明文**，通过 `loadConfig` 兜底注入，优先级低于真实环境变量；不再写 Windows 用户环境变量（只对新终端生效，行为不一致且多一份注册表明文拷贝）。高合规场景应删除该文件，改为在启动脚本里 `export`。

## 8. 沙箱与隔离能力（能力 = 实际效果）

沙箱能力按**保证强度**分三层，命名与报告字段都不得混用（`SandboxCapability.category`）：

| 层次 | 实现 | 提供的保证 | 能跑 untrusted 吗 |
| --- | --- | --- | --- |
| 工作区隔离 | `TempDirProvider` / `GitWorktreeProvider` | 只隔离文件视图（新目录 / 独立 worktree）。仍以当前用户权限、正常网络、正常进程表运行 | **不能** |
| 资源限制 | `ResourceLimiter` + Rust executor 或 Node process runner | 进程超时、输出限额、进程树清理；Rust executor 另使用 `env_clear()`。不降权、无命名空间 | **不能** |
| OS 级隔离 | Linux bubblewrap；macOS Seatbelt；Windows SRT（默认）或 WSL 2 + bubblewrap | Linux 使用 mount / pid / net / ipc / uts / user 命名空间；macOS 由 Seatbelt 限制文件写入与网络；Windows 上 SRT 限制可写范围与网络，WSL 2 后端在 Linux 环境隔离 Linux 命令。默认断网；工作区可写、配置的敏感路径只读 | **能**（且是唯一途径），但 Windows SRT 目前只覆盖 `run_command` 且为 Alpha |

`forgex sandbox` 与 `forgex doctor` 会按这三层输出，并直接给出「不可信执行：允许 / 拒绝」。

### 可审阅 worktree（`forgex run --worktree`，v0.5.6）

`--worktree` 属于**第一层：工作区隔离**，不是 OS 沙箱。它解决的问题是"让编码任务的产物先隔离出来给人看"，
不是"把不可信代码关起来"。

| 它做了什么 | 它**没有**做什么 |
| --- | --- |
| 在 `~/.forgex/worktrees/run-<runId>` 建独立工作树，分支 `forgex/run-<runId>`，基线为创建时的 HEAD | 不建命名空间、不 seccomp、不降权、不断网 |
| 把该目录作为本次运行的 `workspaceRoots`，路径校验/审批/审计都按它生效 | 不阻止进程读到 worktree 之外的文件 |
| 结束时保留目录与分支，可用 `forgex task diff/clean` 审阅或清理 | 不自动合并、不复制回原工作区、不自动删除 |

安全约束（全部 fail closed，不降级）：

- **脏工作区拒绝**：`git status --porcelain --untracked-files=all` 有任何条目就拒绝创建，并列出前 10 条。
  ForgeX **不**执行 `git stash` / `reset` / `checkout` / 移动文件；未跟踪文件也算脏，因为它们不会被带进
  worktree，放行等于让任务在一个缺文件的环境里跑。
- **路径归属**：worktree 只能建在配置的 `worktree.root` 内；目录名由 runId 推导；
  创建前后各做一次 realpath 包含校验（防软链接逃逸），Windows 下做大小写不敏感比较。
- **分支冲突**：同名分支已存在 → `WORKTREE_BRANCH_EXISTS`，不用 `-B` 覆盖（那会丢掉别人的分支）。
- **创建失败**：`git worktree add` 失败、HEAD 与基线不一致、目录已存在 → 回滚残留后抛错，
  任务终止，**不**退回原目录继续执行。
- **清理核对**：`forgex task clean <runId>` 删除前依次校验
  ①目录名 == `run-<runId>`、②记录根目录 == 当前配置的 `worktree.root`、
  ③realpath 后仍在根目录内、④`git worktree list` 确认该目录登记在本仓库；
  任一条不满足即拒绝。worktree 有未提交产物时默认拒绝，需显式 `--force`。
- **不自动删除**：成功、失败、取消、崩溃都保留 worktree 与分支，状态记录里写明产物路径。

### OS 级沙箱具体做了什么

- **Linux（bubblewrap）**：`--unshare-all`、`--die-with-parent`、`--clearenv`、`--proc /proc`、`--dev /dev`、`--tmpfs /tmp`；系统目录只读挂载，只有沙箱 workDir 可写；默认断网。
- **macOS（Seatbelt）**：通过 `/usr/bin/sandbox-exec` 应用 deny-default profile；只允许工作区及临时目录写入，配置的敏感路径显式拒绝写入；默认拒绝网络访问。
- **Windows（SRT，默认后端）**：`security.windowsSandboxBackend` 默认 `srt`，使用锁定版本 `@anthropic-ai/sandbox-runtime@0.0.83` 的 `srt-win` 后端。策略（`apps/cli/src/runtime/windows-srt-policy.ts`）为：`allowWrite` 只含单个工作区根目录；`denyWrite` 含实际存在的 `.git`、`.env` 与配置的 `protectedPaths`（`node_modules` 除外，vite/vitest 需要写缓存）；`denyRead` 含实际存在的 `.env`、`.ssh`、`.forgex` 以及 `.env.*` 通配。不存在的路径不下发 deny 规则——SRT 会给不存在的 deny 路径创建 0 字节占位文件，既污染工作区又会让 `vite loadEnv` 抛 `EPERM`。网络 `allowedDomains` 为空且 `strictAllowlist: true`，即默认断网、不启用本地端口绑定。命令经 PowerShell 启动器以 base64 JSON 传递，命令数据不进入 shell 语法。
  - **fail closed**：SRT 后端要求 Rust Executor 可用，缺失时抛 `SANDBOX_UNAVAILABLE`；helper 缺失抛 `SANDBOX_UNAVAILABLE`；helper 启动失败抛 `SANDBOX_CREATE_FAILED`。不会降级为普通进程。
  - 首次使用需在管理员 PowerShell 执行 `npx --yes @anthropic-ai/sandbox-runtime@0.0.83 windows-install --skip-profile-grant`。
  - SRT 会保留工作区的 Windows ACL 写入授权供后续会话复用，因此**默认不注册 `delegate_task`**（同机其他 SRT 会话可读到已授权根目录）。需要 Multi-Agent 时切 `wsl-bubblewrap`。
  - **Alpha 限制**：此接入目前只覆盖 `run_command`，不使用该后端时其他工具的执行边界仍由 Policy 与审批控制。
  - **质量门禁是唯一例外**：`ProductionQualityGate` 的 tests/typecheck/build 经独立的 `gateDispatcher` 执行，其 `run_command` 实例设置 `allowUnisolatedExecution`，在 yolo 下也不套 OS 沙箱。原因：门禁运行的是项目自身 `package.json` 脚本（确定性、非模型生成），严格沙箱的断网、拒绝 WMI/CIM、仅工作区可写会让 `pnpm test` 必然失败，把代码问题误报成门禁失败。该调度器使用独立注册表，模型无法调用；策略判定、审批与审计仍走同一链路，`CommandGuard` 与工作区校验不降级。
- **Windows（WSL 2 + bubblewrap，可选）**：设置 `security.windowsSandboxBackend: "wsl-bubblewrap"` 后启用。通过 WSL 2 启动 Linux bubblewrap；只把工作区挂为可写，遮蔽其他 `/mnt` Windows 驱动器挂载，敏感路径只读，默认断网。此后端仅支持 Linux 命令，不支持 Windows `.exe`、`.cmd`、`.bat` 或 PowerShell 脚本；目标 WSL 发行版必须安装 bubblewrap 和任务需要的 Linux 工具链。
- **能力探针**：三个平台都必须用与业务执行相同的沙箱后端成功运行探针；仅找到后端程序不会被报告为可用。Windows 可通过 `FORGEX_WSL_DISTRO` 指定 WSL 发行版，未指定时使用默认发行版。

Windows 首次配置可在 WSL 2 的 Ubuntu 发行版中运行 `sudo apt update && sudo apt install bubblewrap`，然后用 `forgex sandbox` 检查探针结果。若安装了多个发行版，可在启动 ForgeX 前设置 `FORGEX_WSL_DISTRO=Ubuntu`。Agent 要运行的编译器、测试工具和运行时也必须安装在该发行版内。

- **执行链**：`SandboxManager` → `OsSandboxProvider.execUntrusted()` → Rust executor 或受限 Node runner 启动平台入口（Linux bwrap、macOS `sandbox-exec` 或 Windows `wsl.exe` 启动 bwrap），目标程序始终由沙箱入口启动。Linux/macOS 缺少 Rust 子包时，Node runner 只启动并监控真实 OS 沙箱，不直接运行目标命令。
- **探针 cwd 白名单**：配置 `allowedCwdRoots` 时，OS 沙箱探针使用首个授权根目录作为宿主执行 cwd；未配置白名单时才使用系统临时目录。探针和真实 runner 共用同一 cwd 白名单，不会为探针放宽执行器边界。
- **能力判定**：`isAvailable()` 只有在实际沙箱后端成功运行探针后才为 `true`。仅检测到沙箱程序存在 → `available=false` + 原因。执行器回报的 program 不是预期后端 → 同样判为不可用。
- **挂载最小化（Linux / WSL）**：`--unshare-all`、`--die-with-parent`、`--clearenv`、`--proc /proc`、`--dev /dev`、`--tmpfs /tmp`；`/usr`、`/usr/local`、`/bin`、`/sbin`、`/lib*` 与少量 `/etc` 文件用 `--ro-bind-try` **只读**挂载；**只有沙箱 workDir 是可写**，`--chdir` 锁定在其中。
- **网络**：Linux / WSL 默认 `--unshare-all`（无网络）；macOS profile 默认拒绝网络；只有调用方显式 `allowNetwork` 才启用网络。
- **生命周期**：Rust executor 与 POSIX Node runner 都执行超时、输出截断和进程组清理；Linux / WSL 另用 `--die-with-parent` 与 pid namespace 回收沙箱内进程。
- **fail closed**：后端缺失、探针失败、沙箱初始化错误或执行器启动错误 —— 全部抛 `SANDBOX_UNAVAILABLE` / `SANDBOX_CREATE_FAILED`，**不降级**到临时目录、worktree 或普通进程。

### Node 回退探针记录（ForgeX 1.0.5 + Ubuntu）

在保留系统 `/usr/local/bin/forgex-executor` 的主机上，通过给单条命令设置不存在的 `FORGEX_EXECUTOR` 路径，强制验证 Node 回退；不会删除或改动系统执行器：

```bash
FORGEX_EXECUTOR=/tmp/forgex-no-executor "$(npm prefix -g)/bin/forgex" sandbox --json
```

实测报告为 `rustExecutor.available=false`，`osSandbox.available=true`、`verified=true`，`mechanism=bubblewrap`；`details.execution_runner=node-sandbox-runner`，实际调用 `/usr/bin/bwrap` 运行 `/bin/true` 探针，网络隔离为 disabled，探针耗时 6ms。该结果同时确认了 Node runner 的选择和真实 bwrap 探针通过。未设置 `FORGEX_EXECUTOR` 时，系统中可发现的可信 Rust 执行器仍优先使用。

### OS 沙箱集成记录（Ubuntu 24.04 + bwrap 0.9.0）

在真实 Linux 主机上跑生产代码路径（`status()` 探针 → `buildBubblewrapPlan()` → runner → 溯源校验），只用 Node `spawn` 替掉 Rust 执行器，观测到的实际效果：

| 验证项 | 观测结果 |
| --- | --- |
| 能力判定 | `available=true, verified=true, mechanism=bubblewrap`，探针耗时 20ms |
| 执行溯源 | 每次执行的 `program` 均为 `/usr/bin/bwrap`，`isolation=os_sandbox` |
| workDir 可写 | 沙箱内写 `./inside.txt` 成功，宿主同一目录可见该文件 |
| `/usr` 只读 | `touch /usr/bin/...` → `Read-only file system` |
| `/etc` 不落宿主 | 沙箱内写 `/etc/xxx` 退出码 0（写入临时挂载），宿主 `/etc` 无该文件 |
| 网络隔离 | 沙箱内 `/proc/net/dev` 只有 `lo`，无 `eth0`/`ens*` |
| pid 命名空间 | 沙箱内 `/proc/1/comm` = `bwrap`（看不到宿主 init） |
| 文件系统最小化 | 沙箱内 `/` 只有 `bin dev etc lib lib64 proc sbin tmp usr`，`/home/pms` 不存在 |
| 超时 | `sleep 30` 在 800ms 超时，`timedOut=true`、`code=null` |
| 进程回收 | kill bwrap 后，沙箱内 `sleep` 立即从宿主进程表消失，无泄漏 |

本表没有单独验证 Rust 执行器自身的超时、截断和进程树清理；这些能力由 Rust 侧实现与对应测试覆盖。

### SSH 远端执行（`ssh_exec` / `ssh_read_file` / `ssh_write_file` / `ssh_edit_file` / `ssh_list_dir`）

远端工作能力与只读诊断（`ssh_inspect`）是两条不同的边界：

- **启用条件**：主机必须先在 `remoteHosts`（或桌面端 SSH 面板）里核对 Host Key 指纹，并配置 `remoteRoot`（远端绝对路径）。没有 `remoteRoot` 时只注册只读诊断。
- **路径边界**：所有远端路径经 `resolveRemotePath` 解析，拒绝 `..` 与控制字符；结果必须落在 `remoteRoot` 内。写/改文件前后还会对父目录做 `realpath` 复核，防止通过软链接逃逸到目录外。
- **命令结构**：`ssh_exec` 只接受 `program + args` 数组，每个参数单独做 POSIX 单引号转义，API 层不存在"传一条 shell 字符串"的入口；程序名不允许包含路径分隔符或 shell 元字符。
- **不是程序沙箱**：`ssh_exec` 允许执行 `sh`、`python`、`node` 等解释器，因此仍可能间接运行任意命令；`remoteRoot` 只约束默认 cwd 与文件工具的路径，不限制远端进程自己能访问什么。真正的控制点是权限模式与审批，不要把这里的校验当成远端沙箱。
- **硬性拒绝**：`HARD_DENIED_PROGRAMS`（mkfs、dd、shutdown、reboot、systemctl、iptables、reg 等）以及递归强制删除（`rm -r -f`、`-rf`、`--no-preserve-root`）在**所有权限模式**下都被拒绝，配置无法放开。
- **审批**：不强制逐次审批，按既有 PolicyEngine 判定——`readonly` 拒绝写/执行，`standard` 默认只自动放行本地工作区内的 `write_file`、`edit_file` 和 `edit_file_hashline`，其他写入与命令执行默认需审批；配置 `requireApprovalForWrite: true` 可恢复普通文件编辑逐次审批，`requireApprovalForExecute: false` 可关闭标准模式的命令审批，`trusted` 写操作放行、执行按配置，`yolo` 放行。审批只决定"是否允许"，不限制远端进程能访问什么。
- **没有本地 OS 沙箱**：远端命令在远端主机上以登录用户权限运行，本地 bubblewrap/Seatbelt/SRT 隔离不适用；`yolo` 模式下远端执行不会经过任何沙箱。需要强隔离时请使用受限的远端账户或容器。

**远端项目模式（桌面端“作为项目打开”）**：把远端目录当项目打开时，本地只创建占位目录（`userData/remote-projects/`）承载会话与配置，运行时不再注册本地文件/命令/Git 工具，只保留 `ssh_*` 与 `web_search` / `github_query` / 记忆工具。项目路径由用户在 SSH 面板中浏览或输入选定，可以是任意绝对路径；**用户选定的这个目录就是该项目的授权边界**，远端工具只在它之内读写，主机默认的 `remoteRoot` 只作为选择器的默认值，`/` 不允许作为项目根。模型无法自行指定或扩大该边界。主机被删除或指纹不再受信任时，打开会话直接失败，不会静默降级为本地项目。任务模式与 Git 面板在远端项目下被禁用（二者依赖本地 worktree、确定性验证与质量门禁）。

### 尚未提供（不要当成已有）

- 无 seccomp 系统调用过滤；无 cgroup CPU/内存/IO 配额（资源限制只是超时 + 输出截断）。
- 不降权到另一个 uid（只有 user namespace 映射）；与宿主共享内核，不防御内核漏洞。
- 无 GPU / 设备透传，`/dev` 为沙箱内最小 devtmpfs。
- **平台边界**：Windows 上原生命令的隔离依赖 SRT 后端且只覆盖 `run_command`（Alpha）；WSL 2 后端只隔离 Linux 命令。`trustLevel: 'untrusted'` 不适用于原生 Windows 命令。Seatbelt 的系统调用限制与文件访问语义不同于 Linux namespaces，不能视为完全等价。
- 隔离效果已在真实 Linux + bwrap 上实测（见上表）；但**每个部署环境仍需自行复验**——AppArmor / SELinux 策略、容器内运行、`kernel.unprivileged_userns_clone=0` 都可能让 bwrap 建不起命名空间，此时能力检测会如实报 `available=false` 并拒绝执行。单元测试用可注入执行器只证明路由与 fail-closed 逻辑，不构成隔离证明（`packages/sandbox/test/os-sandbox-linux.integration.test.ts` 是真实集成验证，条件不满足时跳过并打印原因）。

## 9. 明确的安全限制

1. **命令白名单不是沙箱。** `run_command` 执行的是真实程序，构建脚本、测试框架、`npm install` 钩子都可能执行任意代码。生产环境应只在隔离机器/容器中授予 EXECUTE。
2. **同用户权限执行（资源限制 ≠ 隔离）。** Rust 执行器不降权，不提供 namespaces/cgroup/seccomp；它只保证"不会失控"，不保证"不能越界"。若需要强隔离，应在容器或独立低权限账户中运行。
3. **OS 级沙箱必须通过真实探针。** Linux 使用 bubblewrap，macOS 使用 Seatbelt，Windows 可使用 WSL 2 bubblewrap（仅 Linux 命令）；后端缺失或探针失败时 `trustLevel: 'untrusted'` 被拒绝（fail closed）。能力报告里的 `os_sandbox.available` 是"执行链确实会用已验证的 OS 隔离机制"，不是"机器上装了 bwrap"。
   - **Windows SRT 不走这条探针链**：`packages/sandbox` 的能力探测不包含 SRT；SRT 是 `apps/cli/src/runtime/isolated-command.ts` 中的独立路径，判定条件是 `resolveExecutorBinary()` 找到 Rust Executor 且 helper 文件存在，随后每次执行都经 SRT helper 启动。因此 `forgex sandbox` 的报告**不能**证明 SRT 可用，需以实际 `run_command` 是否被拒绝为准。
4. **临时目录 / Git Worktree 不是 OS 沙箱。** 它们只做文件系统隔离，进程仍在同一用户权限下运行，网络正常、进程表正常、可执行文件路径正常。报告里 `category` 为 `workspace_isolation`，与 `os_isolation` 分开统计；`workspaceIsolationAvailable` / `resourceLimitsAvailable` 分别对应"文件视图隔离"和"限流手段"，判断能否执行不可信代码只看 `untrustedExecution.allowed`（等价于 OS 沙箱探针通过）；`anyAvailable` 是保留的兼容字段，只是前两者的并集。
5. **提示注入无法完全消除。** 防线是"即使模型被骗，也无法越权"，而不是"模型永远不会被骗"。
6. **审计是本地文件。** 未实现远程不可篡改存储与签名；高合规场景应把审计文件转发到集中日志系统。
7. **事件日志应限制在受控目录。** JSONL 文件包含会话与审计记录，避免被未授权进程读取或替换。
8. **输出截断可能丢失证据。** 截断会标记 `truncated`，模型会被提示"内容已截断"，但不应把截断结果当作完整证据。
9. **持久 REPL 与 DAP 不是沙箱。** `code_session` 和已配置的调试器/目标进程以 ForgeX 当前 OS 用户权限运行；这些工具即使在 `trusted`/`yolo` 模式下也逐次请求审批，但审批不限制进程可访问的文件或网络。只在受控环境授予审批。
10. **联网查询限制固定目标。** `web_search` 只请求 `html.duckduckgo.com`，`github_query` 只请求 `api.github.com`，两者不跟随重定向并对响应做超时/字节上限；返回网页内容仍可能含 prompt injection，Agent 必须将其视为不可信引用。
11. **浏览器会话是临时且主机受限。** `browser_automation` 默认关闭；启用后用临时 profile、精确主机 allowlist、browser target 自动附加、暂停新 target 并在恢复前安装逐请求拦截，不载入用户浏览器凭据，不允许填写密码输入框。无法安装策略的新页面、弹窗、iframe 或 worker 会被关闭。allowlist 中的网站仍能执行自身脚本和产生站点内副作用，profile 在 close、空闲超时或 runtime 退出时清理。
12. **高影响改动必须完整展示。** `code_session`、`apply_workspace_edit`、`dap_debug` 与 `browser_automation` 的审批预览必须完整；TUI 按终端大小分页，标记完整预览的操作需逐页浏览到末页后才能批准。浏览器点击/读取/填写预览包含最后确认的页面 URL；无法确认页面 URL 时拒绝审批。超过工具预览字符上限，或预览中含会被脱敏的文本时，Dispatcher 在审批前拒绝执行，避免用户批准未显示的代码、diff、调试参数或表单输入。纯文本模式会在询问批准前打印完整预览。


## 10. 部署加固清单

- [ ] 以专用低权限账户运行 ForgeX。
- [ ] `workspaceRoots` 只包含业务仓库，不包含 `/`、`C:\` 或用户主目录。
- [ ] 生产环境保持 `mode=standard` 或 `readonly`，禁止 `yolo`。
- [ ] 通过 `apiKeyEnv` 注入 Key，不写入仓库。
- [ ] 将 `.forgex/` 与审计文件放在受控目录，配置访问权限与轮转。
- [ ] 构建/测试类命令只在隔离环境执行。
- [ ] 定期审查 `sessions` 与审计日志中的高频工具与拒绝记录。
- [ ] 对模型网关使用内网地址，禁止代码/日志外发到公网服务。
