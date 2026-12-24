# 源码索引：20 个专题

按问题域组织，不按目录顺序。每个专题列出**源码入口**（以 `main@92a5a7a` 为准，路径存在性已核过），方便从想改的那一层直接跳进去。逐篇导读见下表。

## 成稿索引

| 序号 | 成稿 | 序号 | 成稿 |
| --- | --- | --- | --- |
| 01 | [整体架构与模块划分](/study/day01-architecture) | 11 | [Task System](/study/day11-task-system) |
| 02 | [Agent Loop](/study/day02-agent-loop) | 12 | [Background Tasks](/study/day12-background-tasks) |
| 03 | [Model Provider](/study/day03-model-provider) | 13 | [Session](/study/day13-session) |
| 04 | [SDK](/study/day04-sdk) | 14 | [Context Compact](/study/day14-context-compact) |
| 05 | [Tool Registry](/study/day05-tool-registry) | 15 | [Memory](/study/day15-memory) |
| 06 | [Tool Execution](/study/day06-tool-execution) | 16 | [Token Budget](/study/day16-token-budget) |
| 07 | [拦截与校验链路](/study/day07-hooks) | 17 | [Permission](/study/day17-permission) |
| 08 | [Skills](/study/day08-skills) | 18 | [Sandbox 与 Worktree](/study/day18-sandbox-worktree) |
| 09 | [MCP](/study/day09-mcp) | 19 | [Error Recovery](/study/day19-error-recovery) |
| 10 | [SubAgent](/study/day10-subagent) | 20 | [Benchmark](/study/day20-benchmark) |

## 01 整体架构与模块划分

源码入口：

- `apps/cli/src/main.ts`：命令分发与懒加载
- `apps/cli/src/runtime/create-runtime.ts`：唯一装配点（Composition Root）
- `packages/core/src/index.ts`：核心公共门面
- `apps/website/architecture/index.md`：官方架构叙事，用来对照源码

## 02 Agent Loop

源码入口：`packages/core/src/agent/agent-loop.ts`、同目录 `loop/message-protocol.ts`、`loop/tool-messages.ts`、`loop/tool-signatures.ts`、`convergence-guard.ts`、`progress-detector.ts`。

## 03 Model Provider

源码入口：`packages/models/src/openai-compatible.ts`、`anthropic-messages.ts`、`openai-responses.ts`、`model-router.ts`、`routed-provider.ts`、`types.ts`。

## 04 SDK

源码入口：`packages/sdk/src/runtime.ts`、`task-harness.ts`、`types.ts`、`errors.ts`。

## 05 Tool Registry

源码入口：`packages/tools/src/registry/tool-registry.ts`、`packages/tools/src/index.ts`、`packages/tools/src/` 下 `coding/`、`execution/`、`search/`、`browser/`、`lsp/`、`dap` 相关目录。

## 06 Tool Execution

源码入口：`packages/core/src/runtime/tool-dispatcher.ts`、`packages/tools/src/tool-result.ts`、`crates/executor/`（Rust 进程执行器）。

## 07 拦截与校验链路

这一层由 `ToolDispatcher` 的固定阶段承担（校验、审计、策略、审批、执行、截断），`ExtensionRegistry` 提供工具与斜杠命令的注册入口。

源码入口：`packages/core/src/runtime/tool-dispatcher.ts`、`packages/core/src/agent/extensions.ts`、`packages/tools/src/registry/tool-registry.ts`。

## 08 Skills

源码入口：`packages/core/src/agent/skills.ts`、`apps/cli/src/runtime/skill-roots.ts`、`forgex skills list|validate`（`apps/cli/src/commands/skills.ts`）、`docs/SKILLS.md`。

## 09 MCP

源码入口：`apps/cli/src/runtime/mcp-runtime.ts`、`docs/MCP.md`。

## 10 SubAgent

源码入口：`packages/core/src/subagent/`（`delegation-manager.ts`、`sub-agent-runner.ts`、`resource-limiter.ts`、`result-aggregator.ts`、`agent-registry.ts`）、`apps/cli/src/runtime/subagent-manager.ts`、`worker-hub.ts`、`apps/cli/src/task-run/subagent-worktree.ts`。

## 11 Task System

源码入口：`packages/core/src/planning/`（`task-planner.ts`、`step-executor.ts`、`plan-manager.ts`、`dep-scheduler.ts`、`task-verifier.ts`、`checkpoint.ts`）、`apps/cli/src/task-run/plan-step-execution.ts`、`workflow-plan.ts`。

## 12 Background Tasks

源码入口：`packages/core/src/runtime/background/`（`background-task-manager.ts`、`background-task-store.ts`、`notification-queue.ts`）、`tool-dispatcher.ts` 中的后台任务闸门。

## 13 Session

源码入口：`packages/core/src/session/session-store.ts`、`jsonl-event-store.ts`、`apps/cli/src/task-run/task-run-store.ts`、`apps/cli/src/commands/sessions.ts`。

## 14 Context Compact

源码入口：`packages/core/src/context/context-manager.ts`、`request-projection.ts`、`evidence-store.ts`。

## 15 Memory

源码入口：`packages/core/src/memory/`（`memory-manager.ts`、`store.ts`、`validator.ts`、`retriever.ts`、`consolidator.ts`、`engineering-knowledge-store.ts`）。

## 16 Token Budget

源码入口：`packages/core/src/runtime/budget-ledger.ts`、`apps/cli/src/commands/run.ts` 中的预算恢复与快照、`packages/shared` 的预算契约。

## 17 Permission

源码入口：`packages/security/src/policy/`、`guards/`、`approval/`、`audit/`、`forgex policy`（`apps/cli/src/commands/policy.ts`）、`packages/approval`（持久化授权策略）。

## 18 Sandbox 与 Worktree

源码入口：`packages/sandbox/src/`、`apps/cli/src/runtime/windows-srt-helper.ts`、`windows-srt-policy.ts`、`isolated-command.ts`、`apps/cli/src/task-run/review-worktree.ts`、`subagent-worktree.ts`。

## 19 Error Recovery

源码入口：`packages/recovery/src/`（`recovery-manager.ts`、`task-recovery.ts`、`worktree-paths.ts`）、`apps/cli/src/task-run/recovery.ts`、恢复命令 `forgex task diagnose|reconcile|resume`。

## 20 Benchmark

源码入口：`eval/task/`（`run.mjs`、`selftest.mjs`、`repo-benchmark.schema.json`、`repo-benchmark.md`）、`benchmark/run-benchmark.mjs`、`vitest.config.ts`、`vitest.integration.config.ts`。

