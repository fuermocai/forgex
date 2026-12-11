import { describe, expect, it, vi } from 'vitest';
import { BudgetLedger, type BudgetLimits } from '../src/runtime/budget-ledger.js';

const limits: BudgetLimits = {
  maxDurationMs: 10_000,
  maxTokens: 100,
  maxToolCalls: 4,
  maxIterations: 4,
  maxConcurrentWorkers: 2,
};

describe('BudgetLedger', () => {
  it('shares token and tool usage between parent and child scopes', () => {
    const parent = new BudgetLedger(limits);
    const child = parent.createChild({ maxTokens: 60, maxToolCalls: 3 });

    expect(child.recordTokens(60)).toBe(true);
    expect(child.recordToolCalls(3)).toBe(true);
    expect(parent.recordTokens(41)).toBe(false);
    expect(parent.snapshot().tokensUsed).toBe(60);
    expect(parent.snapshot().toolCallsUsed).toBe(3);
  });

  it('keeps a child limit local while enforcing the parent task limit globally', () => {
    const parent = new BudgetLedger(limits);
    const child = parent.createChild({ maxTokens: 10 });

    expect(child.recordTokens(11)).toBe(false);
    expect(child.exceededReason).toContain('token');
    expect(parent.exceededReason).toBeUndefined();
    expect(parent.recordTokens(20)).toBe(true);
  });

  it('starts a child duration budget when the child is created', () => {
    const parent = new BudgetLedger(limits);
    const child = parent.createChild({ maxDurationMs: 0 });

    expect(child.exceededReason).toBe('duration budget exceeded');
    expect(parent.exceededReason).toBeUndefined();
  });

  it('stops reservations after a budget is exhausted', () => {
    const ledger = new BudgetLedger({ ...limits, maxToolCalls: 2 });

    expect(ledger.recordToolCalls(2)).toBe(true);
    expect(ledger.recordToolCalls(1)).toBe(false);
    expect(ledger.exceededReason).toContain('tool call');
  });

  it('enforces a shared worker concurrency cap', () => {
    const ledger = new BudgetLedger(limits);

    expect(ledger.tryAcquireWorker()).toBe(true);
    expect(ledger.tryAcquireWorker()).toBe(true);
    expect(ledger.tryAcquireWorker()).toBe(false);
    ledger.releaseWorker();
    expect(ledger.tryAcquireWorker()).toBe(true);
  });

  it('restores cumulative usage without resetting the budget', () => {
    const ledger = BudgetLedger.restore(limits, {
      tokensUsed: 75,
      toolCallsUsed: 2,
      iterationsUsed: 1,
      elapsedMs: 50,
      workersStarted: 0,
    });

    expect(ledger.recordTokens(26)).toBe(false);
    expect(ledger.snapshot().tokensUsed).toBe(75);
  });

  it('persists updates from child scopes through the shared snapshot callback', () => {
    const persist = vi.fn();
    const ledger = new BudgetLedger(limits, undefined, persist);
    const worker = ledger.createChild({ maxTokens: 50 });

    expect(worker.recordTokens(12)).toBe(true);
    expect(persist).toHaveBeenCalled();
    expect(persist.mock.lastCall?.[0].tokensUsed).toBe(12);
  });

  it('refuses malformed persisted counters instead of resetting the budget', () => {
    expect(() => BudgetLedger.restore(limits, {
      tokensUsed: -1,
      toolCallsUsed: 0,
      iterationsUsed: 0,
      elapsedMs: 0,
      workersStarted: 0,
    })).toThrow(/invalid task budget snapshot/);
  });
});
