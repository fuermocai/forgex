# Day 17 · Permission

一句话：权限是**四模式 × 风险级 × 事实**的三维判定，硬拒绝规则在所有模式下都成立；人工审批不能替代沙箱隔离。

## 源码地图

| 文件 | 角色 |
| --- | --- |
| `packages/security/src/policy/policy-engine.ts` | 判定顺序：保护路径 → 程序 → 工具覆盖 → 模式 |
| `policy/defaults.ts` | 默认策略、`HARD_DENIED_PROGRAMS`、风险标签 |
| `guards/workspace-guard.ts` | 工作区边界与可写根 |
| `guards/command-guard.ts` | 命令结构校验（程序名 + 参数数组） |
| `approval/approval-manager.ts` | 审批生命周期、等待、超时 |
| `audit/audit-logger.ts` | 审计事件落盘 |
| `apps/cli/src/commands/policy.ts` | `forgex policy [--json]`：打印生效矩阵 |

## 判定链路

```text
ToolDispatcher.evaluate()
  ├─ 1. 保护路径（riskLevel ≠ read 时检查写入路径是否命中 protectedPaths）
  ├─ 2. 程序检查（execute/privileged）：空程序 → deny；HARD_DENIED_PROGRAMS → deny；
  │      allowedPrograms 非空且未命中 → ask（保留人工通道，不是 deny）
  ├─ 3. 工具覆盖（toolPolicies）：deny > ask > allow，deny 立即返回
  └─ 4. 模式矩阵
        readonly：read=allow，其余 deny
        standard：read=allow，write=按配置 ask 或 allow，execute=ask，privileged=deny
        trusted ：privileged=ask，execute=按配置 ask，其余 allow
        yolo    ：全部 allow（用户承担风险）
        未知模式：deny（防御）
 + alwaysRequireApproval（非 yolo）把 allow/ask 升级为 ask
 + 审批失败/超时 → 按拒绝
```

## 设计要点

| 设计 | 作用 |
| --- | --- |
| 判定顺序固定 | 硬拒绝永远先于模式放行 |
| `ask` 而不是 `deny` 表示"白名单未命中" | 不误杀合法但少见的命令，保留人工通道 |
| 结构化命令（program + args） | 不做 Shell 拼接，消除注入面 |
| 未知模式 deny | 配置写错不会变"全放行" |
| `alwaysRequireApproval` | 敏感工具（MCP、浏览器、LSP 应用编辑、记忆写）每次确认 |
| `forgex policy` 与运行时同源 | 文档/CLI 展示与真实判定不会漂移 |
