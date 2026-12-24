# Day 06 · Tool Execution

一句话：`ToolDispatcher` 是**所有工具调用的唯一通路**，七段流水线固定，无论成功、失败、拒绝、超时、取消，都产出一条可回填的 `ToolResult`。

## 源码地图

`packages/core/src/runtime/tool-dispatcher.ts`（880 行）、`packages/tools/src/tool-result.ts`、`crates/executor/`（真实进程执行）。

## 流水线

```text
execute(call)
  0. 白名单预检（不在 allowedTools → TOOL_NOT_ALLOWED，不审计）
  1. parseArguments（非法 JSON → 仍产结果）
  2. audit(tool_call) → 拿 auditId
  3. Zod 校验（parseInput）
  4. allowedWritePaths 窄化限制（仅修复场景；失败关闭）
  5. 资源冲突：与 unresolvedResources / backgroundResources 冲突 → 拒绝
  6. 路径预检 precheckPaths（写操作在审批前暴露越界）
  7. 策略判定（PolicyEngine；alwaysRequireApproval 在非 yolo 下升级为 ask）
  8. 审批（失败/超时按拒绝）
  9. 执行 runWithDeadline（超时/取消终止等待）
 10. finalize：输出按字节截断、审计 tool_result、发事件
executeMany(calls)
  ├─ 逐条解析资源访问
  ├─ 与已排程的冲突调用建立先后依赖（读写同资源串行）
  └─ 并发上限默认 3，结果顺序与入参一致
```

## 设计要点

| 设计 | 作用 |
| --- | --- |
| 单一入口 | 权限、审计、预算、截断不可能被某个工具绕过 |
| 异常不上抛 | `catch` 兜底转 `TOOL_FAILED`，循环不崩 |
| 结果必须有 | 协议配对靠 `callId`，上层不需要"补救" |
| 资源级串行 | `accessesConflict` 决定同批调用的先后 |
| 未确认副作用锁 | `unresolvedResources` 阻止后续写操作，直到人工核对 |
| 输出限流 | `maxOutputBytes` 截断而非抛错，避免超长日志打爆上下文 |
