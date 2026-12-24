# 产品边界与楔子（v1.x）

## 结论

ForgeX 只做一个楔子：**受控内网里的运维 + 改码 Agent**。

它服务的场景是：工程师在一个受管工作区里，让 Agent 读代码、改代码、跑测试，并通过 SSH / DevOps 工具诊断和操作内网主机；每一次写文件、执行命令、访问远端都要留下可审计的记录，危险动作默认被策略拦住。不是“什么都能干的通用 Agent”，而是“在受控环境里能把事做完、且事后说得清”的 Agent。

## 为什么选这个楔子

- **差异化在边界，不在模型。** 通用 coding Agent 的竞争集中在本地补全、IDE 体验和模型质量；ForgeX 的优势在权限收口、审批、审计、worktree 隔离和 fail-closed 的沙箱路由。这些恰好是内网运维场景的准入条件。
- **已有能力在同一条线上。** SSH 远端只读/执行、DevOps 诊断、任务 Harness、质量门禁、`policy explain` 都能直接服务这个场景，不需要另起产品。
- **可验证。** 楔子是否做深，可以用“一条内网变更从计划、审批、执行到审计回放是否闭环”来衡量，而不是用功能数量衡量。

不选“高审计的 coding Agent”作为主楔子的原因：它同样需要审计，但决胜点是模型体验与 IDE 集成，ForgeX 在这两项上没有结构性优势；审计能力可以作为该楔子的子集复用，而不是主战场。

## 核心能力（默认开启，属于楔子）

| 能力 | 默认状态 | 边界 |
| --- | --- | --- |
| 本地读/写/搜索/编辑 | 开启 | 受 `WorkspaceGuard`、受保护路径与策略约束 |
| `run_command` | 开启，执行前审批 | `shell: false`，`CommandGuard` 硬拒绝，按平台探针路由 OS 沙箱 |
| SSH 远端检查/执行 | 配置主机后开启 | 远端命令不受本地 OS 沙箱隔离；逐次审批与审计 |
| DevOps 诊断 | 开启 | 只读诊断优先；变更类操作走命令审批 |
| Git worktree 隔离 | 开启 | 只隔离文件视图，不提供进程/网络隔离 |
| 审批、审计、策略解释 | 开启 | `forgex policy explain` 是策略的唯一可读说明入口 |
| 子 Agent 并行 | 开启（Windows SRT 后端除外） | 共用任务预算；每个 worker 独立 worktree |

## 实验性能力（默认关闭，不承诺兼容）

这些能力保留代码与测试，但不作为楔子承诺；默认配置不启用，文档与 `forgex doctor` 应标明 experimental。开启前必须理解其信任边界。

| 能力 | 默认 | 开启方式 | 已知边界 |
| --- | --- | --- | --- |
| 浏览器自动化 | 关闭 | `tools.browserAutomation.enabled=true` 且配置命令 | 外部浏览器进程不在 ForgeX 沙箱内；按 host 白名单 |
| 代码执行会话（Node/Python REPL） | 关闭 | `tools.codeExecution.enabled=true` | 长驻进程，资源与清理由会话管理器负责 |
| DAP 调试 | 关闭 | 配置 `tools.debugAdapters` | 适配器是外部进程，权限等同当前用户 |
| MCP | 关闭 | 配置 MCP server | 仅 stdio；每次调用审批；`yolo` 拒绝；子进程不受沙箱隔离 |
| LSP | 关闭 | 配置 `tools.languageServers` | 语言服务器是外部进程 |
| 工作流 / 自治编排 | 关闭 | 显式命令或配置 | 不进入默认聊天主链路；失败恢复语义弱于任务 Harness |
| 桌面端 | 预览 | 安装 Windows x64 包 | 仅 Windows 验证；复用 CLI 运行时 |

已由测试锁定默认值：`apps/cli/test/product-scope.test.ts` 断言 `codeExecution`、`browserAutomation`、`debugAdapters`、`languageServers` 在无配置时均为关闭/空。

## 非目标

- 不做 MCP 服务端、插件市场、HTTP/SSE 传输与 OAuth。
- 不做浏览器优先的通用自动化，不把浏览器作为默认工具。
- 不用“功能数量”作为版本卖点；新增能力若不能提升内网可达性或审计可信度，默认归入 experimental。
- 不把 Git worktree、临时目录或 Rust Executor 宣传成 OS 沙箱。

## 版本决策规则

一个新能力进入核心，必须同时满足：

1. 直接服务“受控内网运维 + 改码”闭环；
2. 有明确的策略、审批、审计落点；
3. 有真实资源下的稳定性测试，而不是只在 mock 里通过；
4. 文档声明有对应的一致性测试。

只满足 1 但不满足 2–4 的，标 experimental、默认关闭，不进入发布说明的主能力列表。

## 接下来 90 天

1. **确定性**：集成用例串行、flake 清零、CI 三平台跑 `pnpm test:all`，红灯不出包（见 [TESTING.md](./TESTING.md)）。
2. **文档即测试**：命令列表、MCP 仅 stdio、沙箱仅 `run_command`、策略矩阵全部由测试锁住。
3. **楔子做深**：优先补“内网变更闭环”——按主机的最小权限策略、变更前 diff/计划、执行后审计回放；暂不扩新工具品类。
