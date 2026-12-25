# Day 14 · Context Compact

一句话：ForgeX 的压缩是**确定性截断，不是模型摘要**——可测试、可审计、不增加的模型调用，代价是"信息按新近度丢，而不是按重要性丢"。

## 源码地图

| 文件 | 行数 | 角色 |
| --- | --- | --- |
| `core/context/context-manager.ts` | 460 | 预算计算、四步压缩、证据外置、轮换交接 |
| `context/request-projection.ts` | 243 | 请求级投影（不改历史）、`calibratePromptFactor` |
| `context/evidence-store.ts` | 189 | 超长输出的外置存储与占位符渲染 |
| `context/repository-context.ts` | — | 仓库上下文渲染 |

## 压缩顺序（破坏性从小到大）

```text
0. 证据外置：单条工具输出 ≥600 tokens → 搬进 EvidenceStore，消息里留引用
1. 截断历史工具输出（默认单条 ≤900 tokens）
2. 按 user 消息边界删除最旧完整轮次
3. 更强地截断工具/助手消息
4. 必要时截断当前轮内容，保证请求不超限

预算 = contextWindow − maxOutputTokens − safetyMargin(512)
超过 90% → 本轮结束后轮换到新会话（交接材料 ≤1200 tokens，保留最近 3 条用户指令）
```

协议安全：只从 user 消息处切割，不会产生孤立 `tool_result`；但**发送前仍要再跑一次** `repairProtocol`。

## 设计要点

| 设计 | 作用 |
| --- | --- |
| 确定性压缩 | 无额外模型调用，可单测、可复现 |
| 分级破坏 | 先丢"可重取"的工具输出，再丢整轮，最后才动当前轮 |
| 证据外置优先于截断 | 长输出可回溯，不是直接消失 |
| 请求级投影 | 投影只影响本次请求，不改会话历史 |
| 偏差因子校准 | 用真实 usage 校准估算，避免长期高估/低估 |
| 轮换而非无限压缩 | 会话语义清晰，交接材料确定性生成 |

## 证据的生命周期

证据落库后不会永久堆积，回收靠三件事：

1. **引用计数**：外置时 `retain(id)`，占位符从上下文消失后 `release(id)`。每次 `build` 结束做一次对账（而不是散在各压缩分支里），避免漏放导致证据被永久钉住。
2. **保留策略**：`EvidenceStore` 支持 `maxRecords`（默认 5000）、`maxBytes`（默认 64 MiB）与 `retentionMs`，`prune()` 从最旧开始淘汰。
3. **两层保护**：`retainCount > 0` 与 `protectSession()` 登记的活动会话都不会被 `prune` 清掉——宁可短暂超限，也不让上下文里的占位符变成死链。`delete()` 对被引用的证据默认拒绝，确认无用才 `force`。
