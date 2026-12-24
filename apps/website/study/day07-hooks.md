# Day 07 · 拦截与校验链路

一次工具调用在真正落地之前，要经过一条固定的校验链。理解这条链的顺序，是二次开发时"该在哪里加检查、加完会不会被绕过"的前提。

## 源码地图

| 文件 | 作用 |
| --- | --- |
| `packages/core/src/runtime/tool-dispatcher.ts` | 所有工具调用的唯一入口，校验与执行的编排者 |
| `packages/core/src/agent/extensions.ts` | `ExtensionRegistry`：注册工具与斜杠命令 |
| `packages/core/src/agent/advisor.ts` | 可选的模型复审（plan / tools / final），只读、有预算上限 |
| `packages/security/src/policy/policy-engine.ts` | 策略判定（模式 × 风险级 × 事实） |
| `packages/security/src/approval/approval-manager.ts` | 人工审批生命周期 |

## 固定流水线

```text
tool_call
  → 白名单预检（allowedTools 之外的调用直接拒绝）
  → 参数解析（JSON 非法也要产出一条可回填的结果）
  → 审计 tool_call
  → Zod 校验（Schema 是参数的唯一真相）
  → 可写路径窄化（修复场景专用，失败即拒绝）
  → 资源冲突检查（同批并发、后台任务占用、未确认副作用）
  → 路径预检（写操作在审批前暴露越界）
  → 策略判定 → 审批（失败/超时按拒绝）
  → 执行（超时、取消、异常都转结果）
  → 输出按字节截断 → 审计 tool_result → 事件广播
```

要点：**顺序是固定的**——硬性拒绝永远早于审批，审批永远早于执行。二次开发新增检查时，只有放在正确位置才有效。

## 扩展点

| 想加的能力 | 正确落点 | 注意 |
| --- | --- | --- |
| 新工具 | `packages/tools/src/<域>/` + 注册到 `ToolRegistry` | 在定义里声明 `riskLevel`、`timeoutMs`、`maxOutputBytes`、资源访问 |
| 新命令 | `apps/cli/src/commands/` + `main.ts` 分支 | 返回码 0/1/2 语义要与现有命令一致 |
| 新策略 | `packages/security/src/policy/` | 判定顺序不可倒置；未知配置应保守拒绝 |
| 新审批方式 | `packages/approval` + `security/approval` | 审批只决定"是否放行"，不替代沙箱隔离 |
| 新事件消费 | `events` 总线订阅 | 事件是观察通道，不参与控制流 |
| 模型级复审 | `Advisor`（可选开启） | 复审有独立超时与次数上限；复审失败（超时、请求失败、输出不可解析）返回 `failed: true` 且 `checked: false`，按"未执行"处理，不当作通过、也不回灌给主模型 |

## 设计要点

| 设计 | 效果 |
| --- | --- |
| 单一入口 | 任何工具都无法绕过审计、策略与审批 |
| 失败关闭 | 路径窄化、策略判定、审批环节出错一律拒绝 |
| 结果必产出 | 无论成功失败，都有一条带 `callId` 的结果回填给模型 |
| 审计成对 | `tool_call` 与 `tool_result` 成对写入，便于事后还原 |
| 输出截断而非报错 | 超长结果可读、可续读，不打断循环 |
| 资源级串行 | 同批调用按资源冲突建立先后，避免并发写冲突 |

## 二开建议

1. **先读 `execute` 的完整实现**，确认你的检查点在"策略前"还是"执行后"；位置错了，绕过路径就会出现。
2. **不要新增第二条调用链**。新工具或新宿主都应走 `ToolDispatcher`，否则权限与审计无法保持一致。
3. **声明式元数据优先**：能通过 `riskLevel` / 资源访问 / 超时表达的限制，不要再写一遍自定义逻辑。
4. **审计字段只增不改**：下游可能按字段消费，改名会破坏既有分析脚本。
