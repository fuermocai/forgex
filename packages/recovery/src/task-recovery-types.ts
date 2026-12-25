import type { CheckpointRecord } from '@forgex/core';

export type TaskRunStatus = 'planned' | 'running' | 'completed' | 'failed' | 'blocked' | 'unverified' | 'aborted' | 'invalid_plan';
export interface StepResultRecord {
  step_id: string;
  final_status: 'completed' | 'failed' | 'cancelled' | 'running' | 'needs_reconciliation' | 'pending';
  attempts_used: number;
  duration_ms: number;
  verification_passed: boolean;
  verification_reason?: string;
  tool_call_count: number;
  failure_reason?: string;
  evidence_count: number;
  summary?: string;
  verified_by?: string;
}
export interface TaskRunSummary {
  runId: string; createdAt: string; updatedAt: string; prompt: string; status: TaskRunStatus; workspace: string; model: string;
  exitCode: number | null; finalMessage: string | null; durationMs: number | null; toolCalls: number; modelCalls: number;
  totalTokens: number; metricsSource: 'recorded' | 'partial' | 'backfilled_estimate' | 'unavailable';
  isolation: 'in_place' | 'worktree'; worktreeRoot: string | null; worktreePath: string | null; worktreeBranch: string | null; baseCommit: string | null;
  /** worktree 路径指纹（19·V4）；旧记录没有该字段 */
  worktreePathHash?: string | null;
}
/** Persistence port implemented by the host; recovery owns the decision logic, not the event store. */
export interface TaskRecoveryStore {
  getRunSummary(runId: string): TaskRunSummary | null;
  getRun(runId: string): Record<string, unknown> | null;
  loadCheckpoint(planId: string): CheckpointRecord | null;
  saveCheckpoint(record: CheckpointRecord): void;
  listStepResults(runId: string): StepResultRecord[];
  upsertStepResult(runId: string, step: StepResultRecord): void;
  updateRun(runId: string, patch: Record<string, unknown>): void;
}
