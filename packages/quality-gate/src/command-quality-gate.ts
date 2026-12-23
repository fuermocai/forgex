/**
 * CommandQualityGate：与宿主无关的确定性质量门禁（v0.5.0 加固）。
 *
 * 关键修复（v0.5.0 → v0.5.1 对照 run-command.ts 的真实 Zod schema）：
 *   ✅ [P2 参数修复] 传入 { program, args, cwd, timeoutMs }，不再传 shell 命令字符串 { command, timeout }
 *      - 旧代码：{ command: "pnpm.cmd run test", timeout: 300_000 } → Zod schema 校验会失败
 *      - 新代码：{ program: "pnpm.cmd", args: ["run", "test"], cwd, timeoutMs: 60_000 } → 正确
 *   ✅ [P2 cwd 不强制覆盖] 构造器不再悄悄固定 cwd；run({ cwd }) 使用传入的 cwd
 *   ✅ [P2 强制 pnpm.cmd / npm.cmd] Windows 平台必须用 .cmd 后缀（PowerShell 执行策略）
 *   ✅ [P2 全链路 ToolDispatcher] 不独立 child_process；所有执行走 dispatcher.execute() → approval/audit/policy
 *
 * 其他设计：
 *   - 通过 VerificationProvider 探测 package.json / pytest / cargo / go / maven / gradle / docker / k8s，
 *     也可由配置的自定义命令覆盖（见 config/verification.ts）；
 *   - 找不到可运行的测试命令 → unverified（构建/类型检查不能替代测试）；
 *   - 找到的检查命令全部通过且包含测试 → passed；任一已发现命令失败 → failed；
 *   - 记录：实际 program+args、退出码、截断、失败摘要。
 *   - 输出结构 QGResult / QGStageResult（含 note / executionState / errorCode）保持不变，
 *     gate-repair.ts 与 run.ts 的调用契约不受影响。
 */
import { redactText, type ToolCall, type ToolResult } from '@forgex/shared';
import { resolveVerificationStages, type VerificationStage, type VerificationDiscoveryConfig } from './verification-provider.js';

/** The host supplies its authorized dispatcher; this package never spawns commands directly. */
export interface QualityGateDispatcher {
  execute(call: ToolCall, options: { sessionId: string; signal: AbortSignal }): Promise<ToolResult>;
}

export interface QGStageResult {
  name: string;
  /** program + args 人类可读形式 */
  command: string;
  passed: boolean;
  exit_code: number | null;
  duration_ms: number;
  truncated: boolean;
  failure_summary?: string;
  /** 脚本不存在或无 package.json 等跳过原因 */
  note?: string;
  /** 调度器给出的最终执行状态：超时/取消/结果未知都不能当作可安全重跑的测试失败 */
  executionState?: 'completed' | 'cancelled' | 'timed_out' | 'outcome_unknown';
  /** 调度器错误码，例如 POLICY_DENIED / APPROVAL_DENIED */
  errorCode?: string;
}

export interface QGResult {
  verdict: 'passed' | 'failed' | 'unverified';
  stages: QGStageResult[];
  run_count: number;
  total_count: number;
}

export interface RunOptions {
  cwd: string;
  sessionId: string;
  signal: AbortSignal;
  skip?: ReadonlySet<string>;
}

export class CommandQualityGate {
  constructor(
    private readonly dispatcher: QualityGateDispatcher,
    private readonly config?: VerificationDiscoveryConfig,
  ) {}

  async run(options: RunOptions): Promise<QGResult> {
    const stages: QGStageResult[] = [];
    let runCount = 0;
    let hasTestScript = false;

    for (const def of resolveVerificationStages(options.cwd, this.config)) {
      if (options.signal.aborted) break;
      if (options.skip?.has(def.name)) continue;
      const r: QGStageResult = def.program
        ? await this.executeStage(def, options)
        : {
            name: def.name,
            command: '',
            passed: false,
            exit_code: null,
            duration_ms: 0,
            truncated: false,
            note: def.note ?? '未找到可执行的验收命令',
          };
      stages.push(r);
      if (r.note === undefined) {
        runCount++;
        if (def.name === 'tests') hasTestScript = true;
      }
      if (r.executionState === 'outcome_unknown' || r.executionState === 'timed_out' || r.executionState === 'cancelled') break;
    }

    const anyFailed = stages.some((s) => s.note === undefined && !s.passed);
    const allPassed = runCount > 0 && stages.filter((s) => s.note === undefined).every((s) => s.passed);
    // 构建或类型检查通过不能替代测试：没有可运行的测试命令时，禁止把任务标记为 completed。
    const verdict: QGResult['verdict'] = options.signal.aborted || anyFailed ? 'failed' : !hasTestScript ? 'unverified' : allPassed ? 'passed' : 'failed';

    return { verdict, stages, run_count: runCount, total_count: stages.length };
  }

  private async executeStage(def: VerificationStage, options: RunOptions): Promise<QGStageResult> {
    // resolveVerificationStages 保证有 program 的命令一定带 command/args
    const program = def.program as string;
    const args = def.args ?? [];
    const command = def.command || [program, ...args].join(' ');

    const started = Date.now();
    const call = {
      id: `tool_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      type: 'function' as const,
      function: {
        name: 'run_command',
        // 正确 Zod schema：program + args[] + cwd + timeoutMs
        arguments: JSON.stringify({
          program,
          args,
          cwd: options.cwd,
          timeoutMs: 60_000, // 单阶段 60s 上限（ToolDispatcher 策略上限通常 300s）
        }),
      },
    };
    const result = await this.dispatcher.execute(call, { sessionId: options.sessionId, signal: options.signal });
    const durationMs = Date.now() - started;

    let exitCode: number | null = null;
    let failureSummary: string | undefined;
    let truncated = Boolean(result.truncated);
    const executionState = result.error?.outcomeUnknown || result.backgroundTaskId
      ? 'outcome_unknown' as const : result.executionState;

    if (result.ok && result.data && typeof result.data === 'object' && !Array.isArray(result.data)) {
      const d = result.data as Record<string, unknown>;
      exitCode = typeof d.code === 'number' ? d.code : typeof d.exitCode === 'number' ? d.exitCode : null;
      truncated = Boolean(result.truncated) || d.truncated === true;
      if (exitCode !== 0) {
        failureSummary = pickFailureSummary(d);
      }
    } else if (!result.ok) {
      failureSummary = result.error?.message ?? '工具调用被拒绝或失败';
    }

    const passed = exitCode === 0 && result.ok && !result.error && !options.signal.aborted
      && (executionState === undefined || executionState === 'completed');
    if (!passed && !failureSummary) failureSummary = '未获得可确认的完整执行结果';
    return {
      name: def.name,
      command,
      passed,
      exit_code: exitCode,
      duration_ms: durationMs,
      truncated,
      ...(failureSummary ? { failure_summary: redactText(failureSummary).slice(0, 2400) } : {}),
      ...(executionState ? { executionState } : {}),
      ...(result.error?.code ? { errorCode: result.error.code } : {}),
    };
  }
}

/**
 * 提取失败摘要。
 *
 * 必须回退到 stderr：旧实现只在 stdout 不是字符串时才看 stderr，而 stdout 为空
 * 字符串时仍然“是字符串”，于是 pnpm/沙箱在启动阶段崩溃（错误只写 stderr）时，
 * 门禁只能显示“退出码 1、失败摘要: 无”，无法定位问题。
 *
 * 取行策略：stdout 通常是构建/测试自身的输出，结论在尾部；stderr 多为启动
 * 阶段的崩溃栈，关键错误在头部。PowerShell 会把子进程错误序列化成 CLIXML，
 * 这里丢弃 XML 行，避免摘要被序列化噪音占满。
 */
export function pickFailureSummary(data: Record<string, unknown>): string | undefined {
  const text = (value: unknown): string => (typeof value === 'string' ? value : '');
  const stdout = text(data.stdout);
  const stderr = text(data.stderr);
  const clean=(source:string)=>source.split(/\r?\n/).map(line=>line.trimEnd())
    .filter(line=>line.trim()&&!line.startsWith('<')&&!line.startsWith('#< CLIXML'));
  const err=clean(stderr), out=clean(stdout);
  const parts:string[]=[];
  // Assertion values and exception type are often on stderr even when stdout
  // contains test progress. Keep both channels, with a bounded redacted summary.
  if(err.length)parts.push('stderr:\n'+err.slice(0,12).join('\n').slice(0,1200));
  if(out.length)parts.push('stdout:\n'+out.slice(-10).join('\n').slice(-1000));
  if(!parts.length){const fallback=clean(text(data.output));if(fallback.length)parts.push(fallback.slice(-10).join('\n').slice(-1000));}
  return parts.length ? redactText(parts.join('\n')).slice(0,2400) : undefined;
}
