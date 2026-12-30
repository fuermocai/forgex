# 版本与更新日志

当前仓库版本为 **2.0.0**。根目录、CLI 与桌面端使用同一版本号；GitHub Release 与 npm 的实际发布状态分别以 [GitHub Releases](https://github.com/fuermocai/forgex/releases) 和 npm registry 为准。

## ForgeX 2.0.0

- 加强任务恢复、子 Worker 预算与并发生命周期处理，降低取消、恢复和并发边界上的状态不一致。
- 收紧权限与沙箱边界检查，明确人工审批、工作区隔离和 OS 沙箱各自的作用。
- CLI 按需加载交互运行时；桌面端加入统一的会话工作区与主题预览。
- 改进任务证据保留、工作区记录和执行器清理结果展示。

完整发布记录、安装包与变更明细见 [GitHub Releases](https://github.com/fuermocai/forgex/releases)。

## ForgeX 1.0.6

- 修复 OS 沙箱探针在命令 cwd 白名单启用时仍默认从 /tmp 启动，导致 CWD_OUT_OF_WHITELIST 并把可用沙箱误报为不可用的问题。探针现在使用首个授权 cwd 根目录；forgex sandbox 也按工作区根目录执行相同白名单检查。
- run_command 的默认 cwd 仍由 WorkspaceGuard 解析为授权工作区；显式越界 cwd 继续返回 WORKSPACE_ESCAPE，不扩大允许目录。

## ForgeX 1.0.5

- Linux/macOS 缺少 Rust 执行器平台包时，OS 沙箱改用有超时、输出限额与进程组清理的 Node runner 启动真实的 bubblewrap / Seatbelt 后端。
- npm 主包只声明本次构建中实际生成的执行器子包；未生成 Linux/macOS 子包时，安装不会请求不存在的包，OS 沙箱由 Node runner 承接。
- 仍要求 OS 沙箱探针实际成功；缺少后端、启动失败或探针失败时拒绝不可信执行，不会裸跑目标命令。Windows SRT 仍要求 Rust 执行器。

## ForgeX 1.0.4

- npm 发布改为通过 `optionalDependencies` 分发平台独立的 Rust 执行器子包（`forgex-executor-linux-x64` / `linux-arm64` / `darwin-x64` / `darwin-arm64` / `win32-x64`），安装 `forgex-agent` 时自动获取当前平台执行器。
- CLI 延迟加载子命令与 `ssh2`，减少启动阶段依赖初始化。
- 限制：不支持的平台或执行器子包安装失败时，OS 沙箱相关操作继续按 fail-closed 拒绝执行，可手动编译并通过 `FORGEX_EXECUTOR` 指定。

## ForgeX 1.0.3

- 新增 MCP stdio 客户端，可按配置启动外部 MCP 工具服务器并通过现有 ToolDispatcher 执行；保留逐次审批、环境变量白名单和 yolo 拒绝规则。
- 新增 Agent Skills 发现、列出、校验、按需加载正文及读取 Markdown 引用文件；不会执行技能脚本或加载资产文件。
- 桌面端把 Chat 与 Tasks 收敛为两个清晰入口：Chat 不要求项目且不能调用工具；Tasks 使用单个聊天输入提交目标，并展示计划、进度、验收与改动预览。
- 限制：桌面端仍为 Windows x64 预览版；MCP 当前仅支持 stdio 客户端，不提供 MCP 服务端或 HTTP/SSE；MCP 子进程以当前用户权限运行，不受本机 OS 沙箱隔离。

## ForgeX 1.0.2

- 更新 OpenAI 兼容消息校验，并包含本轮桌面端与 Windows SRT 改进。

## ForgeX 1.0.1

- 修复 OpenAI 兼容模型请求中空 assistant 历史消息导致的 400 错误。

## ForgeX 1.0.0

- CLI 提供 TUI、交互式会话、任务运行和本地 JSONL RPC；Python 与 Go 宿主客户端可通过 `forgex rpc` 连接 Agent Runtime。
- `forgex-agent/sdk` 提供单 Agent 嵌入接口；宿主负责模型凭据，并可注入自己的模型 Provider 和应用工具。
- 任务运行支持结构化计划、确定性步骤验收、质量门禁、持久化恢复与显式的一次修复流程。
- CLI 主要支持 Windows 与 Linux；macOS 基础编码功能仍为预览，macOS 本机 DevOps 诊断暂不支持。桌面端仅提供 Windows x64 预览安装包。
- Windows SRT 沙箱仍为 Alpha。SSH 远程命令不受本机 OS 沙箱隔离；Git worktree 隔离文件与分支，不提供进程或网络隔离。

升级命令：

```bash
npm install -g forgex-agent@1.0.6
forgex doctor
forgex sandbox
```

## 近期能力

以下内容描述的是当前代码库已经具备的能力，具体版本对应关系以 Releases 与提交记录为准。

### 执行与调度

- 统一的工具调度通路：参数校验 → 策略 → 审批 → 执行 → 限流 → 审计。
- 同批工具并发执行，按资源冲突串行化。
- **后台任务**：`run_command` 支持 `runInBackground`，长命令跨轮次运行；提供 `background_list` / `background_output` / `background_wait` / `background_stop`；日志落盘、截断、分页；进程崩溃后未结束任务标记为 `unknown`，禁止自动重试。
- 分层预算账本：任务、Agent 与子 Worker 的用量分别核算，恢复任务沿用持久化用量。

### 任务与质量

- 结构化计划：步骤、验收规则与必需工具白名单。
- 确定性步骤验收 + 生产质量门禁；`unverified` 不会被标记为 `completed`。
- 显式修复流程：最多一次修复 + 一次门禁重跑，权限拒绝/取消/超时/截断不修复。
- worktree 隔离执行，补丁需人工审阅。
- 中断诊断与安全恢复：副作用未知的步骤必须先人工核对。

### 安全

- 四档权限模式；硬性拒绝不能被审批覆盖。
- 工作区路径校验（`realpath` + 越界检测）、命令结构校验、环境变量白名单。
- 平台沙箱后端与能力探测；`yolo` 模式在沙箱不可用时拒绝执行。
- 结构化审计与事件流。

### 接入方式

- CLI 与 TUI（Ink）。
- Electron 桌面端（预览）。
- `@forgex/sdk`：把运行时嵌入到其他应用中。

## 升级提示

```bash
npm install -g forgex-agent@latest
forgex doctor
```

升级后建议运行一次 `forgex doctor` 与 `forgex sandbox`，确认 Node 版本、工作区与沙箱能力与当前平台一致。
