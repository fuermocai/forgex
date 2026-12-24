# MCP stdio 集成

ForgeX 提供 MCP（Model Context Protocol）stdio 客户端，将配置的 MCP 工具作为本地工具注册，并通过现有 `ToolDispatcher` 执行。连接是显式启动的：配置为空时不创建子进程，也不会改变默认运行行为。

## 范围

当前支持客户端通过标准输入/输出上的换行分隔 JSON-RPC 2.0 与外部 MCP 工具服务器通信，完成初始化、`tools/list` 分页和 `tools/call`。支持多个服务器、启动/请求超时、取消、有限输出和有界 stderr 诊断。

ForgeX 运行时不提供 MCP 服务端、HTTP/SSE/WebSocket 传输、OAuth、resources、prompts、hooks 或插件市场。仓库带有一个基于官方 TypeScript SDK 的本地探针示例，仅供验证 stdio 客户端互通，不会作为 ForgeX 工具服务运行。桌面端和 CLI 复用相同 MCP 配置；外部注入的运行时由宿主负责连接。`SKILL.md` 按需加载由 ForgeX 本地运行时实现，见 [Skills 说明](./SKILLS.md)。

## 信任边界与安全约束

- 配置的 `command` 会以当前操作系统用户权限启动外部进程。MCP 子进程本身不因 ForgeX 的命令沙箱而获得隔离；只能配置可信服务器，并在其自身或宿主环境中限制文件、网络和凭据访问。
- 子进程默认只继承启动必需的系统环境（如 `PATH`、临时目录和区域设置），不会自动拿到 ForgeX 进程里的模型/API 凭据。服务器确实需要额外环境变量时，用该服务器的 `inheritEnv` 按名称显式放行；`env` 则用于直接配置该服务器的值。
- `inheritEnv` 只放行"普通"变量名：名字看起来像凭据（含 `SECRET` / `TOKEN` / `PASSWORD` / `API_KEY` / `PRIVATE_KEY` / `CREDENTIAL` / `ACCESS_KEY` / `AUTH` / `COOKIE` / `SESSION_KEY` / `LICENSE_KEY` 等片段）的变量默认被拒绝继承，并在客户端的 `blockedEnvNames` 里报告。确实需要时给该服务器加 `allowSensitiveEnv: true` 显式打开；这条开关是"知情同意"，不是默认便利。
- 当前不支持把长期运行的 MCP stdio 进程放入 ForgeX OS 沙箱。现有 OS 沙箱入口是一次性命令执行并收集结果；Windows SRT helper 也将子进程标准流继承给 helper，不能维持 CLI 与 MCP 服务器之间的双向 JSON-RPC 管道。未来要支持沙箱，需先扩展长期进程 Provider，覆盖 stdin/stdout 转发、取消、超时和进程树清理，并在请求沙箱但后端不可用时失败关闭。
- 参数以程序名和参数数组交给 `resolveLaunch`，不拼接 shell 命令。Windows 下，为避免 `.cmd` shim 的解释器注入，带有不安全 cmd 元字符的参数可能被拒绝。
- 远端工具统一标记为 `privileged`，每次调用都要求完整人工审批，使用独占资源锁；`yolo` 模式拒绝调用。ForgeX 的审批和审计不会隔离 MCP 子进程或其服务端副作用。
- MCP 描述、工具结果和 stderr 均视为不可信数据。工具结果经适配器按 `maxOutputBytes` 截断；stderr 仅保留有界宿主诊断，不会作为模型工具输出返回。
- 连接/握手失败、协议错误、请求超时、取消或进程退出均失败关闭。若工具副作用可能已发生，适配器把结果标记为 `outcomeUnknown`；核实前不要重试。
- `forgex config` 会脱敏显示 `env` 的值。建议在启动 ForgeX 前由 shell 或凭据管理器设置秘密，再仅把所需变量名加入该服务器的 `inheritEnv`；不要把秘密写进 `command` 或 `args`。

## 配置

将 `mcp.servers` 加入 `forgex.config.json`。示例使用 `npx` 启动服务器；实际命令、参数、工作目录和环境变量应按服务器文档配置。

```json
{
  "mcp": {
    "servers": [
      {
        "id": "filesystem",
        "enabled": true,
        "command": "npx",
        "args": ["--yes", "@modelcontextprotocol/server-filesystem", "./workspace"],
        "cwd": ".",
        "inheritEnv": ["SERVICE_TOKEN"],
        "timeoutMs": 30000,
        "startupTimeoutMs": 15000,
        "maxOutputBytes": 32768
      }
    ]
  }
}
```

`cwd` 相对配置加载时的启动目录解析为绝对路径；省略时沿用进程启动目录。子进程环境由最小启动变量、`inheritEnv` 指定的父进程变量和服务器专属 `env` 合并（后者优先）。`inheritEnv` 最多 128 个变量名，其中名字像凭据的变量需配合 `allowSensitiveEnv: true` 才会生效。`id` 用于生成 `mcp_<server>_<tool>` 工具名。最多配置 32 个服务器；`args` 最多 256 项。请求超时范围为 1–120 秒，启动超时为 1–60 秒，工具输出上限为 4–256 KiB。`enabled: false` 的服务器不会启动。

### 本地探针

安装仓库依赖后，可将 `packages/integrations/examples/mcp-probe-server.mjs` 配置为服务器进程。把下面的路径替换为仓库的绝对路径：

```json
{
  "mcp": {
    "servers": [
      {
        "id": "probe",
        "enabled": true,
        "command": "node",
        "args": ["C:/path/to/ForgeX/packages/integrations/examples/mcp-probe-server.mjs"]
      }
    ]
  }
}
```

服务器通过官方 `@modelcontextprotocol/sdk` 提供 `echo_text({ text })` 和 `sum({ a, b })` 两个无副作用工具。`sum` 只接受安全整数。CLI 的 MCP 工具调用仍受 ForgeX 权限模式与人工审批规则约束；本地 stdio 子进程也不因此获得 OS 沙箱隔离。

CLI 的 `chat`、`run`、`rpc` 和桌面运行时会显式连接已启用服务器；`forgex config` 会显示服务器配置并将所有 `env` 值替换为 `***已配置***`。配置无效或任一服务器连接失败时，运行时会失败退出并关闭已启动的 MCP 进程，不会部分注册工具。

MCP 工具在 `standard` 模式下由权限策略拒绝；要进行经人工审批的 MCP 调用，请使用 `trusted` 模式。`yolo` 模式始终拒绝 MCP 调用。

## 实现与验收

- [x] 配置 → 连接 → 注册 → 经 `ToolDispatcher` 调用 → `close()` 全链路由真实本地 fixture 进程覆盖。
- [x] 每次调用需要审批；审批拒绝失败，`yolo` 模式返回 `POLICY_DENIED`。
- [x] `isError`、传输错误、超时和取消由既有适配器映射为 `outcomeUnknown`；MCP stdio 客户端不改变适配器的安全语义。
- [x] `tools/list` 分页、未知工具、坏行、超大行、请求 ID 错配、重复游标和子进程退出有定向测试。
- [x] `connectMcp()` 幂等；任一服务器失败时不部分注册工具，并关闭已打开的进程。
- [x] 未配置服务器时不启动进程、不注册 MCP 工具。
- [x] 子进程不会继承任意父进程秘密变量；名字像凭据的变量即使写进 `inheritEnv` 也不会透传，除非显式设置 `allowSensitiveEnv: true`。
- [x] `McpRuntime.close()` 返回 `{ closed, failed }`，单个子进程不肯退出时不阻断宿主退出，由宿主决定是否告警。
- [x] `pnpm.cmd install --frozen-lockfile` 与 `pnpm.cmd build` 均退出码 0。
- [x] MCP stdio、适配器 schema、运行时集成和配置测试全部通过。
- [x] `pnpm.cmd test:all`：单元与集成两个项目全部通过、0 项失败；Windows 上不运行的 Linux/bwrap 集成测试，以及未配置浏览器测试命令时跳过的 Chrome 集成测试按环境跳过。
