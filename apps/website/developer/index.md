# 开发者指南

## 从源码开始

```bash
git clone https://github.com/fuermocai/forgex.git
cd forgex
pnpm install
pnpm build
node apps/cli/dist/main.js --help
```

常用检查：

```bash
pnpm typecheck            # tsc -b
pnpm test                 # vitest
pnpm eval:task:selftest   # 任务生命周期评测自检
cargo test --manifest-path crates/executor/Cargo.toml
```

Windows PowerShell 阻止执行 `pnpm.ps1` 时可改用 `pnpm.cmd`。

## 代码地图

| 位置 | 职责 |
| --- | --- |
| `apps/cli/src/main.ts` | 命令入口与帮助 |
| `apps/cli/src/runtime/` | 运行时装配、Worker 管理 |
| `apps/cli/src/task-run/` | 计划、Harness 装配、门禁、持久化、恢复 |
| `packages/core/src/agent/` | Agent facade、推理循环、上下文与 Advisor |
| `packages/core/src/planning/` | 结构化计划、步骤执行与验收 |
| `packages/core/src/runtime/` | 工具调度、预算账本、后台任务 |
| `packages/tools/` | 工具实现（文件、命令、Git、LSP、DAP、浏览器） |
| `packages/security/` | 策略、工作区校验、命令校验、审批、审计 |
| `crates/executor/` | Rust 进程执行器 |

## 新增一个工具

工具必须实现 `ToolDefinition`：提供 Zod 参数 schema、风险等级、超时与输出上限、执行体。注册后它会同时获得：

- JSON Schema 生成（给模型看）；
- 运行时参数校验；
- 策略判定与审批；
- 输出截断与审计事件。

```ts
export const myTool: ToolDefinition<{ target: string }> = {
  name: 'my_tool',
  description: '一句话说明它做什么、什么时候用',
  parameters: z.object({ target: z.string().describe('参数含义') }),
  riskLevel: 'read',      // read | write | execute | privileged
  timeoutMs: 10_000,
  maxOutputBytes: 32 * 1024,
  async execute(input, ctx) {
    // 必须通过 ctx.workspace 解析路径；不要自行拼接
    return { ok: true, summary: 'done', data: { target: input.target } };
  },
};
```

约定：

- 相对导入使用 `.js` 扩展名（ESM）；
- 跨 package 的类型放在 `packages/shared`，不要反向依赖实现包；
- 工具内部不要抛异常给 Agent，尽量返回结构化错误；
- 需要 OS 沙箱的能力要在沙箱不可用时拒绝，而不是静默降级。

## 扩展点

| 扩展点 | 说明 |
| --- | --- |
| 工具 | 实现 `ToolDefinition` 并注册到工具注册表 |
| 模型 Provider | 兼容 OpenAI Chat Completions 语义的提供方 |
| 工作流 | `packages/workflows` 中定义节点与依赖，带检查点 |
| 质量门禁 | 在 `packages/quality-gate` 中定义生产检查 |
| 子 Agent | 独立 worktree 执行，补丁由人工审阅 |
| SDK | `@forgex/sdk` 提供运行时嵌入能力 |

## Skills (`SKILL.md`)

CLI 与桌面端会从项目和用户级技能目录发现 `SKILL.md`，把名称与描述作为目录提供给 Agent，并在任务匹配时通过只读 `load_skill` 工具按需加载正文。正文可列出 `references/` 下的 Markdown 文件，Agent 可再次调用工具加载单个引用。Skill 文件和引用内容是本地不可信数据，不能覆盖指令优先级或权限边界；当前不执行捆绑脚本或加载 `assets/`。路径、格式和限制见 [Skills 说明](https://github.com/fuermocai/forgex/blob/main/docs/SKILLS.md)。

## MCP stdio 客户端

CLI 和桌面运行时可显式连接配置的 MCP stdio 工具服务器。客户端发现的工具经 `createMcpTools` 包装并加入标准 `ToolRegistry`，调用由 `ToolDispatcher` 执行；MCP 子进程以当前 OS 用户权限运行，不会因为工具审批而获得沙箱隔离。工具需要逐次人工审批，`yolo` 模式会拒绝 MCP 调用。当前没有 MCP 服务端、HTTP/SSE、OAuth、resources 或 prompts；`forgex config` 会脱敏显示服务器环境变量。配置示例和限制见 [MCP 集成说明](https://github.com/fuermocai/forgex/blob/main/docs/MCP.md)。

## 工作流现状

`forgex run --workflow <id>` 已按节点执行：CLI 把工作流节点确定性映射为任务步骤，再由 `WorkflowRunner` 按依赖顺序调度；任务和验证节点复用现有 `StepExecutor`、工具白名单、步骤验收、预算与检查点。运行前会检查工具注册和审批通道；approval 节点必须人工确认，`--yes` 不能替代人工确认。当前含 `condition` 分支的工作流会被预检拒绝。


## 提交前检查

```bash
pnpm build && pnpm test
```

改动涉及命令、默认值、平台支持或安全行为时，请同步更新文档。
