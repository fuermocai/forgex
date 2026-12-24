# Day 03 · Model Provider

一句话：**协议差异收敛在适配器，路由差异收敛在路由器**；core 只认识 `ModelProvider` 接口，不认识 OpenAI、Anthropic 或 vLLM。

## 源码地图

| 文件 | 行数 | 角色 |
| --- | --- | --- |
| `packages/models/src/types.ts` | — | `ModelProvider` / `ChatRequest` / `ChatResponse` / `TokenUsage` 契约 |
| `openai-compatible.ts` | 541 | Chat Completions：SSE 解析、tool_calls 按 index 拼接、超时/取消/有限重试 |
| `anthropic-messages.ts` | — | Messages API 适配 |
| `openai-responses.ts` | — | Responses API 适配 |
| `model-router.ts` | 231 | 能力过滤、tier 排序、失败冷却、回退 |
| `routed-provider.ts` | 108 | 把路由器包装成对上层透明的 `ModelProvider` |

## 链路

```text
createProvider(config) → 具体 Provider（按协议选）
  或 ModelRouter.register(descriptors) → select(request) → RoutedModelProvider
  → provider.chat(request, { onDelta, onFirstToken })
      ├─ 组装 headers（API Key 只进请求头）
      ├─ fetch(url, { signal: AbortSignal.any([timeout, userSignal]) })
      ├─ 非 2xx：读有限 body（≤2000 字符）→ 归一错误
      ├─ SSE：按行切 event，追加 delta
      ├─ tool_calls：按 index 累积 id/name/args 片段
      └─ 结束：usage 归一（prompt/completion/total/cached）
```

关键保证（源码注释原文）：

- 只依赖全局 `fetch`，不引入 HTTP SDK，减少供应链面。
- **一旦已向 UI 输出增量就禁止自动重试**，否则会出现重复文本。
- API Key 只出现在请求头，不进日志、错误 details、会话记录。

## 设计要点

| 设计 | 落点 | 作用 |
| --- | --- | --- |
| 适配器 | 三个协议各一实现 | 上层只处理统一的 `ChatResponse` |
| 策略 + 路由 | `ModelRouter.select` | 能力/成本/上下文窗口多维选择 |
| 装饰器 | `RoutedModelProvider` | 把"选择 + 失败回退"对 core 透明 |
| 中断保护 | `ModelStreamInterruptedError` | 已出增量后禁止换模型拼接 |
| 健康冷却 | `failCooldownMs = 30_000` | 避免连续打挂同一个模型 |
