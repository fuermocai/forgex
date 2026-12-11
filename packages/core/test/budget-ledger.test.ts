import { describe, expect, it } from 'vitest';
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
});
