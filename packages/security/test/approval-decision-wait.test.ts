import { describe, expect, it, vi } from 'vitest';
import { waitForHumanDecision } from '../src/approval/decision-wait.js';

describe('shared approval decision lifecycle', () => {
  it('does not invoke a handler for an already cancelled request', async () => {
    const controller = new AbortController();
    controller.abort();
    const handler = vi.fn(() => true);
    await expect(waitForHumanDecision(handler, { signal: controller.signal })).resolves.toEqual({ kind: 'cancelled' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('settles on timeout even when the handler never responds', async () => {
    await expect(waitForHumanDecision(() => new Promise<boolean>(() => {}), { timeoutMs: 5 }))
      .resolves.toEqual({ kind: 'timeout' });
  });

  it('settles on cancellation and ignores a late positive decision', async () => {
    const controller = new AbortController();
    let approve!: (value: boolean) => void;
    const result = waitForHumanDecision(() => new Promise<boolean>(resolve => { approve = resolve; }), { signal: controller.signal });
    controller.abort();
    approve(true);
    await expect(result).resolves.toEqual({ kind: 'cancelled' });
  });

  it('captures synchronous and asynchronous callback errors', async () => {
    const error = new Error('test');
    await expect(waitForHumanDecision(() => { throw error; })).resolves.toEqual({ kind: 'error', error });
    await expect(waitForHumanDecision(async () => { throw error; })).resolves.toEqual({ kind: 'error', error });
  });
});
