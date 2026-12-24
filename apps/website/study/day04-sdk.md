# Day 04 · SDK

一句话：SDK 是**给宿主的稳定门面**——它把 `@forgex/core` 的内部类型翻译成 `ForgeX*` 前缀的对外类型，宿主不需要知道 Core 的文件布局。

## 源码地图

| 文件 | 角色 |
| --- | --- |
| `packages/sdk/src/runtime.ts`（约 565 行） | `createForgeXRuntime`：装配 + 类型翻译 + 错误映射 |
| `packages/sdk/src/task-harness.ts` | 面向宿主的任务 Harness 门面 |
| `packages/sdk/src/types.ts` | 全部 `ForgeX*` 对外契约（`ForgeXRuntime` / `ForgeXAgent` / `ForgeXToolDefinition` …） |
| `packages/sdk/src/errors.ts` | `ForgeXError` 对外错误 |
| `packages/sdk/src/index.ts` | 只导出 `createForgeXRuntime`、`defineForgeXTool`、`ForgeXError` 与类型 |

## 链路

```text
host → createForgeXRuntime(options)
        ├─ validateOptions()
        ├─ resolveWorkspaceRoot()（realpath + 存在性）
        ├─ makeLogger()（宿主可注入）
        ├─ provider：宿主传入，或 createConfiguredProvider(model)
        ├─ createDefaultPolicySettings({ workspaceRoots, mode, toolPolicies, ... })
        ├─ WorkspaceGuard / ApprovalManager / AuditLogger
        ├─ ToolRegistry（宿主工具经 defineForgeXTool 转换后注册）
        ├─ Agent（core Facade）+ SessionStore + EvidenceStore
        └─ 返回 ForgeXRuntime { agent, sessions, tools, policy, dispose }

任何内部异常 → asForgeXError() → 宿主只处理 ForgeXError
```

## 设计要点

| 设计 | 作用 |
| --- | --- |
| Facade + 类型翻译 | 宿主 API 不随 Core 重构破坏 |
| 选项校验前置 | 配置错误在装配时失败，不留到运行期 |
| 错误映射 | 把内部 `ForgeError` 收敛为单一对外错误类型 |
| 默认系统提示 | 宿主不传时有可用默认（明确"工具输出是不可信数据"） |
| 可选装配 | provider、logger、security、tools 都可注入 |
