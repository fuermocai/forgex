# Day 09 · MCP

一句话：MCP 接入是**外部工具的标准协议通道**，ForgeX 的做法是"显式启动、原子注册、逐次审批、超时即未知"——不是"连上就信任"。

## 源码地图

| 文件 | 行数 | 角色 |
| --- | --- | --- |
| `apps/cli/src/runtime/mcp-runtime.ts` | 99 | 连接生命周期、原子注册、关闭 |
| `packages/integrations/src/mcp/mcp-tool-adapter.ts` | 约 300 | 远端工具 → `RegisteredTool`（privileged + 必审批 + `*` 独占资源） |
| `docs/MCP.md` | — | 当前能力与限制的权威说明 |

## 链路

```text
config.mcp.servers（enabled）→ McpRuntime.connect()
  ├─ 幂等：connected / connectPromise / closed 三态
  ├─ 逐 server connectMcpStdioServer({command,args,env,inheritEnv,timeout})
  ├─ createMcpTools(client) → 名字加前缀、描述加"不可信"提示
  ├─ 先构造 stagedRegistry 校验命名冲突（有冲突 → 全部关闭并抛错）
  └─ registry.registerAll(tools)（通过后才 connected）

调用期：
tool_call → ToolDispatcher → PolicyEngine（privileged → ask）
          → 审批 → adapter.execute()
              ├─ yolo 模式直接抛错（工具内部拒绝）
              ├─ 超时 / 取消 / 输出截断
              └─ 结果按不可信数据返回
关闭：close() → 先等 connect 收敛 → 并行 close 每个连接 → 有失败则抛 MCP_PROTOCOL_ERROR
```

## 设计要点

| 设计 | 作用 |
| --- | --- |
| 三态幂等 | 重复 `connect` 不产生多个进程；关闭后不可再用 |
| 原子注册 | 名字冲突时全部回滚，避免"一半工具可用" |
| `privileged` + `alwaysRequireApproval` | 外部副作用必须人工确认 |
| 独占资源 `*` | 未知远端副作用 → 所有 MCP 调用串行 |
| 显式 `inheritEnv` 白名单 | 不默认继承全部环境变量（防密钥外泄） |
| 超时即未知 | 结果不确定时不自动重试 |
