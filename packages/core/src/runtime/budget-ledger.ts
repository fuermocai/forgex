import { monotonicNow, type BudgetTokenReservation, type TaskBudgetController, type TaskBudgetLimits } from '@forgex/shared';

export interface BudgetLimits extends TaskBudgetLimits {}

export interface TaskBudgetSnapshot {
  tokensUsed: number;
  toolCallsUsed: number;
  iterationsUsed: number;
  elapsedMs: number;
  workersStarted: number;
}

interface WorkerWaiter {
  run: () => void;
  /** 取消后留墓碑，release 时跳过，避免僵尸 waiter 抢名额（16·G3） */
  cancelled: boolean;
}

interface SharedState {
  readonly limits: BudgetLimits;
  readonly startTime: number;
  readonly restoredElapsedMs: number;
  readonly usage: TaskBudgetSnapshot;
  activeWorkers: number;
  readonly onChange?: (snapshot: TaskBudgetSnapshot) => void;
  readonly workerWaiters: WorkerWaiter[];
  exceededReason?: string;
  /** 在途预留额度（16·G4）：准入视图必须扣掉它，否则并发请求会同时通过 */
  reservedTokens: number;
  reservationSeq: number;
  readonly heldReservations: Map<string, number>;
}

const EMPTY_USAGE = (): TaskBudgetSnapshot => ({
  tokensUsed: 0,
  toolCallsUsed: 0,
  iterationsUsed: 0,
  elapsedMs: 0,
  workersStarted: 0,
});

/** A hierarchical, synchronous budget ledger shared by a task and its workers. */
export class BudgetLedger implements TaskBudgetController {
  private readonly shared: SharedState;
  private readonly limits: BudgetLimits;
  private readonly localStartTime = monotonicNow();
  private localRestoredElapsedMs = 0;
  private readonly localUsage = EMPTY_USAGE();
  private localExceededReason?: string;

  constructor(limits: BudgetLimits, shared?: SharedState, onChange?: (snapshot: TaskBudgetSnapshot) => void) {
    this.shared = shared ?? {
      limits,
      startTime: monotonicNow(),
      restoredElapsedMs: 0,
      usage: EMPTY_USAGE(),
      activeWorkers: 0,
      workerWaiters: [],
      reservedTokens: 0,
      reservationSeq: 0,
      heldReservations: new Map<string, number>(),
      ...(onChange ? { onChange } : {}),
    };
    this.limits = limits;
  }

  static restore(limits: BudgetLimits, usage: TaskBudgetSnapshot, onChange?: (snapshot: TaskBudgetSnapshot) => void): BudgetLedger {
    if (!usage || Object.values(usage).some((value) => !Number.isFinite(value) || value < 0)) {
      throw new Error('invalid task budget snapshot; refusing to resume with untrusted usage');
    }
    // 恢复时直接构造带已用量的共享状态，不再用 defineProperty 事后改写只读字段（16·G2）
    const shared: SharedState = {
      limits,
      startTime: monotonicNow(),
      restoredElapsedMs: usage.elapsedMs,
      usage: { ...usage },
      activeWorkers: 0,
      workerWaiters: [],
      reservedTokens: 0,
      reservationSeq: 0,
      heldReservations: new Map<string, number>(),
      ...(onChange ? { onChange } : {}),
    };
    const ledger = new BudgetLedger(limits, shared, onChange);
    Object.assign(ledger.localUsage, usage);
    ledger.localRestoredElapsedMs = usage.elapsedMs;
    return ledger;
  }

  /**
   * 派生子账本。
   *
   * 子账本的**局部上限**取 `min(父账本当前剩余, 子声明)`，而不是父账本的原始上限：
   * 后者会让一个子 Worker 单独吃掉整个任务预算，"局部上限"形同不存在（16·G1）。
   * 剩余为 0 时子账本上限为 0，第一次记账即失败——宁可拒启动，也不要事后超支。
   * 并发/累计 Worker 名额是任务级全局量，仍然按父账本的上限收口。
   */
  createChild(limits: Partial<BudgetLimits> = {}): BudgetLedger {
    return new BudgetLedger({
      maxDurationMs: Math.min(this.headroomDurationMs(), limits.maxDurationMs ?? this.limits.maxDurationMs),
      maxTokens: Math.min(this.headroomTokens(), limits.maxTokens ?? this.limits.maxTokens),
      maxToolCalls: Math.min(this.headroomToolCalls(), limits.maxToolCalls ?? this.limits.maxToolCalls),
      maxIterations: Math.min(this.headroomIterations(), limits.maxIterations ?? this.limits.maxIterations),
      maxConcurrentWorkers: Math.min(this.limits.maxConcurrentWorkers, limits.maxConcurrentWorkers ?? this.limits.maxConcurrentWorkers),
      maxTotalWorkers: Math.min(this.limits.maxTotalWorkers, limits.maxTotalWorkers ?? this.limits.maxTotalWorkers),
    }, this.shared);
  }

  /** 时长预算的剩余：本地与全局两层取小 */
  private headroomDurationMs(): number {
    this.checkDuration();
    if (this.localExceededReason || this.shared.exceededReason) return 0;
    const now = monotonicNow();
    const sharedElapsed = this.shared.restoredElapsedMs + now - this.shared.startTime;
    const localElapsed = this.localRestoredElapsedMs + now - this.localStartTime;
    return Math.max(0, Math.min(
      this.limits.maxDurationMs - localElapsed,
      this.shared.limits.maxDurationMs - sharedElapsed,
    ));
  }

  private headroomTokens(): number {
    return this.remainingTokens();
  }

  private headroomToolCalls(): number {
    if (this.exceededReason) return 0;
    return Math.max(0, Math.min(
      this.limits.maxToolCalls - this.localUsage.toolCallsUsed,
      this.shared.limits.maxToolCalls - this.shared.usage.toolCallsUsed,
    ));
  }

  private headroomIterations(): number {
    if (this.exceededReason) return 0;
    return Math.max(0, Math.min(
      this.limits.maxIterations - this.localUsage.iterationsUsed,
      this.shared.limits.maxIterations - this.shared.usage.iterationsUsed,
    ));
  }

  /** Soft admission reserve for a later phase; actual usage is always charged to this ledger. */
  reserveAdmissionTokens(tokens:number): TaskBudgetController {
    return admissionView(this,Math.max(0,Math.floor(tokens)));
  }

  get exceededReason(): string | undefined {
    this.checkDuration();
    return this.localExceededReason ?? this.shared.exceededReason;
  }

  remainingTokens(): number {
    if (this.exceededReason) return 0;
    const localLeft = this.limits.maxTokens - this.localUsage.tokensUsed;
    const sharedLeft = this.shared.limits.maxTokens - this.shared.usage.tokensUsed - this.shared.reservedTokens;
    return Math.max(0, Math.min(localLeft, sharedLeft));
  }

  /**
   * 两阶段准入（16·G4）：先把额度从"可用"挪到"在途预留"，请求结束再结算或释放。
   * 只做视图扣减时，两个并发请求会读到同一份剩余额度并同时通过，事后一起超支。
   * 这里是同步原子操作：额度不足返回 null，从不返回部分预留。
   */
  reserveTokens(tokens: number): BudgetTokenReservation | null {
    const amount = Math.max(0, Math.floor(tokens));
    if (!Number.isFinite(amount)) return null;
    if (this.exceededReason) return null;
    if (amount > this.remainingTokens()) return null;
    this.shared.reservedTokens += amount;
    const reservation: BudgetTokenReservation = Object.freeze({ id: `tok-${++this.shared.reservationSeq}`, tokens: amount });
    this.shared.heldReservations.set(reservation.id, amount);
    return reservation;
  }

  /** 结算：先释放预留，再按真实 provider 用量记账（真实用量允许超过预留）。 */
  settleTokens(reservation: BudgetTokenReservation, actualTokens: number): boolean {
    this.releaseTokens(reservation);
    return this.recordTokens(actualTokens);
  }

  /** 释放预留，幂等；未知句柄直接忽略，避免重复结算把额度算成负数。 */
  releaseTokens(reservation: BudgetTokenReservation): void {
    const held = this.shared.heldReservations.get(reservation.id);
    if (held === undefined) return;
    this.shared.heldReservations.delete(reservation.id);
    this.shared.reservedTokens = Math.max(0, this.shared.reservedTokens - held);
  }

  /**
   * 准入判断的唯一入口（16·G5）：剩余不足 min 时直接返回 false，
   * 避免上层拿到 0 之后还继续"发起请求再失败"。
   */
  canAfford(minTokens: number): boolean {
    if (!Number.isFinite(minTokens) || minTokens <= 0) return true;
    return this.remainingTokens() >= minTokens;
  }

  recordTokens(count: number): boolean {
    return this.record('tokensUsed', count, this.limits.maxTokens, 'token');
  }

  recordToolCalls(count: number): boolean {
    return this.record('toolCallsUsed', count, this.limits.maxToolCalls, 'tool call');
  }

  recordIteration(count = 1): boolean {
    return this.record('iterationsUsed', count, this.limits.maxIterations, 'iteration');
  }

  tryAcquireWorker(): boolean {
    this.checkDuration();
    if (this.exceededReason || this.shared.activeWorkers >= this.shared.limits.maxConcurrentWorkers) return false;
    // 累计名额与并发名额是两个维度：releaseWorker 只恢复并发，workersStarted 永不回退
    if (this.shared.usage.workersStarted >= this.shared.limits.maxTotalWorkers) return false;
    this.shared.activeWorkers += 1;
    this.shared.usage.workersStarted += 1;
    this.changed();
    return true;
  }

  async acquireWorker(signal?: AbortSignal): Promise<boolean> {
    if (this.tryAcquireWorker()) return true;
    // 累计名额耗尽时必须立即失败：workersStarted 只增不减，入队等待永远不会成功
    if (this.exceededReason || this.shared.usage.workersStarted >= this.shared.limits.maxTotalWorkers || signal?.aborted) return false;
    return new Promise<boolean>((resolve) => {
      const waiter: WorkerWaiter = {
        cancelled: false,
        run: (): void => {
          signal?.removeEventListener('abort', abort);
          resolve(this.tryAcquireWorker());
        },
      };
      const abort = (): void => {
        // 留墓碑而不是 splice：正在被 releaseWorker 遍历时下标会错位
        waiter.cancelled = true;
        resolve(false);
      };
      this.shared.workerWaiters.push(waiter);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  releaseWorker(): void {
    this.shared.activeWorkers = Math.max(0, this.shared.activeWorkers - 1);
    // 跳过已取消的墓碑，并顺手清理队首的空洞
    for (;;) {
      const next = this.shared.workerWaiters.shift();
      if (!next) break;
      if (next.cancelled) continue;
      next.run();
      break;
    }
    this.changed();
  }

  snapshot(): TaskBudgetSnapshot {
    this.checkDuration();
    return {
      ...this.shared.usage,
      elapsedMs: this.shared.restoredElapsedMs + monotonicNow() - this.shared.startTime,
    };
  }

  private record(key: 'tokensUsed' | 'toolCallsUsed' | 'iterationsUsed', count: number, max: number, label: string): boolean {
    this.checkDuration();
    if (!Number.isFinite(count) || count < 0) return false;
    const nextLocal = this.localUsage[key] + count;
    const nextGlobal = this.shared.usage[key] + count;
    if (this.exceededReason) return false;
    if (nextLocal > max) {
      this.localExceededReason = `${label} budget exceeded`;
      return false;
    }
    if (nextGlobal > this.shared.limits[key === 'tokensUsed' ? 'maxTokens' : key === 'toolCallsUsed' ? 'maxToolCalls' : 'maxIterations']) {
      this.shared.exceededReason = `${label} budget exceeded`;
      return false;
    }
    this.localUsage[key] = nextLocal;
    this.shared.usage[key] = nextGlobal;
    this.changed();
    return true;
  }

  private changed(): void {
    this.shared.onChange?.(this.snapshot());
  }

  private checkDuration(): void {
    const now = monotonicNow();
    const elapsed = this.shared.restoredElapsedMs + now - this.shared.startTime;
    const localElapsed = this.localRestoredElapsedMs + now - this.localStartTime;
    this.shared.usage.elapsedMs = elapsed;
    if (localElapsed > this.limits.maxDurationMs && !this.localExceededReason) {
      this.localExceededReason = 'duration budget exceeded';
    }
    if (elapsed > this.shared.limits.maxDurationMs && this.shared.exceededReason !== 'duration budget exceeded') {
      this.shared.exceededReason = 'duration budget exceeded';
      this.shared.onChange?.({ ...this.shared.usage });
    }
  }
}

/** This view reserves admission headroom, not provider spend. A response may
 * consume more than its estimate; it still uses the real parent accounting. */
function admissionView(parent:TaskBudgetController,reserve:number):TaskBudgetController {
  return {
    get exceededReason(){return parent.exceededReason;},
    remainingTokens:()=>Math.max(0,(parent.remainingTokens?.()??0)-reserve),
    canAfford:(minTokens:number)=>Math.max(0,(parent.remainingTokens?.()??0)-reserve)>=Math.max(0,minTokens),
    createChild:limits=>admissionView(parent.createChild(limits),reserve),
    recordTokens:count=>parent.recordTokens(count),
    recordToolCalls:count=>parent.recordToolCalls(count),
    recordIteration:count=>parent.recordIteration(count),
    tryAcquireWorker:()=>parent.tryAcquireWorker(),
    acquireWorker:signal=>parent.acquireWorker(signal),
    releaseWorker:()=>parent.releaseWorker(),
  };
}
