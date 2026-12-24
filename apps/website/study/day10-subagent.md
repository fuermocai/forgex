# Day 10 · SubAgent

一句话：子代理不是"再开一个 Agent"，而是**权限更小、预算更紧、隔离更强**的一次委托：工具集收敛、并发受控、产物需人工审阅。

## 源码地图

| 文件 | 行数 | 角色 |
| --- | --- | --- |
| `packages/core/src/subagent/delegation-manager.ts` | 219 | 权限收敛、信号量、取消传播、结果汇总 |
| `subagent/sub-agent-runner.ts` | 454 | 单子代理执行：scoped registry、ResourceLimiter、事件跟踪 |
| `subagent/resource-limiter.ts` | 161 | 子代理本地预算（token/工具/迭代/时长） |
| `subagent/result-aggregator.ts` | 180 | 结果合并 |
| `apps/cli/src/runtime/subagent-manager.ts` | 约 700 | CLI 侧 Worker：独立 worktree、共享预算账本、release |
| `apps/cli/src/task-run/subagent-worktree.ts` | — | 子代理工作树创建与补丁 |

## 链路

```text
delegate(specs, { parentTools, maxConcurrency ≤ 3, signal })
  ├─ 逐个 spec 做权限收敛：allowed_tools ⊆ parentTools 否则 DENIED 结果
  ├─ Semaphore(3) 排队，FIFO 启动
  ├─ 每个子代理：
  │    ├─ scopedRegistry（只含允许工具；**不含 delegate_task** → 物理禁止递归）
  │    ├─ ResourceLimiter（本地预算，超限抛 SUBAGENT_BUDGET_EXCEEDED）
  │    ├─ AgentLoop.run(spec.prompt)
  │    └─ 结果 → SubAgentResult（成功/失败/取消/超预算）
  └─ 汇总：total / succeeded / failed / cancelled / budgetExceeded / durationMs
父任务取消 → AbortSignal 传播到所有运行中子代理
```

## 设计要点

| 设计 | 作用 |
| --- | --- |
| 权限子集校验 | 子代理不可能拿到父任务没有的工具 |
| 递归物理禁止 | 靠 scoped registry 里没有委托工具，而不是靠提示词 |
| 并发默认 3、硬上限 10 | 防止子代理风暴打爆机器与 API |
| 失败隔离 | 一个子代理失败不影响其他 |
| 不抛异常 | 全部转 `success=false`，父流程可继续 |
| 独立 worktree（CLI 侧） | 子代理改动不直接落父工作区 |
