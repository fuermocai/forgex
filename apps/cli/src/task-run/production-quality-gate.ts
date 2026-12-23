/** CLI composition adapter for the shared command quality gate. */
import { CommandQualityGate } from '@forgex/quality-gate';
import type { VerificationConfig } from '../config/verification.js';
import type { ForgeRuntime } from '../runtime/create-runtime.js';

export { pickFailureSummary } from '@forgex/quality-gate';
export type { QGResult, QGStageResult, QualityGateRunOptions as RunOptions } from '@forgex/quality-gate';

export class ProductionQualityGate extends CommandQualityGate {
  constructor(runtime: ForgeRuntime, config?: VerificationConfig) {
    // Retain the dedicated gate dispatcher and existing compatibility fallback.
    super(runtime.gateDispatcher ?? runtime.agent.dispatcher, config ?? runtime.config?.verification);
  }
}
