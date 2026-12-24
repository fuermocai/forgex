/**
 * Compatibility entry point for existing CLI, desktop and test imports.
 *
 * 实现只有一份，在 `@forgex/core`（`packages/core/src/runtime/unified-harness.ts`）。
 * 这里只做符号改名与再导出，不承载任何编排逻辑——修改请直接改 core。
 */
export { UnifiedHarness, isTerminalHarnessPhase as isTerminalPhase } from '@forgex/core';
export type {
  HarnessPhase, HarnessStatus, HarnessEvent, HarnessResult, HarnessSnapshot,
  HarnessContext, HarnessDeps, HarnessRunOptions,
  HarnessExecutionSummary as ExecutionSummary,
  HarnessGateVerdict as GateVerdictLike,
  HarnessRepairAssessment as RepairAssessment,
  HarnessRepairOutcome as RepairOutcome,
} from '@forgex/core';
