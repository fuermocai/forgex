# Day 12 · Background Tasks

一句话：后台任务解决的是"工具并发只在同一批内"的跨批次执行需求——代价是引入**第三种状态**：结果未知。这个状态的设计，比跑起来更重要。

## 源码地图

| 文件 | 行数 | 角色 |
| --- | --- | --- |
| `core/runtime/background/background-task-manager.ts` | 518 | 任务生命周期、并发上限、取消、等待、日志 |
| `background-task-store.ts` | 194 | 任务记录与日志落盘 |
| `notification-queue.ts` | 74 | 完成通知队列（注入上下文用） |
| `tool-dispatcher.ts`（`backgroundConflict`） | — | 资源占用与"未知结果"闸门 |

## 链路

```text
run_command(runInBackground=true)
  → BackgroundTaskManager.start()
      ├─ 超过 maxConcurrentTasks(8) → 排队（pendingStarts）
      ├─ 返回 { ok:true, taskId }（只表示"已接受"）
      ├─ 输出写盘（单任务 ≤2MiB，超出截断），按字节分页读取
      └─ 退出时：state=completed/failed，推送通知
AgentLoop 轮次边界：
  drainNotifications() → 作为"运行时事件"注入（显式非用户输入）
  若还有 blocking 任务 → 等待通知，而不是轮询模型
调度器闸门：
  存在 unknown 任务 → 除 background_* 与纯只读外一律拒绝
  任务未结束且占用资源 → 冲突调用拒绝并提示 wait/stop
进程崩溃：
  重启时未结束任务标记 unknown → 禁止自动重试，必须先人工核对
```

## 设计要点

| 设计 | 作用 |
| --- | --- |
| `ok:true` 只代表已接受 | 模型不会把"启动成功"误当"执行成功" |
| 通知与工具结果解耦 | 不破坏 `tool_calls`/`tool` 配对，也不伪造工具调用 |
| 资源锁持有到终态 | 避免"构建结果对应旧代码" |
| `unknown` 三态 | 承认"无法证明副作用是否落盘"，拒绝猜测 |
| 日志分页 + 上限 | 长日志不进上下文，按需读取 |
| 后台排队 | 防止并发命令打爆机器 |
