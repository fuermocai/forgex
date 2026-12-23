/** Compatibility entry point for existing CLI, desktop and test imports. */
export { UnifiedHarness, isTerminalHarnessPhase as isTerminalPhase } from '@forgex/core';
export type {
  HarnessPhase, HarnessStatus, HarnessEvent, HarnessResult, HarnessSnapshot,
  HarnessContext, HarnessDeps, HarnessRunOptions,
  HarnessExecutionSummary as ExecutionSummary,
  HarnessGateVerdict as GateVerdictLike,
  HarnessRepairAssessment as RepairAssessment,
  HarnessRepairOutcome as RepairOutcome,
} from '@forgex/core';
