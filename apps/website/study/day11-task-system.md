# Day 11 · Task System

一句话：任务系统把"模型说做完了"翻译成**可验证的步骤状态机**：计划要过依赖校验，步骤要过确定性验收，状态只能按合法边迁移。

## 源码地图

| 文件 | 行数 | 角色 |
| --- | --- | --- |
| `planning/task-planner.ts` | 186 | 编排胶水：create / runSingle / cancel / 恢复 |
| `planning/plan-manager.ts` | 421 | 计划入库校验（自环、悬空、环）、步骤状态机、重规划 |
| `planning/dep-scheduler.ts` | 201 | 纯函数：就绪计算、并行分组 |
| `planning/step-executor.ts` | 472 | 单步执行：AgentLoop → 验收 → 状态推进 → 有限重试 |
| `planning/task-verifier.ts` | 198 | 6 类验收：工具证据 / 文件存在 / 文件变更 / 内容哈希 / 退出码 / git 冲突 |
| `planning/checkpoint.ts` | 260 | 检查点与恢复校验 |
| `apps/cli/src/task-run/task-plan-generator.ts` | 328 | 自然语言 → 结构化计划 + 调整记录 |

## 链路

```text
TaskPlanGenerator.generate(prompt)
  → PlanManager.createPlan()：① 自环 ② 悬空依赖 ③ DFS 三色环检测 ④ 状态初始化
  → [--plan] 展示后退出
  → TaskPlanner.runSingle(planId, maxSteps = steps+2)
      loop:
        computeSchedule(plan) → ready = 依赖全 completed 的 pending + 已 ready
        topologicalOrder(ready) → 取 order[0]（串行）
        StepExecutor.executeStep：
            pending → ready（幂等推进）
            markStepRunning
            Agent.run（白名单 = step.required_tools）
            verifyStep（按 step.verification.type）
            通过 → completed；失败 → 看 retryable 与副作用 → 有限重试（≤min(step.max_attempts, 2)）
        onStepResult → 持久化 + 检查点
  计划终态 → UnifiedHarness 决定进 gate 还是 blocked
```

状态机（`allowedTransitions`）核心边：`pending → ready → running → completed/failed`，`failed → ready`（仅预算内重试），终态不可再迁。

## 设计要点

| 设计 | 作用 |
| --- | --- |
| 建计划即校验 | 环、自环、悬空依赖在副作用前拒绝 |
| 验收与执行分离 | 模型输出只是输入，验收看工具证据 |
| 重试有前提 | 只有"明确可重试且无工具副作用"才重放 |
| 白名单按步骤 | 每步只能看到本步允许的工具 |
| 检查点按步 | 恢复的原子单位是步骤，不是工具调用 |
| 纯函数调度 | `computeSchedule` 不改状态，易单测 |
