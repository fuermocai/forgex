/**
 * run_command：受控执行外部命令。
 *
 * 安全边界（务必逐条理解）：
 *  - 输入是 `program + args[]`，不存在命令字符串，永远 `shell: false`；
 *  - 程序/参数先经 CommandGuard 结构校验，再由 Dispatcher 做策略判定与审批；
 *  - 工作目录必须位于授权工作区内（WorkspaceGuard）；
 *  - 环境变量只注入 policy.envAllowlist 中的键，其余全部丢弃；
 *  - 超时时间不能超过策略上限（前台）或后台任务上限；
 *  - 输出按字节截断，避免撑爆上下文。
 *
 * 后台执行（runInBackground）：
 *  - 仍然完整经过 Dispatcher 的策略/审批/审计链路，本工具不得自行放行；
 *  - 工具返回 `ok=true` 只表示任务已被接受，真正的退出码通过后台通知回传；
 *  - 执行由 BackgroundTaskService 调度，本工具只注入"怎么跑"的执行体，
 *    因此 Rust Executor / Node 兜底 / OS 沙箱的隔离语义保持不变。
 *
 * 再次强调：允许执行某个程序 ≠ 安全沙箱。构建/测试脚本仍可能执行任意代码，
 * 企业环境应只在隔离机器上使用 EXECUTE 权限。
 */
import { z } from 'zod';
import type {
  BackgroundCommandResult,
  BackgroundTaskService,
  JsonValue,
  ToolContext,
  ToolDefinition,
  ToolOutcome,
} from '@forgex/shared';
import { formatMs, ForgeError } from '@forgex/shared';
import { CommandGuard } from '@forgex/security';
import { errorToOutcome, toolError, toolOk } from '../tool-result.js';
import { runProcess, type ProcessResult, type ProcessSpec } from '../execution/process-runner.js';
import { resolveExecutorBinary, runViaExecutor } from '../execution/executor-client.js';
import { toWorkspaceRelative } from '../coding/fs-utils.js';

/** 两种执行器的统一结果形态 */
interface CommandResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

export interface RunCommandToolOptions {
  /** Mandatory isolated execution path used whenever the effective mode is yolo. */
  executeIsolated?: (spec: ProcessSpec, signal?: AbortSignal) => Promise<ProcessResult>;
  /**
   * 仅供 ForgeX 自身的确定性质量门禁使用：yolo 模式下也走 Rust/Node 执行器，不套 OS 沙箱。
   *
   * 为什么需要：门禁运行的是项目 package.json 里的 test/typecheck/build 脚本，
   * 不是模型生成的一次性命令。严格沙箱会拒绝回环网络、WMI/CIM 查询和临时目录写入，
   * 使 `pnpm test` 这类脚本必然失败（详见 docs/SECURITY.md）。
   *
   * 绝不能在面向模型的工具实例上设置：那会把 YOLO 模式的隔离保证变成可选。
   */
  allowUnisolatedExecution?: boolean;
  /** 后台任务服务；不传表示该运行时未启用后台执行，runInBackground 会被拒绝 */
  background?: BackgroundTaskService;
  /** 后台任务允许的最长运行时间（毫秒），默认 30 分钟 */
  maxBackgroundMs?: number;
}

const inputSchema = z.object({
  program: z
    .string()
    .min(1)
    .describe('可执行程序名或绝对路径，例如 git、pnpm、node；Windows 会自动解析 PATH 中的 .cmd/.bat shim；禁止传递 shell 命令字符串'),
  args: z.array(z.string()).max(256).default([]).describe('参数数组，每个参数单独一项，不做 shell 展开；禁止 node -e、python -c 等解释器内联代码及 shell 拼接。优先执行用户指定的现有测试脚本'),
  cwd: z.string().optional().describe('工作目录（相对工作区），默认当前目录'),
  timeoutMs: z
    .number()
    .int()
    .min(1000)
    .max(1_800_000)
    .optional()
    .describe('超时毫秒数；前台执行仍受策略上限（默认 60s）约束，后台执行受后台任务上限约束'),
  runInBackground: z
    .boolean()
    .default(false)
    .describe('是否转入后台执行。返回的 ok=true 只表示任务已被接受，退出码会在后台任务通知中回传；由你根据命令耗时和任务依赖关系自行决定，不要滥用'),
  daemon: z
    .boolean()
    .default(false)
    .describe('仅配合 runInBackground 使用：长期运行的服务（开发服务器、watch 任务）。不会阻塞本轮结束，需要停止时调用 background_stop'),
});

type Input = z.infer<typeof inputSchema>;

/** 一次执行的判定结果：要么是明确的失败原因，要么是执行结果 */
type CommandExecution =
  | { kind: 'error'; code: string; message: string; details?: JsonValue }
  | { kind: 'result'; executor: 'rust' | 'node' | 'os_sandbox'; result: CommandResult; streamed: boolean; fallbackReason?: string };

const DEFAULT_MAX_BACKGROUND_MS = 30 * 60_000;
const BACKGROUND_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export function createRunCommandTool(options: RunCommandToolOptions = {}): ToolDefinition<Input> {
  const guard = new CommandGuard();
  const maxBackgroundMs = Math.max(60_000, options.maxBackgroundMs ?? DEFAULT_MAX_BACKGROUND_MS);

  /**
   * 真正执行命令（前后台共用）。
   * 隔离选择顺序与历史行为完全一致：yolo → OS 沙箱；否则 Rust 执行器；最后 Node 兜底。
   */
  async function executeOnce(params: {
    program: string;
    args: readonly string[];
    cwdAbs: string;
    workspaceRoot: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    maxOutputBytes: number;
    signal: AbortSignal;
    policyMode: string;
    onOutput?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void;
  }): Promise<CommandExecution> {
    if (params.policyMode === 'yolo' && !options.allowUnisolatedExecution) {
      if (!options.executeIsolated) {
        return {
          kind: 'error',
          code: 'SANDBOX_UNAVAILABLE',
          message: 'yolo 模式要求 OS 沙箱；当前运行时没有配置隔离执行器，拒绝裸机执行命令',
        };
      }
      const isolated = await options.executeIsolated({
        program: params.program,
        args: [...params.args],
        cwd: params.cwdAbs,
        env: params.env,
        signal: params.signal,
        timeoutMs: params.timeoutMs,
        maxOutputBytes: params.maxOutputBytes,
      }, params.signal);
      return {
        kind: 'result',
        executor: 'os_sandbox',
        streamed: false,
        result: {
          code: isolated.code,
          signal: isolated.signal,
          stdout: isolated.stdout,
          stderr: isolated.stderr,
          truncated: isolated.truncated,
          timedOut: isolated.timedOut,
          aborted: isolated.aborted,
          durationMs: isolated.durationMs,
        },
      };
    }

    // 优先使用 Rust 执行器（若已部署）；否则使用 Node 兜底实现
    const rustBinary = resolveExecutorBinary(params.workspaceRoot);
    if (rustBinary) {
      try {
        const envSpec: Record<string, string> = {};
        for (const [key, value] of Object.entries(params.env)) {
          if (value !== undefined) envSpec[key] = value;
        }
        const rust = await runViaExecutor(
          rustBinary,
          {
            program: params.program,
            args: [...params.args],
            cwd: params.cwdAbs,
            env: envSpec,
            timeoutMs: params.timeoutMs,
            maxOutputBytes: params.maxOutputBytes,
          },
          params.signal,
        );
        if (rust.spawnError) {
          return {
            kind: 'error',
            code: 'TOOL_FAILED',
            message: `无法启动程序 ${params.program}: ${rust.spawnError}`,
            details: { program: params.program },
          };
        }
        return {
          kind: 'result',
          executor: 'rust',
          streamed: false,
          result: {
            code: rust.code,
            signal: null,
            stdout: rust.stdout,
            stderr: rust.stderr,
            truncated: rust.truncated,
            timedOut: rust.timedOut,
            aborted: false,
            durationMs: rust.durationMs,
          },
        };
      } catch (err) {
        // 取消/超时不能降级重试：命令可能已经产生副作用
        if (err instanceof ForgeError && (err.code === 'ABORTED' || err.code === 'TOOL_TIMEOUT')) {
          return { kind: 'error', code: err.code, message: err.message };
        }
        const fallbackReason = err instanceof Error ? err.message : String(err);
        return nodeExecution(params, fallbackReason);
      }
    }

    return nodeExecution(params);
  }

  async function nodeExecution(
    params: {
      program: string;
      args: readonly string[];
      cwdAbs: string;
      env: NodeJS.ProcessEnv;
      timeoutMs: number;
      maxOutputBytes: number;
      signal: AbortSignal;
      onOutput?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void;
    },
    fallbackReason?: string,
  ): Promise<CommandExecution> {
    const nodeResult = await runProcess({
      program: params.program,
      args: [...params.args],
      cwd: params.cwdAbs,
      env: params.env,
      signal: params.signal,
      timeoutMs: params.timeoutMs,
      maxOutputBytes: params.maxOutputBytes,
      ...(params.onOutput ? { onOutput: params.onOutput } : {}),
    });
    return {
      kind: 'result',
      executor: 'node',
      streamed: Boolean(params.onOutput),
      ...(fallbackReason ? { fallbackReason } : {}),
      result: {
        code: nodeResult.code,
        signal: nodeResult.signal,
        stdout: nodeResult.stdout,
        stderr: nodeResult.stderr,
        truncated: nodeResult.truncated,
        timedOut: nodeResult.timedOut,
        aborted: nodeResult.aborted,
        durationMs: nodeResult.durationMs,
      },
    };
  }

  return {
    name: 'run_command',
    description:
      '在授权工作区内执行一个外部程序（只接受 program + args 数组，不接受 shell 命令字符串）。' +
      '适用于构建、测试、git 等操作。执行前可能需要人工审批；被策略拒绝时会返回明确原因。' +
      '长时间运行的构建/测试/安装命令可设置 runInBackground=true 转入后台，本轮不会被阻塞，' +
      '退出码与输出通过后台任务通知回传（用 background_output / background_wait 查看）。' +
      'YOLO 模式要求可用的 OS 沙箱，否则拒绝执行；其他模式不提供 OS 沙箱隔离。',
    parameters: inputSchema as unknown as ToolDefinition<Input>['parameters'],
    riskLevel: 'execute',
    // 本地命令：Dispatcher 用这里的事实跑 CommandGuard（程序黑名单/结构校验）
    commandPolicy: 'local',
    getCommandFacts(input: Input) {
      return {
        program: input.program,
        args: input.args,
        ...(typeof input.cwd === 'string' ? { cwd: input.cwd } : {}),
      };
    },
    timeoutMs: 300_000,
    maxOutputBytes: 160 * 1024,
    tags: ['execution', 'execute'],
    getResourceAccess: () => [{ resource: '*', mode: 'exclusive' }],
    async execute(input: Input, ctx: ToolContext): Promise<ToolOutcome<JsonValue>> {
      try {
        // 纵深防御：即使被直接调用，结构校验也必须通过
        const structural = guard.validateStructure({
          program: input.program,
          args: input.args,
          ...(input.cwd ? { cwd: input.cwd } : {}),
        });
        if (structural && structural.decision === 'deny') {
          return toolError('COMMAND_BLOCKED', structural.reason, { details: { rule: structural.rule } });
        }

        const cwdAbs = await ctx.workspace.resolve(input.cwd ?? '.', 'read', ctx.cwd);
        const env = pickEnv(ctx.policy.envAllowlist);
        const relCwd = toWorkspaceRelative(ctx.workspaceRoot, cwdAbs);

        if (input.runInBackground) {
          return await startBackground(input, ctx, { cwdAbs, relCwd, env });
        }

        const timeoutMs = Math.min(input.timeoutMs ?? ctx.policy.commandTimeoutMs, ctx.policy.commandTimeoutMs);
        const execution = await executeOnce({
          program: input.program,
          args: input.args,
          cwdAbs,
          workspaceRoot: ctx.workspaceRoot,
          env,
          timeoutMs,
          maxOutputBytes: 128 * 1024,
          signal: ctx.signal,
          policyMode: ctx.policy.mode,
        });
        if (execution.kind === 'error') {
          return toolError(execution.code, execution.message, execution.details ? { details: execution.details } : {});
        }

        const { result, executor, fallbackReason } = execution;
        if (result.aborted) {
          return toolError('ABORTED', '命令已被取消', {
            details: { program: input.program, stdout: result.stdout, stderr: result.stderr },
          });
        }
        if (result.timedOut) {
          return toolError('TOOL_TIMEOUT', `命令执行超过 ${timeoutMs}ms，已终止进程树`, {
            retryable: true,
            details: {
              program: input.program,
              timeoutMs,
              stdout: result.stdout,
              stderr: result.stderr,
            },
          });
        }

        const lineCount = result.stdout.split(/\r?\n/).filter((line) => line.length > 0).length;
        const exit = result.code === null ? `signal ${result.signal ?? 'unknown'}` : `退出码 ${result.code}`;
        return toolOk(
          `${input.program} ${exit}，用时 ${formatMs(result.durationMs)}，stdout ${lineCount} 行` +
            (result.truncated ? '（输出已截断）' : ''),
          {
            program: input.program,
            args: input.args,
            cwd: relCwd,
            executor,
            ...(fallbackReason ? { executorFallback: fallbackReason } : {}),
            exitCode: result.code,
            signal: result.signal,
            durationMs: result.durationMs,
            stdout: result.stdout,
            stderr: result.stderr,
          },
          result.truncated,
        );
      } catch (err) {
        return errorToOutcome(err);
      }
    },
  };

  /** 转入后台：只负责发起与返回，执行、日志与通知由 BackgroundTaskService 接管 */
  async function startBackground(
    input: Input,
    ctx: ToolContext,
    prepared: { cwdAbs: string; relCwd: string; env: NodeJS.ProcessEnv },
  ): Promise<ToolOutcome<JsonValue>> {
    const service = options.background;
    if (!service) {
      return toolError('BACKGROUND_UNAVAILABLE', '当前运行时未启用后台任务，请改为前台执行或缩小命令范围');
    }
    const timeoutMs = Math.min(input.timeoutMs ?? maxBackgroundMs, maxBackgroundMs);
    const task = await service.startCommand({
      sessionId: ctx.sessionId,
      toolName: 'run_command',
      program: input.program,
      args: input.args,
      cwd: prepared.relCwd,
      blocking: !input.daemon,
      timeoutMs,
      maxOutputBytes: BACKGROUND_MAX_OUTPUT_BYTES,
      run: async (signal, onOutput): Promise<BackgroundCommandResult> => {
        const execution = await executeOnce({
          program: input.program,
          args: input.args,
          cwdAbs: prepared.cwdAbs,
          workspaceRoot: ctx.workspaceRoot,
          env: prepared.env,
          timeoutMs,
          maxOutputBytes: BACKGROUND_MAX_OUTPUT_BYTES,
          signal,
          policyMode: ctx.policy.mode,
          onOutput,
        });
        if (execution.kind === 'error') {
          // 交给管理器归类为 failed；具体错误码保留在消息里便于核对
          throw new Error(`${execution.code}: ${execution.message}`);
        }
        const { result, streamed } = execution;
        return {
          code: result.code,
          signal: result.signal,
          stdout: result.stdout,
          stderr: result.stderr,
          truncated: result.truncated,
          timedOut: result.timedOut,
          aborted: result.aborted,
          durationMs: result.durationMs,
          streamed,
        };
      },
    });

    const mode = task.blocking ? '不阻塞本轮的其他工具调用' : '作为守护进程长期运行';
    return {
      ok: true,
      summary: `已转入后台执行：${input.program}（任务 ${task.id}），${mode}；退出码将通过后台任务通知回传`,
      data: {
        taskId: task.id,
        status: task.status,
        blocking: task.blocking,
        program: input.program,
        args: input.args,
        cwd: prepared.relCwd,
        timeoutMs,
      },
      backgroundTaskId: task.id,
    };
  }
}

/** 只保留白名单环境变量；Windows 下键名大小写不敏感 */
function pickEnv(allowlist: readonly string[]): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const wanted = new Set(allowlist.map((key) => (process.platform === 'win32' ? key.toLowerCase() : key)));
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const normalized = process.platform === 'win32' ? key.toLowerCase() : key;
    if (wanted.has(normalized)) out[key] = value;
  }
  return out;
}
