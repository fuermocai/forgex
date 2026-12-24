# Day 19 · Error Recovery

一句话：恢复的核心不是"重试"，而是**分类**——能自动继续的只有"从未开始"的步骤；结果未知的一律进人工核对，模型无权判定。

## 源码地图

| 文件 | 行数 | 角色 |
| --- | --- | --- |
| `packages/recovery/src/task-recovery.ts` | 508 | 六类步骤分类、worktree 归属校验、诊断结论 |
| `recovery/recovery-manager.ts` / `worktree-paths.ts` | — | 恢复编排与路径推断 |
| `apps/cli/src/task-run/recovery.ts` | — | CLI 侧 `diagnose` / `reconcile` / `resume` |
| `core/planning/checkpoint.ts` | 260 | 快照写入与校验 |
| `apps/cli/src/commands/run.ts`（恢复段） | — | 只从校验过的快照恢复；快照冲突直接 blocked |

## 六类分类

| 分类 | 含义 | 恢复行为 |
| --- | --- | --- |
| `verified_done` | 已完成且验收通过 | 直接跳过 |
| `manual_done` | 已完成，验收来自人工确认 | 跳过，标注来源 |
| `resumable` | pending/ready 且无执行记录 | 自动调度 |
| `needs_reconciliation` | 中断时处于 running，副作用未知 | **禁止自动重试**，等人工 |
| `failed` | 已知失败 | 等人工决定是否重试 |
| `blocked` | 人工决定暂不继续 | 保持 |

## 链路

```text
崩溃/中断
  → forgex task diagnose <runId>
      ├─ 读 run 记录 + 步骤快照 + 步骤执行记录
      ├─ 校验 worktree 归属（缺失/换根/改名 → problems）
      ├─ 逐步骤分类 + 下游影响面
      └─ verdict：finished / resumable / needs_reconciliation / unrecoverable
  → forgex task reconcile --confirm-done | --confirm-retry | --block（逐步骤人工决定）
  → forgex task resume <runId>
      ├─ assertResumable()：只接受已校验快照
      ├─ 计划快照与门禁/修复快照不一致 → blocked，拒绝自动恢复
      ├─ 预算从快照恢复（不重复计费）
      └─ 只调度 resumable 步骤
```

## 设计要点

| 设计 | 作用 |
| --- | --- |
| 步骤是恢复原子单位 | 不做工具级续跑，避免"半个副作用" |
| 不信任 LLM 的 `idempotent` | 幂等必须来自可信工具定义 |
| 未知即人工 | 承认"无法证明"，不猜 |
| 快照交叉校验 | 计划与门禁不一致 = 数据不可信 = blocked |
| worktree 归属复核 | 不猜测、不删除、缺证据即报问题 |
| 预算快照恢复 | 续跑不重复计费 |
