import { describe, expect, it } from 'vitest';
import { createStep, type CheckpointRecord } from '@forgex/core';
import { analyzeTaskRun, applyReconcileDecision, assertResumable, type TaskRecoveryStore, type TaskRunSummary, type StepResultRecord } from '../src/index.js';

function fixture(status: 'pending' | 'completed' = 'pending', finalStatus: StepResultRecord['final_status'] = 'failed') {
  const now = new Date().toISOString();
  const step = { ...createStep({ task_id: 'task-1', description: 'Read project' }), status };
  const checkpoint: CheckpointRecord = {
    schema_version: 2, plan_id: 'plan-1', snapshot_at: now, abort_requested: false,
    plan: { plan_id: 'plan-1', user_request: 'test', created_at: now, updated_at: now, steps: [step], status, metadata: {} },
    completed_step_ids: status === 'completed' ? [step.step_id] : [], failed_step_ids: [],
  };
  const summary: TaskRunSummary = {
    runId: 'run-1', createdAt: now, updatedAt: now, prompt: 'test', status: 'running',
    workspace: process.cwd(), model: 'test', exitCode: null, finalMessage: null, durationMs: null,
    toolCalls: 0, modelCalls: 0, totalTokens: 0, metricsSource: 'recorded',
    isolation: 'in_place', worktreeRoot: null, worktreePath: null, worktreeBranch: null, baseCommit: null,
  };
  let row: StepResultRecord = {
    step_id: step.step_id, final_status: finalStatus, attempts_used: 1, duration_ms: 1,
    verification_passed: false, tool_call_count: 1, evidence_count: 0, verified_by: 'executor',
  };
  const store: TaskRecoveryStore = {
    getRunSummary: () => summary, getRun: () => ({ plan_id: checkpoint.plan_id }),
    loadCheckpoint: () => checkpoint, saveCheckpoint: () => {},
    listStepResults: () => [row], upsertStepResult: (_id, next) => { row = next; },
    updateRun: () => {},
  };
  return { store, summary, checkpoint, step };
}

describe('Shared task recovery', () => {
  it.each(['failed', 'cancelled', 'completed'] as const)('blocks stale pending step with %s execution evidence', async (status) => {
    const { store } = fixture('pending', status);
    expect((await analyzeTaskRun(store, 'run-1')).verdict).toBe('needs_reconciliation');
    await expect(assertResumable(store, 'run-1')).rejects.toThrow('人工核对');
  });

  it('allows an explicit manual retry after reconciling stale evidence', async () => {
    const { store, step } = fixture();
    await applyReconcileDecision(store, 'run-1', step.step_id, 'confirm_retry');
    expect((await analyzeTaskRun(store, 'run-1')).verdict).toBe('resumable');
    await expect(assertResumable(store, 'run-1')).resolves.toBeDefined();
  });

  it('rejects a worktree run with a missing worktree binding', async () => {
    const { store, summary } = fixture();
    summary.isolation = 'worktree';
    expect((await analyzeTaskRun(store, 'run-1')).blockers).toContain('记录缺少 worktree 路径，拒绝恢复');
  });

  it('refuses a completed snapshot with contradictory result evidence', async () => {
    const { store } = fixture('completed', 'failed');
    expect((await analyzeTaskRun(store, 'run-1')).verdict).toBe('needs_reconciliation');
  });
});
