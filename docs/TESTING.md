# 测试与发布稳定性

ForgeX 的测试分成两个 Vitest 项目，目的不是“跑得快”，而是让失败只由代码决定，而不是由机器负载决定。

## 两个项目

| 命令 | 配置 | 内容 | 并行度 |
| --- | --- | --- | --- |
| `pnpm test` | `vitest.config.ts` | 单元测试：纯函数、内存夹具、短生命周期进程 | 文件级并行 |
| `pnpm test:integration` | `vitest.integration.config.ts` | 真实 Git worktree、本地 HTTP/MCP 服务、长驻子进程、子 Agent 时序 | 单 worker，文件串行 |
| `pnpm test:all` | 两者依次执行 | CI 与发布前使用的完整集合 | 先并行后串行 |

集成用例清单集中在 `vitest.shared.ts` 的 `INTEGRATION_TEST_FILES`。默认项目显式排除这些文件，集成项目只包含这些文件；同一份清单保证不会“两边都跑”或“两边都不跑”。

## 为什么必须串行

以下用例会争用真实资源，并不适合与其它文件并行：

- `apps/cli/test/subagent-manager.test.ts`：每个 worker 创建真实 Git worktree，Windows 上还要启动 `git.exe`；并发创建会在 CI 上放大到数秒级。
- `packages/core/test/subagent-runner.test.ts`：本地 HTTP 假模型 + 真实工具链，取消语义依赖请求已经发出。
- `packages/tools/test/tools.test.ts`、`process-runner.test.ts`：真实子进程与超时/进程树清理。
- `packages/integrations/test/mcp-stdio.test.ts`、`tests/integration/mcp-runtime.test.ts`：本地 stdio 子进程握手。
- `packages/sandbox/test/sandbox.test.ts`、`tests/security/sandbox-security.test.ts`：探测真实后端，可能启动 bwrap / SRT。
- `tests/benchmark/v04-benchmark.test.ts`：CPU 与 I/O 密集。

把这类用例塞回并行池，等于让 CI 的通过率取决于 runner 当时有多忙。

## Flake 处理规则

1. **不加重试。** `vitest` 的 `retry` 保持默认 0。重试只会把真实竞态藏起来，让发布建立在“第二次碰巧过了”上。
2. **先定位竞态，再改测试或产品。** 已修的两个典型：
   - `subagent-runner` 的取消用例原来用固定 `setTimeout(abort, 50)`，runner 启动慢时 abort 发生在首个请求之前，状态变成 `failed`。现在等假模型收到请求后再 abort。
   - `subagent-manager` 的 steering 用例等待两个 worker 同时 `running`，8 秒上限在 Windows CI 上不够；清理时 worker 仍在写文件导致 `ENOTEMPTY`。现在等待上限 30 秒，`fs.rm` 带重试。
3. **失败必须可复现。** 如果一条用例只能在“全量并发”下失败，先把它移入集成清单并串行复跑；仍然失败就是产品问题，不是测试问题。
4. **发布门槛不接受已知 flake。** `draft-release` 依赖 `build-test`，而 `build-test` 在 Linux / Windows / macOS 三平台执行 `pnpm test:all`。任何一条红都阻止出包。

## 文档与实现一致性测试

`tests/docs-claims.test.ts` 把关键声明锁在源码上：

- `apps/cli/README.md` 中出现的每个 `forgex <子命令>` 必须在 `apps/cli/src/main.ts` 里有对应分支。
- README 不得再出现“写文件默认需要审批”这类与 `requireApprovalForWrite=false` 矛盾的表述。
- MCP 集成目录只能有 stdio 客户端与适配器，源码不得引入 `StreamableHTTP` / `SSEClientTransport`，`docs/MCP.md` 必须保留“不提供 MCP 服务端、HTTP/SSE/WebSocket 传输”的声明。
- `executeIsolated(` 只能出现在 `packages/tools/src/execution/run-command.ts`；覆盖范围一旦扩大，测试会强制同步安全文档。

策略矩阵另有 `packages/security/test/policy-docs-consistency.test.ts`，逐格比对 `docs/SECURITY.md` 与 `explainPolicy()` 的真实输出。

## 本地建议

```bash
pnpm test              # 改纯逻辑时，快速反馈
pnpm test:integration  # 改子 Agent / 沙箱 / MCP / 进程执行时
pnpm test:all          # 提交前或改文档声明时
```

新增会创建真实 worktree、绑定端口、启动长驻进程或依赖时序的用例时，把它加入 `INTEGRATION_TEST_FILES`，不要靠调大 `testTimeout` 混在并行池里。
