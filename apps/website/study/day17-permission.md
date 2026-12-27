# Day 17 · Permission

一句话：ForgeX 只有一个 `yolo` 放开权限模式；工具调用不逐项审批，硬拒绝、工作区校验和 OS 沙箱规则仍然执行。

## 源码地图

| 文件 | 角色 |
| --- | --- |
| `packages/security/src/policy/policy-engine.ts` | 判定顺序：工具拒绝 → 保护路径 → 程序 → 计划只读 → yolo 放行 |
| `policy/defaults.ts` | 默认策略、`HARD_DENIED_PROGRAMS`、风险标签 |
| `guards/workspace-guard.ts` | 工作区边界与可写根 |
| `guards/command-guard.ts` | 命令结构校验（程序名 + 参数数组） |
| `approval/approval-manager.ts` | CLI 与工作流显式审批节点的生命周期 |
| `audit/audit-logger.ts` | 审计事件落盘 |
| `apps/cli/src/commands/policy.ts` | `forgex policy [--json]`：解释唯一模式下的实际判定 |

## 判定链路

```text
ToolDispatcher.evaluate()
  ├─ 1. 工具声明的硬拒绝与外部工具限制
  ├─ 2. 写入/执行路径命中 protectedPaths → deny
  ├─ 3. 命令与参数命中硬拒绝或配置拒绝规则 → deny
  ├─ 4. /plan 开启时，非只读操作 → deny
  ├─ 5. toolPolicies 中显式 deny → deny
  └─ 6. 其余调用由 yolo 放行
```

## 设计要点

| 设计 | 作用 |
| --- | --- |
| 判定顺序固定 | 硬拒绝永远先于 yolo 放行 |
| 只有显式 deny 能收紧权限 | 旧配置中的 allow/ask 与程序白名单不再改变 yolo 判定 |
| 结构化命令（program + args） | 不做 Shell 拼接，消除注入面 |
| 沙箱与权限分开 | OS 沙箱缺失或探测失败时，命令执行仍会被拒绝 |
| `forgex policy` 与运行时同源 | CLI 展示与真实判定不会漂移 |

计划展示确认和工作流中显式配置的审批节点仍会等待用户确认。它们控制任务是否开始或进入某个节点，不是逐工具权限模式。
