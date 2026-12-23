/** Shared, fail-closed human-decision lifecycle. Policy and persistence stay with the caller. */
export type DecisionWaitResult<T> =
  | { kind: 'decision'; value: T }
  | { kind: 'timeout' }
  | { kind: 'cancelled' }
  | { kind: 'error'; error: unknown };

export function waitForHumanDecision<T>(
  handler: () => T | Promise<T>,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<DecisionWaitResult<T>> {
  const requested = options.timeoutMs ?? 120_000;
  const timeoutMs = Number.isFinite(requested)
    ? Math.min(2_147_483_647, Math.max(1, requested))
    : 120_000;
  const signal = options.signal;
  return new Promise<DecisionWaitResult<T>>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: DecisionWaitResult<T>) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => finish({ kind: 'cancelled' });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs);
    void (async () => {
      if (settled) return;
      try {
        const value = await handler();
        finish(signal?.aborted ? { kind: 'cancelled' } : { kind: 'decision', value });
      } catch (error) {
        finish({ kind: 'error', error });
      }
    })();
  });
}
