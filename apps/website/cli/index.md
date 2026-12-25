# CLI 与 TUI

ForgeX 以终端为主要入口。TTY 下 `chat` 使用 Ink 渲染的 TUI，管道或 `--plain` 时退回纯文本，便于脚本与 CI 使用。

## 命令一览

| 命令 | 作用 |
| --- | --- |
| `forgex connect` | 交互式连接模型，写入 `~/.forgex/config.json` |
| `forgex chat` | 进入交互式会话 |
| `forgex run "<任务>"` | 执行单次任务闭环 |
| `forgex rpc` | 通过 stdio JSONL 向其他语言提供单 Agent 接口 |
| `forgex doctor` | 检查 Node、工作区、数据库、`rg`/`git` 与诊断能力 |
| `forgex tools` | 列出内置工具及风险等级 |
| `forgex sessions` | 查看历史会话（`--tree` 显示轮换链与分支） |
| `forgex config` | 打印最终生效配置（API Key 脱敏） |
| `forgex sandbox` | 打印沙箱能力（工作区隔离 / 资源限制 / OS 隔离） |
| `forgex task` | 任务产物的审阅、诊断、核对与恢复 |
| `forgex workflows` | 查看内置工作流 |

## 单次任务 `run`

```bash
forgex run "修复并验证登录问题"                     # 标准闭环
forgex run "大型迁移任务" --budget extended         # 扩展预算档
forgex run "评估风险" --plan                        # 只读计划模式
forgex run "升级依赖" --worktree                    # 独立 worktree 执行
forgex run "修复门禁失败" --repair                  # 显式启用一次修复+重跑
forgex run "实现需求" --requirements                # 输出验收草案并记录需求追踪
```

也可以从标准输入读取任务内容：

```bash
git diff | forgex run "审查这次改动"
```

<div class="fx-note">
`--repair` 默认关闭。权限拒绝、取消、超时与输出截断的情况下不会触发修复，避免在不确定状态上反复改写代码。
</div>

## 交互式会话 `chat`

```bash
forgex chat
forgex chat --plain                       # 纯文本输出
forgex chat --prompt "分析并修复登录问题"   # 直接进入任务闭环
forgex chat --session <id>                 # 继续指定会话
```

## 跨语言 RPC

```bash
forgex rpc [--config <path>] [--mode standard] [--session <id>]
```

RPC 子进程通过标准输入接收 JSONL 请求，通过标准输出返回响应和 Agent 事件，日志写入标准错误。权限与模型使用启动时加载的 ForgeX 配置；审批请求需要客户端明确答复，超时会拒绝。Python 和 Go 客户端及示例见仓库 `sdks/python` 与 `sdks/go`。接口覆盖单 Agent 会话，不包含 `forgex run` 的任务 Harness，也不支持远程注册语言自定义工具。

## 任务审阅与恢复

```bash
forgex task list                     # 任务列表
forgex task show <runId>             # 任务详情
forgex task diff <runId>             # worktree 差异
forgex task diagnose <runId>         # 中断诊断
forgex task reconcile <runId>        # 人工核对副作用
forgex task resume <runId>           # 安全恢复
forgex task clean <runId>            # 显式清理 worktree
forgex task bg                       # 列出结果未知的后台任务（有则退出码 1）
forgex task bg --confirm-unknown     # 非交互确认放弃（CI 用，写审计记录）
```

大改动请分页审阅补丁，不要拿片段当全貌：

```bash
forgex task diff <runId> --patch --max-bytes 65536
forgex task diff <runId> --patch --patch-offset <上一段的 patchNextOffsetBytes>
```

补丁未看到末尾时，JSON 里 `patchTruncated=true`，终端会显式提示"不得据此整份合并"并给出续看命令。

恢复只从**已持久化且经过校验**的状态继续：只有尚未开始的步骤会自动调度，副作用未知的步骤必须先 `reconcile`。

## 后台任务

`run_command` 支持 `runInBackground`，长命令不会阻塞当前轮次：

```text
forgex run "安装依赖并跑一遍测试"
  → run_command: { program: "pnpm", args: ["install"], runInBackground: true }
  → 返回 { ok: true, taskId: "bg_...", status: "running" }
  → 完成后通过后台任务事件回传退出码
```

模型可用 `background_list`、`background_output`、`background_wait`、`background_stop` 查看、分页读取、等待或取消任务。日志落盘并截断，不直接灌进上下文。

## 下一步

- [架构总览](/architecture/)
- [安全模型](/security/)
