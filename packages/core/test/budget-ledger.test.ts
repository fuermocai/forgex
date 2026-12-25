import { describe, expect, it, vi } from 'vitest';
import { BudgetLedger, type BudgetLimits } from '../src/runtime/budget-ledger.js';

const limits: BudgetLimits = {
  maxDurationMs: 10_000,
  maxTokens: 100,
  maxToolCalls: 4,
  maxIterations: 4,
  maxConcurrentWorkers: 2,
  maxTotalWorkers: 8,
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

  it('child local limit is capped by what the parent has left (16·G1)', () => {
    const parent = new BudgetLedger(limits);
    expect(parent.recordTokens(80)).toBe(true);

    const child = parent.createChild({ maxTokens: 90 });
    // 父账本只剩 20，子声明 90 也只能拿到 20
    expect(child.remainingTokens()).toBe(20);
    expect(child.recordTokens(21)).toBe(false);
    expect(child.exceededReason).toContain('token');
  });

  it('child never gets more tool calls or iterations than the parent has left', () => {
    const parent = new BudgetLedger({ ...limits, maxToolCalls: 4, maxIterations: 4 });
    expect(parent.recordToolCalls(3)).toBe(true);
    expect(parent.recordIteration(3)).toBe(true);

    const child = parent.createChild();
    // 父账本各剩 1：子账本只能各记 1
    expect(child.recordToolCalls(1)).toBe(true);
    expect(child.recordIteration(1)).toBe(true);
    expect(child.recordToolCalls(1)).toBe(false);
    expect(child.recordIteration(1)).toBe(false);
  });

  it('an exhausted parent yields a zero-budget child instead of a fresh full budget', () => {
    const parent = new BudgetLedger({ ...limits, maxToolCalls: 2 });
    expect(parent.recordToolCalls(2)).toBe(true);

    const child = parent.createChild();
    expect(child.recordToolCalls(1)).toBe(false);
    expect(child.exceededReason).toContain('tool call');
  });

  it('reports shared and local admission headroom without consuming it', () => {
    const parent = new BudgetLedger(limits);
    const child = parent.createChild({ maxTokens: 60 });
    expect(child.remainingTokens()).toBe(60);
    expect(parent.remainingTokens()).toBe(100);
    expect(child.recordTokens(25)).toBe(true);
    expect(child.remainingTokens()).toBe(35);
    expect(parent.remainingTokens()).toBe(75);
    expect(parent.recordTokens(50)).toBe(true);
    expect(child.remainingTokens()).toBe(25);
  });

  it('two-phase reservation blocks concurrent admissions from double-booking the same headroom',()=>{
    const parent=new BudgetLedger(limits);
    const first=parent.reserveTokens(60);
    expect(first).not.toBeNull();
    // 在途预留必须对第二个请求不可见，否则两边都会读到 100 并同时通过
    expect(parent.remainingTokens()).toBe(40);
    expect(parent.canAfford(60)).toBe(false);
    expect(parent.reserveTokens(60)).toBeNull();
    const second=parent.reserveTokens(40);
    expect(second).not.toBeNull();
    expect(parent.remainingTokens()).toBe(0);
    expect(parent.settleTokens(first!,30)).toBe(true);
    expect(parent.snapshot().tokensUsed).toBe(30);
    // 第二个请求仍持有 40 的预留，所以此时只剩 30 可见
    expect(parent.remainingTokens()).toBe(30);
    expect(parent.settleTokens(second!,40)).toBe(true);
    expect(parent.snapshot().tokensUsed).toBe(70);
    expect(parent.remainingTokens()).toBe(30);
  });

  it('releases reserved headroom on failure paths and never double-releases',()=>{
    const parent=new BudgetLedger(limits);
    const reservation=parent.reserveTokens(50);
    expect(parent.remainingTokens()).toBe(50);
    parent.releaseTokens(reservation!);
    expect(parent.remainingTokens()).toBe(100);
    parent.releaseTokens(reservation!);
    expect(parent.remainingTokens()).toBe(100);
    expect(parent.snapshot().tokensUsed).toBe(0);
  });

  it('shares in-flight reservations across child ledgers',()=>{
    const parent=new BudgetLedger(limits);
    const child=parent.createChild({maxTokens:50});
    const reservation=child.reserveTokens(20);
    expect(parent.remainingTokens()).toBe(80);
    // 预留占用的是任务级共享额度，子账本的局部上限（50）不受影响
    expect(child.remainingTokens()).toBe(50);
    child.releaseTokens(reservation!);
    expect(parent.remainingTokens()).toBe(100);
    expect(child.remainingTokens()).toBe(50);
  });

  it('reserves only admission headroom without dropping actual token usage',()=>{
    const parent=new BudgetLedger(limits);
    const first=parent.reserveAdmissionTokens(30);
    expect(first.remainingTokens?.()).toBe(70);
    expect(first.recordTokens(60)).toBe(true);
    expect(first.remainingTokens?.()).toBe(10);
    // Real provider usage can exceed the estimated admission reserve.
    expect(first.recordTokens(15)).toBe(true);
    expect(first.remainingTokens?.()).toBe(0);
    expect(parent.remainingTokens()).toBe(25);
    expect(parent.snapshot().tokensUsed).toBe(75);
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

  it('enforces a cumulative total worker cap that releases do not restore', () => {
    const ledger = new BudgetLedger({ ...limits, maxConcurrentWorkers: 2, maxTotalWorkers: 2 });

    expect(ledger.tryAcquireWorker()).toBe(true);
    expect(ledger.tryAcquireWorker()).toBe(true);
    expect(ledger.tryAcquireWorker()).toBe(false);
    ledger.releaseWorker();
    ledger.releaseWorker();
    // releaseWorker 只恢复并发名额；累计计数永不回退，防止一批跑完再无限开新批
    expect(ledger.tryAcquireWorker()).toBe(false);
    expect(ledger.exceededReason).toBeUndefined();
  });

  it('fails acquireWorker immediately instead of waiting when the total cap is exhausted', async () => {
    const ledger = new BudgetLedger({ ...limits, maxConcurrentWorkers: 2, maxTotalWorkers: 1 });

    expect(ledger.tryAcquireWorker()).toBe(true);
    // 并发名额尚有余但累计名额已耗尽：必须立即失败，不能挂起等待永不释放的名额
    await expect(ledger.acquireWorker()).resolves.toBe(false);
    ledger.releaseWorker();
    expect(ledger.tryAcquireWorker()).toBe(false);
  });

  it('shares the cumulative total worker cap between parent and child scopes', async () => {
    const ledger = new BudgetLedger({ ...limits, maxConcurrentWorkers: 4, maxTotalWorkers: 2 });
    const child = ledger.createChild();

    expect(await child.acquireWorker()).toBe(true);
    expect(ledger.tryAcquireWorker()).toBe(true);
    expect(await child.acquireWorker()).toBe(false);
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
    // 恢复后时间从快照继续计，而不是从 0 重来（16·G2 不再用 defineProperty 改写）
    expect(ledger.snapshot().elapsedMs).toBeGreaterThanOrEqual(50);
  });

  it('canAfford 是单一准入判断（16·G5）', () => {
    const ledger = new BudgetLedger({ ...limits, maxTokens: 100 });
    expect(ledger.canAfford(0)).toBe(true);
    expect(ledger.canAfford(100)).toBe(true);
    expect(ledger.recordTokens(80)).toBe(true);
    expect(ledger.canAfford(20)).toBe(true);
    expect(ledger.canAfford(21)).toBe(false);
    expect(ledger.recordTokens(21)).toBe(false);
    // 超限后一律不可支付
    expect(ledger.canAfford(1)).toBe(false);
  });

  it('被取消的 waiter 不会在 release 后抢走名额（16·G3）', async () => {
    const ledger = new BudgetLedger({ ...limits, maxConcurrentWorkers: 1 });
    expect(ledger.tryAcquireWorker()).toBe(true);

    const first = new AbortController();
    const second = new AbortController();
    const waitA = ledger.acquireWorker(first.signal);
    const waitB = ledger.acquireWorker(second.signal);

    first.abort(); // 墓碑：A 出让，但 B 必须仍然排到
    await expect(waitA).resolves.toBe(false);
    ledger.releaseWorker();
    await expect(waitB).resolves.toBe(true);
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
