import { monotonicNow } from '@forgex/shared';

export interface BudgetLimits {
  maxDurationMs: number;
  maxTokens: number;
  maxToolCalls: number;
  maxIterations: number;
  maxConcurrentWorkers: number;
}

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
export class BudgetLedger {
  private readonly shared: SharedState;
  private readonly limits: BudgetLimits;
  private readonly localUsage = EMPTY_USAGE();

  constructor(limits: BudgetLimits, shared?: SharedState) {
    this.shared = shared ?? {
      limits,
      startTime: monotonicNow(),
      restoredElapsedMs: 0,
      usage: EMPTY_USAGE(),
      activeWorkers: 0,
    };
    this.limits = limits;
  }

  static restore(limits: BudgetLimits, usage: TaskBudgetSnapshot): BudgetLedger {
    const ledger = new BudgetLedger(limits);
    Object.assign(ledger.shared.usage, usage);
    Object.assign(ledger.localUsage, usage);
    Object.defineProperty(ledger.shared, 'restoredElapsedMs', { value: usage.elapsedMs });
    return ledger;
  }

  createChild(limits: Partial<BudgetLimits> = {}): BudgetLedger {
    return new BudgetLedger({
      maxDurationMs: Math.min(this.limits.maxDurationMs, limits.maxDurationMs ?? this.limits.maxDurationMs),
      maxTokens: Math.min(this.limits.maxTokens, limits.maxTokens ?? this.limits.maxTokens),
      maxToolCalls: Math.min(this.limits.maxToolCalls, limits.maxToolCalls ?? this.limits.maxToolCalls),
      maxIterations: Math.min(this.limits.maxIterations, limits.maxIterations ?? this.limits.maxIterations),
      maxConcurrentWorkers: Math.min(this.limits.maxConcurrentWorkers, limits.maxConcurrentWorkers ?? this.limits.maxConcurrentWorkers),
    }, this.shared);
  }

  get exceededReason(): string | undefined {
    this.checkDuration();
    return this.shared.exceededReason;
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
    if (this.shared.exceededReason || this.shared.activeWorkers >= this.shared.limits.maxConcurrentWorkers) return false;
    this.shared.activeWorkers += 1;
    this.shared.usage.workersStarted += 1;
    return true;
  }

  releaseWorker(): void {
    this.shared.activeWorkers = Math.max(0, this.shared.activeWorkers - 1);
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
    if (this.shared.exceededReason) return false;
    if (nextLocal > max || nextGlobal > this.shared.limits[key === 'tokensUsed' ? 'maxTokens' : key === 'toolCallsUsed' ? 'maxToolCalls' : 'maxIterations']) {
      this.shared.exceededReason = `${label} budget exceeded`;
      return false;
    }
    this.localUsage[key] = nextLocal;
    this.shared.usage[key] = nextGlobal;
    return true;
  }

  private checkDuration(): void {
    const elapsed = this.shared.restoredElapsedMs + monotonicNow() - this.shared.startTime;
    this.shared.usage.elapsedMs = elapsed;
    if (elapsed > this.shared.limits.maxDurationMs) this.shared.exceededReason = 'duration budget exceeded';
  }
}
