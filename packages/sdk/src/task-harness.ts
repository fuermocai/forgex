import { UnifiedHarness, type HarnessDeps, type HarnessExecutionSummary, type HarnessGateVerdict, type HarnessResult, type HarnessRunOptions, type HarnessSnapshot } from '@forgex/core';

/** Host-provided orchestration callbacks; no built-in command execution or approval bypass. */
export type ForgeXTaskHarnessDeps<P, E extends HarnessExecutionSummary, G extends HarnessGateVerdict> = HarnessDeps<P, E, G>;
export type ForgeXTaskHarnessOptions<P, G extends HarnessGateVerdict> = HarnessRunOptions<P, G>;
export type ForgeXTaskSnapshot<P, G extends HarnessGateVerdict> = HarnessSnapshot<P, G>;
export type ForgeXTaskResult<P, E extends HarnessExecutionSummary, G extends HarnessGateVerdict> = HarnessResult<P, E, G>;

export interface ForgeXTaskHarness<P, E extends HarnessExecutionSummary, G extends HarnessGateVerdict> {
  run(options?: ForgeXTaskHarnessOptions<P, G>): Promise<ForgeXTaskResult<P, E, G>>;
  resume(snapshot: ForgeXTaskSnapshot<P, G>, options?: Omit<ForgeXTaskHarnessOptions<P, G>, 'resumeFrom'>): Promise<ForgeXTaskResult<P, E, G>>;
  snapshot(result: ForgeXTaskResult<P, E, G>): ForgeXTaskSnapshot<P, G>;
}

/**
 * Exposes the shared state machine without exposing Core classes.
 * The trusted host supplies plan generation, verified execution, the gate,
 * approvals when needed and validated durable snapshots.
 */
export function createForgeXTaskHarness<P, E extends HarnessExecutionSummary, G extends HarnessGateVerdict>(
  deps: ForgeXTaskHarnessDeps<P, E, G>,
): ForgeXTaskHarness<P, E, G> {
  const harness = new UnifiedHarness(deps);
  return {
    run: (options) => harness.run(options),
    resume: (snapshot, options) => harness.resume(snapshot, options),
    snapshot: (result) => UnifiedHarness.toSnapshot(result),
  };
}
