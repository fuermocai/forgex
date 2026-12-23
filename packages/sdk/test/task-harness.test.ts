import { describe, expect, it, vi } from 'vitest';
import { createForgeXTaskHarness, type ForgeXTaskSnapshot } from '../src/index.js';

describe('ForgeX SDK task harness', () => {
  it('uses injected planning, execution and gate callbacks with durable snapshots', async () => {
    const snapshots: Array<ForgeXTaskSnapshot<{ goal: string }, { verdict: 'passed' }>> = [];
    const executePlan = vi.fn(async () => ({ completed: 1, failed: 0, cancelled: 0, total: 1, status: 'completed' }));
    const harness = createForgeXTaskHarness({
      generatePlan: async (goal: string) => ({ goal }),
      executePlan,
      runGate: async () => ({ verdict: 'passed' as const }),
      persistSnapshot: snapshot => { snapshots.push(structuredClone(snapshot)); },
    });
    const result = await harness.run({ goal: 'test', approve: () => true });
    expect(result.status).toBe('completed');
    expect(executePlan).toHaveBeenCalledTimes(1);
    expect(harness.snapshot(result)).toEqual(snapshots.at(-1));
  });

  it('blocks recovery of an interrupted gate without invoking host tools', async () => {
    const executePlan = vi.fn(async () => ({ completed: 1, failed: 0, cancelled: 0, total: 1 }));
    const runGate = vi.fn(async () => ({ verdict: 'passed' as const }));
    const harness = createForgeXTaskHarness({
      generatePlan: async (goal: string) => ({ goal }), executePlan, runGate,
    });
    const result = await harness.resume({
      goal: 'test', phase: 'gate', plan: { goal: 'test' },
      execution: { completed: 1, failed: 0, cancelled: 0, total: 1 },
    });
    expect(result.status).toBe('blocked');
    expect(executePlan).not.toHaveBeenCalled();
    expect(runGate).not.toHaveBeenCalled();
  });
});
