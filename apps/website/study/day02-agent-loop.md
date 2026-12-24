# Day 02 · Agent Loop

一句话：这是一个**单轮多步**的推理循环，核心承诺不是"聪明"，而是**协议永不破损**——每个 `tool_call_id` 一定有对应 tool 消息，任何失败都以返回值表达，不向上抛异常。

## 源码地图

| 文件 | 行数 | 角色 |
| --- | --- | --- |
| `packages/core/src/agent/agent-loop.ts` | 962 | 循环主体、预算门、模型调用、Advisor 介入、压缩触发 |
| `agent/loop/message-protocol.ts` | — | 请求前协议自检与修复（`repairProtocol`）、临时上下文插入 |
| `agent/loop/tool-messages.ts` | — | 合成 tool 消息、结果内容渲染、错误归一 |
| `agent/loop/tool-signatures.ts` | — | 调用签名与形状签名（重复检测） |
| `agent/convergence-guard.ts` | 204 | compact 模式下的收敛策略与阶段投影 |
| `agent/progress-detector.ts` | 281 | 重复阈值、Token/时长预算停滞判定 |

## 一轮 turn 的链路

```text
run(userText)                                     // 962 行文件的主体
  ├─ 组装 availableTools（registry.specs() ∩ allowedTools）
  ├─ ProgressDetector（repeatThreshold=3 / maxTokens / maxDurationMs）
  ├─ [compact] ConvergenceGuard + 初始源码 handoff（走 dispatcher，不绕过）
  ├─ append(user message) + emit(user:message)
  └─ for (iteration = 1; ; iteration++)
       ├─ budgetLedger.recordIteration() 失败 → BUDGET_EXCEEDED
       ├─ progress.checkBudget() → 预算停滞即终止
       ├─ iteration > maxIterations → max_iterations
       ├─ drain 后台通知（只在轮次边界注入，绝不插进 tool_calls 之间）
       ├─ signal.aborted → aborted
       ├─ [compact] 确定性压缩通知（不额外调模型）
       ├─ context.build() + repairProtocol() + insertContextMessages()
       ├─ measureRequest() → 超窗即 CONTEXT_OVERFLOW
       ├─ 准入检查：estimatedPrompt × promptFactor + 最小输出 256
       ├─ provider.chat()（流式；AbortSignal 合并）
       ├─ metrics.recordModelCall + recordTokens + progress.addTokens
       ├─ Advisor 复审（plan / tools / final，受 maxChecks 限制）
       ├─ append(assistant)（空 assistant 轮不入历史）
       ├─ tool_calls → dispatcher.executeMany（并发≤3、同资源串行）
       ├─ 回填 tool 消息 → 下一轮
       └─ 无 tool_calls 且 finishReason=stop/length → 结束
```

## 设计要点

| 设计 | 实现 | 为什么重要 |
| --- | --- | --- |
| 失败即返回值 | 模型异常、取消、预算耗尽全部 `return { reason }` | 上层不需要 try/catch 区分 8 种结束原因 |
| 协议自检前置 | `repairProtocol` 在发送前补齐/清理 | 兼容服务端对孤立 tool_result 的严格校验 |
| 重复检测 | `repeatThreshold` 默认 3，构造时下限 2 | 阻止"同工具同参数"死循环，不需要模型自觉 |
| 空 assistant 轮丢弃 | `content || tool_calls` 才 append | OpenAI 兼容端点会拒绝空 assistant 消息 |
| 后台通知解耦 | 只在轮次边界注入 + 标注非用户输入 | 避免破坏 `tool_calls`/`tool` 配对 |
| 准入检查 | 估算输入 × 1.15 + 最小输出 256 | 提前拒绝必然失败的请求，省一次计费 |
| 预算双层 | `recordIteration` / `recordTokens` / `progress` | 账本与局部停滞判定互补 |
