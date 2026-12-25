# Day 18 · Sandbox 与 Worktree

一句话：这里有三件不同的事——**工作区校验**（路径在不在授权根）、**资源限制**（超时/输出/进程树）、**OS 级隔离**（namespace/seccomp）。把它们混成一句"有沙箱"是安全事故的开始。

## 源码地图

| 文件 | 角色 |
| --- | --- |
| `packages/sandbox/src/manager/capability-detector.ts` | 能力报告：每项带 category / available / verified / reason |
| `sandbox/providers/os-sandbox-provider.ts` | OS 级探针与执行入口 |
| `providers/bubblewrap.ts` / `wsl-bubblewrap.ts` / `seatbelt.ts` | Linux / WSL2 / macOS 实现 |
| `providers/temp-dir-provider.ts` / `git-worktree-provider.ts` | **工作区隔离**（明确不算 OS 沙箱） |
| `apps/cli/src/runtime/windows-srt-helper.ts` / `windows-srt-policy.ts` | Windows SRT（Alpha，主要覆盖 `run_command`） |
| `apps/cli/src/task-run/review-worktree.ts`（573 行） | 可审阅 worktree：干净检查、失败关闭、删除前复核 |

## 能力分类（源码里的硬约束）

```text
rustExecutor  → 超时 / 输出限额 / 进程树清理（资源限制）
git           → worktree（workspace_isolation）
tempDir       → 临时目录（workspace_isolation）
osSandbox     → os_isolation，仅真实探针成功才 available
untrustedExecution.allowed = osSandbox.available
```

`review-worktree` 的边界写得很直白（源码原文）：

- 进程仍以当前用户身份运行，能读 worktree 外文件与网络；
- 没有 namespace / seccomp / 资源配额；
- 隔离只体现在"改哪个目录、提交到哪个分支"。

## 链路（worktree 任务）

```text
forgex run --worktree
  → assertCleanRepo（含未跟踪文件）→ 不干净直接拒绝，绝不 stash/reset
  → createReviewWorktree（从基线 commit 建目录 + 分支，路径包含校验）
  → 任务在该目录执行（工具 cwd 指向 worktree）
  → 结束不自动合并、不复制回、不自动删除
  → forgex task diff <runId> 审阅；task clean <runId> 显式清理（删除前复核归属）
```

## 归属复核的四个凭据

`task diff` / `task clean` 都要先确认"磁盘上这个目录真的是这个 runId 的产物"，靠四件事交叉验证：

| 凭据 | 作用 |
| --- | --- |
| 目录名 = `run-<runId>` | 最直观的一层，但目录可以被人改名，单靠它不够 |
| 路径指纹 `pathHash` | `sha256(runId \0 repoRoot \0 path)` 前 16 位随记录落库；记录被改过/移植过时立刻暴露（旧记录无该字段则跳过） |
| `realpath` 仍在管理根内 | 防软链接、挂载点逃逸 |
| `git worktree list` 登记 | 防"同名目录被塞进管理根"，也是目录被移动后的唯一线索 |
