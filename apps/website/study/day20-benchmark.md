# Day 20 · Benchmark

一句话：评测的底线是**只看外部证据**——文件内容、退出码、JSONL 事件；不看模型自述，也不做文本相似度。

## 源码地图

| 文件 | 角色 |
| --- | --- |
| `eval/task/run.mjs` | 任务闭环评测入口：离线场景、CI 红线、JSON 输出 |
| `eval/task/selftest.mjs` | 评测器自检（评测自身的可信度） |
| `eval/task/lib/harness.mjs` | `assertCliBuilt` + `runScenario` |
| `eval/task/scenarios/` | 场景定义（含 `critical` 标记） |
| `eval/task/live.mjs` | 真实模型 benchmark（默认关闭、结果分开存放） |
| `benchmark/run-benchmark.mjs` | 仓库级基准脚本 |
| `vitest.config.ts` / `vitest.integration.config.ts` | 单测（并行）与集成（串行：真实 worktree/子 Agent/沙箱/MCP） |

## 链路

```text
pnpm build → pnpm eval:task:selftest → pnpm eval:task
  ├─ assertCliBuilt()：dist 不早于源码，否则拒绝评测（防"测旧包"）
  ├─ 对每个 scenario：起临时工作区 → 跑 CLI → 收集证据
  │    证据 = 文件内容 + 子进程退出码 + task/step/gate 事件 + 审计事件
  ├─ 判定：通过 / 失败 / 红线违规（如把失败报告为 completed）
  ├─ --ci：任一红线或关键场景失败 → exit 1
  └─ 输出 JSON（--json）与汇总报告，可 --keep 保留现场
```

## 设计要点

| 设计 | 作用 |
| --- | --- |
| 外部证据判定 | 不受模型措辞影响，可复现 |
| 红线：错误自报 | "失败却报 completed" 直接判不通过 |
| 构建新鲜度校验 | 防止评测跑在旧 `dist` 上 |
| 离线/在线分离 | 离线评测进 CI；真实模型另开入口 |
| 场景 `critical` 标记 | 关键场景失败即阻断，非关键仅记录 |
| 现场保留开关 | 失败可复现，不靠猜 |
