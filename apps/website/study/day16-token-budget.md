# Day 16 · Token Budget

一句话：预算是**分层账本**——本地上限与全局上限分开记，Worker 并发与累计名额分开管；超限不是"警告"，是硬中断。

## 源码地图

`packages/core/src/runtime/budget-ledger.ts`（201 行）、`packages/shared` 中的 `TaskBudgetLimits` / `TaskBudgetController` 契约、`apps/cli/src/commands/run.ts` 中的快照恢复与 `--reset-budget`。

## 结构

```text
BudgetLedger
├─ shared（任务级，所有 Worker 共用）
│   limits / startTime / restoredElapsedMs / usage{tokens,toolCalls,iterations,elapsed,workersStarted}
│   activeWorkers / workerWaiters / exceededReason
├─ local（每个 Ledger 实例自己的上限）
│   localUsage / localStartTime / localExceededReason
└─ 能力
    recordTokens / recordToolCalls / recordIteration（先查本地，再查全局，原子累加）
    tryAcquireWorker / acquireWorker(signal) / releaseWorker（并发与累计两个维度）
    reserveAdmissionTokens(n) → admissionView（只看剩余，不真扣）
    restore(limits, usage)（校验有限非负后恢复）
```

判定顺序（`record`）：非法计数直接 false → 已超限 false → 本地超限置 `localExceededReason` → 全局超限置 `shared.exceededReason` → 累加并回调快照。

## 设计要点

| 设计 | 作用 |
| --- | --- |
| 本地/全局双上限 | 单个 Agent 不能吃掉整个任务预算 |
| 并发 ≠ 累计 | `releaseWorker` 只恢复并发，`workersStarted` 永不回退 |
| 准入视图只读 | 预留不产生真实扣减，避免"预估即消费" |
| 单调时钟 | 系统时间调整不影响时长预算 |
| 恢复严格校验 | 非法快照直接拒绝，不带病续跑 |
| 变更即回调 | 宿主可持久化快照，崩溃后恢复 |
