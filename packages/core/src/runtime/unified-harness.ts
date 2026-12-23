/**
 * Unified Agent Harness —— 统一任务控制层（P2：Chat 与 Run 能力割裂）。
 *
 * 背景：`run` 命令拥有完整闭环（计划 → 步骤执行与验收 → 质量门禁 → 可选修复
 * 重跑 → 恢复），而 `chat` 只是裸 Agent Loop。本模块把这段闭环抽象成**与入口
 * 无关**、**依赖注入**的编排层：chat / run 将来都能注入各自的协作者接入，
 * 而不必互相复制编排代码。
 *
 * 设计原则：
 *  1. 纯编排：不 import 任何 CLI / core / model 的具体实现，便于单测注入桩；
 *  2. 渐进启用：普通对话完全不经过这里，只有显式任务目标才进入闭环；
 *  3. 阶段可观测：每个阶段 emit 事件，TUI / 纯文本 / 日志各自渲染；
 *  4. 修复安全：门禁失败能否修复由注入的 assessRepair 决定（默认不允许），
 *     且修复最多一次、门禁最多重跑一次；
 *  5. 可恢复：快照（plan / execution / gate）+ resume 跳过已完成阶段。
 *
 * 注意：本模块只定义"控制流"。模型调用、工具执行、门禁脚本、持久化都由
 * HarnessDeps 注入，调用方（CLI、桌面端或 SDK 宿主）负责装配真实依赖。
 */

/** 控制层阶段（含终态） */
export type HarnessPhase =
  | 'idle'
  | 'planning'
  | 'awaiting_approval'
  | 'executing'
  | 'gate'
  | 'repair'
  | 'rerun_gate'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'unverified'
  | 'aborted';

export type HarnessStatus = 'completed' | 'failed' | 'blocked' | 'unverified' | 'aborted';

export interface HarnessEvent {
  phase: HarnessPhase;
  kind: 'start' | 'success' | 'skip' | 'info' | 'warn' | 'error';
  message: string;
  at: number;
  detail?: unknown;
}

/** 执行阶段的最小契约：调用方可保留额外字段（如原始 RunPlanResult） */
export interface ExecutionSummary {
  completed: number;
  failed: number;
  cancelled: number;
  total: number;
  truncated?: boolean;
  /** 计划终态，如 'completed' / 'failed' / 'cancelled' */
  status?: string;
}

/** 门禁结果的最小契约（QGResult 天然满足） */
export interface GateVerdictLike {
  verdict: 'passed' | 'failed' | 'unverified';
}

export interface RepairAssessment {
  eligible: boolean;
  reason: string;
}

export interface RepairOutcome {
  /** 修复回合是否正常结束（决定门禁是否重跑） */
  ok: boolean;
  reason?: string;
}

export interface HarnessRepairState {
  eligible: boolean;
  attempted: boolean;
  reason: string;
  rerunVerdict?: GateVerdictLike['verdict'];
}

export interface HarnessResult<TPlan, TExecution extends ExecutionSummary, TGate extends GateVerdictLike> {
  status: HarnessStatus;
  phase: HarnessPhase;
  reason: string;
  goal: string;
  plan?: TPlan;
  execution?: TExecution;
  gate?: TGate;
  repair?: HarnessRepairState;
  events: HarnessEvent[];
}

/**
 * 控制层快照。调用方把它序列化到自己的存储（TaskRunStore / 会话文件 / 内存），
 * 恢复时原样传回 `resume()`。字段是可选的，表示哪些阶段已经完成。
 */
export interface HarnessSnapshot<TPlan, TGate extends GateVerdictLike = GateVerdictLike> {
  goal: string;
  phase: HarnessPhase;
  plan?: TPlan;
  execution?: ExecutionSummary;
  gate?: TGate;
  /** Durable attempt marker prevents a second repair after recovery. */
  repair?: HarnessRepairState;
}

export interface HarnessContext {
  readonly signal: AbortSignal;
  readonly workspace: string;
  readonly isAborted: boolean;
  emit(kind: HarnessEvent['kind'], message: string, detail?: unknown): void;
}

export interface HarnessDeps<TPlan, TExecution extends ExecutionSummary, TGate extends GateVerdictLike> {
  /** 把用户目标拆成可执行计划（不走 AgentLoop） */
  generatePlan(goal: string, ctx: HarnessContext): Promise<TPlan>;
  /** 执行计划并逐步验收 */
  executePlan(plan: TPlan, ctx: HarnessContext): Promise<TExecution>;
  /** 运行质量门禁 */
  runGate(ctx: HarnessContext): Promise<TGate>;
  /** Explicit caller evidence only. Diagnostic mode never promotes an incomplete plan. */
  incompleteGateMode?(execution:TExecution, ctx:HarnessContext): 'diagnostic' | 'repair' | undefined;
  /** 门禁失败是否允许修复；缺省一律不允许（安全默认） */
  assessRepair?(gate: TGate, ctx: HarnessContext): RepairAssessment;
  /** 执行一次修复回合；缺省则跳过修复 */
  repair?(input: { goal: string; gate: TGate; ctx: HarnessContext }): Promise<RepairOutcome>;
  /** 阶段快照钩子（用来接持久化 / 断点续跑） */
  persistSnapshot?(snapshot: HarnessSnapshot<TPlan, TGate>): void | Promise<void>;
}

export interface HarnessRunOptions<TPlan, TGate extends GateVerdictLike = GateVerdictLike> {
  goal?: string;
  workspace?: string;
  signal?: AbortSignal;
  /** 显式 opt-in：门禁失败后可修复一次并重跑一次 */
  repairEnabled?: boolean;
  /** 计划审批钩子；不传视为自动批准 */
  approve?: (plan: TPlan, ctx: HarnessContext) => boolean | Promise<boolean>;
  emit?: (event: HarnessEvent) => void;
  resumeFrom?: HarnessSnapshot<TPlan, TGate>;
}

const TERMINAL_PHASES: ReadonlySet<HarnessPhase> = new Set<HarnessPhase>([
  'completed', 'failed', 'blocked', 'unverified', 'aborted',
]);

export function isTerminalPhase(phase: HarnessPhase): boolean {
  return TERMINAL_PHASES.has(phase);
}

export class UnifiedHarness<
  TPlan,
  TExecution extends ExecutionSummary,
  TGate extends GateVerdictLike,
> {
  constructor(private readonly deps: HarnessDeps<TPlan, TExecution, TGate>) {}

  /** 从目标开始跑完整闭环，或从快照恢复 */
  async run(options: HarnessRunOptions<TPlan, TGate> = {}): Promise<HarnessResult<TPlan, TExecution, TGate>> {
    const events: HarnessEvent[] = [];
    let phase: HarnessPhase = 'idle';
    const signal = options.signal ?? new AbortController().signal;
    const ctx: HarnessContext = {
      signal,
      workspace: options.workspace ?? process.cwd(),
      get isAborted() { return signal.aborted; },
      emit: (kind, message, detail) => {
        const event: HarnessEvent = {
          phase, kind, message, at: Date.now(),
          ...(detail !== undefined ? { detail } : {}),
        };
        events.push(event);
        options.emit?.(event);
      },
    };

    const snapshot = options.resumeFrom;
    const goal = options.goal ?? snapshot?.goal ?? '';
    const result = (
      status: HarnessStatus,
      reason: string,
      extra: Partial<HarnessResult<TPlan, TExecution, TGate>> = {},
    ): HarnessResult<TPlan, TExecution, TGate> => ({
      status, phase, reason, goal, events, ...extra,
    });

    const snapshotNow = (): HarnessSnapshot<TPlan, TGate> => ({
      goal,
      phase,
      ...(plan !== undefined ? { plan } : {}),
      ...(execution !== undefined ? { execution } : {}),
      ...(gate !== undefined ? { gate } : {}),
      ...(repair !== undefined ? { repair: { ...repair } } : {}),
    });
    const save = async (): Promise<void> => {
      if (this.deps.persistSnapshot) await this.deps.persistSnapshot(snapshotNow());
    };

    let plan: TPlan | undefined = snapshot?.plan;
    let execution: TExecution | undefined = snapshot?.execution as TExecution | undefined;
    let gate: TGate | undefined = snapshot?.gate;
    let repair: HarnessRepairState | undefined = snapshot?.repair ? { ...snapshot.repair } : undefined;

    // 快照停在门禁之后 → 计划与执行已完成，恢复时跳过
    const resumePhase = snapshot?.phase;
    const skipExecution = execution !== undefined
      && resumePhase !== 'executing'
      && resumePhase !== 'planning'
      && resumePhase !== 'awaiting_approval'
      && resumePhase !== 'idle';

    try {
      if (ctx.isAborted) return result('aborted', '任务已取消', { plan, execution, gate, repair });
      // An in-flight side effect must be reconciled before any collaborator runs.
      if (resumePhase === 'repair') {
        phase = 'repair';
        return result('blocked', '恢复时发现修复阶段中断，需先核对修复副作用再继续', { plan, execution, gate, repair });
      }
      if ((resumePhase === 'gate' || resumePhase === 'rerun_gate') && gate === undefined) {
        phase = resumePhase;
        return result('blocked', '恢复时发现质量门禁执行结果未知，需先人工核对，禁止自动重跑', { plan, execution, repair });
      }
      // --------------------------------------------------------------
      // [1] 计划
      // --------------------------------------------------------------
      phase = 'planning';
      if (plan === undefined) {
        ctx.emit('start', '正在生成任务计划');
        plan = await this.deps.generatePlan(goal, ctx);
        ctx.emit('success', `计划已生成`);
        await save();
      } else {
        ctx.emit('skip', '沿用快照中的计划', { steps: (plan as { steps?: unknown[] }).steps?.length });
      }
      if (ctx.isAborted) return result('aborted', '任务在计划阶段被取消', { plan });

      // --------------------------------------------------------------
      // [2] 审批（可选钩子，默认自动批准）
      // --------------------------------------------------------------
      phase = 'awaiting_approval';
      if (options.approve && (snapshot === undefined || snapshot.phase === 'idle' || snapshot.phase === 'planning' || snapshot.phase === 'awaiting_approval')) {
        const approved = await options.approve(plan, ctx);
        if (!approved) return result('aborted', '用户未批准计划', { plan });
      } else {
        ctx.emit('skip', '计划已获批准或无需审批');
      }
      if (ctx.isAborted) return result('aborted', '任务在审批阶段被取消', { plan });

      // --------------------------------------------------------------
      // [3] 步骤执行与逐步验收
      // --------------------------------------------------------------
      phase = 'executing';
      if (execution === undefined || !skipExecution) {
        gate = undefined; // A new execution invalidates an older gate verdict.
        ctx.emit('start', '开始执行计划');
        execution = await this.deps.executePlan(plan, ctx);
        ctx.emit('success', `执行完成：${execution.completed}/${execution.total} 步成功`, {
          completed: execution.completed, total: execution.total,
          failed: execution.failed, cancelled: execution.cancelled,
        });
        await save();
      } else {
        ctx.emit('skip', '沿用快照中的执行结果', { completed: execution.completed, total: execution.total });
      }
      if (ctx.isAborted) return result('aborted', '任务在执行阶段被取消', { plan, execution });

      const execDone = execution.completed === execution.total
        && execution.failed === 0
        && execution.cancelled === 0
        && execution.truncated !== true
        && (execution.status === undefined || execution.status === 'completed');
      const incompleteMode = !execDone && !snapshot && !ctx.isAborted && execution.cancelled===0 ? this.deps.incompleteGateMode?.(execution,ctx) : undefined;
      if (!execDone && !incompleteMode) {
        const status: HarnessStatus =
          execution.cancelled > 0 || execution.status === 'cancelled' ? 'aborted'
          : execution.failed > 0 || execution.status === 'failed' ? 'failed'
          : 'blocked';
        const reason = status === 'aborted' ? '计划执行被取消'
          : status === 'failed' ? '存在失败步骤，跳过质量门禁'
          : execution.truncated ? '预算耗尽，计划未完整执行'
          : `计划状态为 ${execution.status ?? '未完成'}，跳过质量门禁`;
        ctx.emit('error', reason);
        return result(status, reason, { plan, execution });
      }

      // --------------------------------------------------------------
      // [4] 质量门禁
      // --------------------------------------------------------------
      phase = 'gate';
      if(incompleteMode)ctx.emit('warn','安全停止后运行配置验收；原步骤失败记录保持不变');
      if (gate === undefined) {
        ctx.emit('start', '运行质量门禁');
        await save(); // Record the in-flight phase before invoking external scripts.
        gate = await this.deps.runGate(ctx);
        ctx.emit(gate.verdict === 'passed' ? 'success' : 'warn', `门禁结果：${gate.verdict}`);
        await save();
      } else {
        ctx.emit('skip', `沿用快照中的门禁结果：${gate.verdict}`);
      }
      if (ctx.isAborted) return result('aborted', '任务在门禁阶段被取消', { plan, execution, gate });

      if (incompleteMode==='diagnostic') {
        phase='failed';
        await save();
        return result('failed','未完成计划，仅记录安全停止后的门禁结果',{plan,execution,gate});
      }

      // --------------------------------------------------------------
      // [5] 可选修复闭环（一次修复 + 一次门禁重跑）
      // --------------------------------------------------------------
      if (gate.verdict === 'failed' && options.repairEnabled && this.deps.repair
        && !repair?.attempted && resumePhase !== 'rerun_gate'
        && !(resumePhase && isTerminalPhase(resumePhase))) {
        const assessment = this.deps.assessRepair?.(gate, ctx) ?? {
          eligible: false, reason: '未提供修复资格判定，默认不修复',
        };
        repair = { eligible: assessment.eligible, attempted: false, reason: assessment.reason };
        if (assessment.eligible) {
          phase = 'repair';
          ctx.emit('warn', `准备修复：${assessment.reason}`);
          repair.attempted = true;
          await save();
          const outcome = await this.deps.repair({ goal, gate, ctx });
          repair.reason = outcome.reason ?? (outcome.ok ? '修复回合完成' : '修复未正常完成');
          if (ctx.isAborted) {
            repair.reason = '修复过程中任务被取消';
          } else if (outcome.ok) {
            phase = 'rerun_gate';
            ctx.emit('start', '修复完成，重跑质量门禁（仅一次）');
            gate = undefined;
            await save();
            gate = await this.deps.runGate(ctx);
            repair.rerunVerdict = gate.verdict;
            ctx.emit('info', `门禁重跑结果：${gate.verdict}`);
            await save();
          }
        } else {
          ctx.emit('skip', `跳过自动修复：${assessment.reason}`);
        }
      }
      if (ctx.isAborted) return result('aborted', '任务在修复阶段被取消', { plan, execution, gate, repair });

      // --------------------------------------------------------------
      // [6] 终态
      // --------------------------------------------------------------
      if (!gate) return result('blocked', '缺少质量门禁结果，拒绝标记完成', { plan, execution, repair });
      const status: HarnessStatus = gate.verdict === 'passed' ? 'completed'
        : gate.verdict === 'unverified' ? 'unverified'
        : 'failed';
      phase = status;
      const reason = status === 'completed'
        ? (incompleteMode==='repair' ? '局部修复安全停止后，配置门禁通过（初始步骤失败记录保留）' : repair?.attempted ? '任务完成：修复后门禁通过' : '任务完成，质量门禁通过')
        : status === 'unverified' ? '无可用测试脚本，结果未验证'
        : repair?.attempted ? `门禁失败（已修复一次，重跑结果 ${gate.verdict}）`
        : '质量门禁失败';
      await save();
      return result(status, reason, { plan, execution, gate, repair });
    } catch (err) {
      if (ctx.isAborted) return result('aborted', '任务被取消', { plan, execution, gate, repair });
      const message = err instanceof Error ? err.message : String(err);
      ctx.emit('error', message);
      return result('failed', message, { plan, execution, gate, repair });
    }
  }

  /** 从快照恢复：只重跑未完成的阶段 */
  async resume(
    snapshot: HarnessSnapshot<TPlan, TGate>,
    options: Omit<HarnessRunOptions<TPlan, TGate>, 'resumeFrom'> = {},
  ): Promise<HarnessResult<TPlan, TExecution, TGate>> {
    return this.run({ ...options, resumeFrom: snapshot });
  }

  /** 把结果转成可持久化的快照（供下一次 resume） */
  static toSnapshot<TPlan, TExecution extends ExecutionSummary, TGate extends GateVerdictLike>(
    result: HarnessResult<TPlan, TExecution, TGate>,
  ): HarnessSnapshot<TPlan, TGate> {
    return {
      goal: result.goal,
      phase: result.phase,
      ...(result.plan !== undefined ? { plan: result.plan } : {}),
      ...(result.execution !== undefined ? { execution: result.execution } : {}),
      ...(result.gate !== undefined ? { gate: result.gate } : {}),
      ...(result.repair !== undefined ? { repair: { ...result.repair } } : {}),
    };
  }
}
