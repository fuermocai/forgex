import { monotonicNow, type TaskBudgetController, type TaskBudgetLimits } from '@forgex/shared';

export interface BudgetLimits extends TaskBudgetLimits {}

export interface TaskBudgetSnapshot {
  tokensUsed: number;
  toolCallsUsed: number;
  iterationsUsed: number;
  elapsedMs: number;
  workersStarted: number;
}

interface SharedState {
  readonly limits: BudgetLimits;
  readonly startTime: number;
  readonly restoredElapsedMs: number;
  readonly usage: TaskBudgetSnapshot;
  activeWorkers: number;
  readonly onChange?: (snapshot: TaskBudgetSnapshot) => void;
  readonly workerWaiters: Array<() => void>;
  exceededReason?: string;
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
      ...(onChange ? { onChange } : {}),
    };
    this.limits = limits;
  }

  static restore(limits: BudgetLimits, usage: TaskBudgetSnapshot, onChange?: (snapshot: TaskBudgetSnapshot) => void): BudgetLedger {
    if (!usage || Object.values(usage).some((value) => !Number.isFinite(value) || value < 0)) {
      throw new Error('invalid task budget snapshot; refusing to resume with untrusted usage');
    }
    const ledger = new BudgetLedger(limits, undefined, onChange);
    Object.assign(ledger.shared.usage, usage);
    Object.assign(ledger.localUsage, usage);
    Object.defineProperty(ledger.shared, 'restoredElapsedMs', { value: usage.elapsedMs });
    ledger.localRestoredElapsedMs = usage.elapsedMs;
    return ledger;
  }

  createChild(limits: Partial<BudgetLimits> = {}): BudgetLedger {
    return new BudgetLedger({
      maxDurationMs: Math.min(this.limits.maxDurationMs, limits.maxDurationMs ?? this.limits.maxDurationMs),
      maxTokens: Math.min(this.limits.maxTokens, limits.maxTokens ?? this.limits.maxTokens),
      maxToolCalls: Math.min(this.limits.maxToolCalls, limits.maxToolCalls ?? this.limits.maxToolCalls),
      maxIterations: Math.min(this.limits.maxIterations, limits.maxIterations ?? this.limits.maxIterations),
      maxConcurrentWorkers: Math.min(this.limits.maxConcurrentWorkers, limits.maxConcurrentWorkers ?? this.limits.maxConcurrentWorkers),
      maxTotalWorkers: Math.min(this.limits.maxTotalWorkers, limits.maxTotalWorkers ?? this.limits.maxTotalWorkers),
    }, this.shared);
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
    return Math.max(0, Math.min(this.limits.maxTokens - this.localUsage.tokensUsed, this.shared.limits.maxTokens - this.shared.usage.tokensUsed));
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
      const waiter = (): void => {
        signal?.removeEventListener('abort', abort);
        resolve(this.tryAcquireWorker());
      };
      const abort = (): void => {
        const index = this.shared.workerWaiters.indexOf(waiter);
        if (index >= 0) this.shared.workerWaiters.splice(index, 1);
        resolve(false);
      };
      this.shared.workerWaiters.push(waiter);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  releaseWorker(): void {
    this.shared.activeWorkers = Math.max(0, this.shared.activeWorkers - 1);
    this.shared.workerWaiters.shift()?.();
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
    createChild:limits=>admissionView(parent.createChild(limits),reserve),
    recordTokens:count=>parent.recordTokens(count),
    recordToolCalls:count=>parent.recordToolCalls(count),
    recordIteration:count=>parent.recordIteration(count),
    tryAcquireWorker:()=>parent.tryAcquireWorker(),
    acquireWorker:signal=>parent.acquireWorker(signal),
    releaseWorker:()=>parent.releaseWorker(),
  };
}
