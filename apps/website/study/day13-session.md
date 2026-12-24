# Day 13 · Session

一句话：会话是**追加式事件日志**（JSONL）+ 内存索引；它不是数据库，也不做压缩——这决定了它的恢复能力上限。

## 源码地图

| 文件 | 行数 | 角色 |
| --- | --- | --- |
| `core/session/session-store.ts` | 338 | 会话记录、消息、轮换/分叉关系、`AuditSink` 实现 |
| `core/session/jsonl-event-store.ts` | 1 | 仅再导出 `@forgex/shared` 的实现（实现只有一份） |
| `shared/src/utils/jsonl-event-store.ts` | 104 | 真正的追加、读取、缓存、损坏检测 |
| `apps/cli/src/commands/sessions.ts` | — | `list` / `--tree` / `fork` |

## 链路

```text
new SessionStore(path)
  ├─ JsonlEventStore(path)
  └─ readAll()：整文件读入 → 逐行 JSON.parse + 结构校验 → 内存事件数组

createSession() → session.created 事件
appendMessage() → message 事件（含 role/tool_calls/ts）
轮换：上下文达 90%（CONTEXT_ROTATION_THRESHOLD）→ 新会话 + session.rotated + 交接材料
分叉：sessions fork <id> --at <messageEventId> → parentMessageId 关联
关系推导：root / rotation / fork / child / orphan → 构树（默认最多 20 棵根）

audit 事件与 session 事件共用同一 JSONL 存储（SessionStore 实现 AuditSink）
```

## 设计要点

| 设计 | 作用 |
| --- | --- |
| 追加写、单文件 | 无迁移成本，崩溃后最多丢最后一行 |
| 事件带 `parentId` | 支持树形关系与分叉 |
| 读取带 size 缓存 | 未追加时零解析 |
| 损坏即抛错（带行号） | 拒绝把损坏数据当历史继续跑 |
| 轮换阈值固定 90% | 行为可预期，不开放配置（设计要求） |
