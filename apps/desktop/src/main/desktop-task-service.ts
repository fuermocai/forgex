import { resolve } from 'node:path';
import type { TaskPlan } from '../../../../packages/core/src/planning/types.js';
import { redactText } from '../../../../packages/shared/src/utils/redact.js';
import type {
  DesktopTaskAnalysis,
  DesktopTaskDetail,
  DesktopTaskGateStage,
  DesktopTaskPlan,
  DesktopTaskRunSummary,
  DesktopTaskStep,
  DesktopTaskWorktreeDiff,
  DesktopWorkflowOption,
} from '../shared/desktop-api.js';
import { listWorkflows } from '../../../cli/src/task-run/workflow-catalog.js';
import type { RequirementReport } from '../../../cli/src/task-run/requirement-report.js';
import { analyzeTaskRun, applyReconcileDecision, type ReconcileDecision } from '../../../cli/src/task-run/recovery.js';
import { readWorktreeDiff, removeReviewWorktree, type ReviewWorktreeRecord } from '../../../cli/src/task-run/review-worktree.js';
import { TaskRunStore, type GateResultRecord, type TaskRunSummary } from '../../../cli/src/task-run/task-run-store.js';
import type { ForgeRuntime } from '../../../cli/src/runtime/create-runtime.js';

const RUN_ID = /^run_[a-zA-Z0-9_-]{1,100}$/;

/** Desktop view over the CLI's persisted task runs and recovery operations. */
export class DesktopTaskService {
  constructor(
    private readonly runtime: ForgeRuntime,
    private readonly projectPath: string,
    private readonly workspaceRoot: string,
  ) {}

  list(limit = 100): DesktopTaskRunSummary[] {
    const store = this.openStore();
    try {
      return store.listRuns(limit)
        .filter((run) => this.isCurrentProjectRun(run))
        .map(toDesktopRun);
    } finally {
      store.close();
    }
  }

  async detail(runId: string): Promise<DesktopTaskDetail> {
    assertRunId(runId);
    const store = this.openStore();
    try {
      const run = this.requireCurrentProjectRun(store, runId);
      const raw = store.getRun(runId);
      const planId = typeof raw?.plan_id === 'string' ? raw.plan_id : undefined;
      let plan: TaskPlan | undefined;
      if (planId) {
        try { plan = store.loadCheckpoint(planId)?.plan; } catch { /* Recovery analysis reports damaged snapshots. */ }
      }
      const recovery = await analyzeTaskRun(store, runId);
      const resultById = new Map(store.listStepResults(runId).map((step) => [step.step_id, step]));
      const recoveryById = new Map(recovery.steps.map((step) => [step.step_id, step]));
      const steps: DesktopTaskStep[] = plan
        ? plan.steps.map((step) => {
            const result = resultById.get(step.step_id);
            const diagnosis = recoveryById.get(step.step_id);
            return {
              stepId: step.step_id,
              description: step.description,
              status: step.status,
              ...(diagnosis ? { classification: diagnosis.classification } : {}),
              attempts: result?.attempts_used ?? step.attempts,
              verificationPassed: result?.verification_passed ?? false,
              ...(result?.verification_reason ? { verificationReason: redactText(result.verification_reason) } : {}),
              ...(result?.failure_reason ? { failureReason: redactText(result.failure_reason) } : {}),
              ...(result?.summary ? { summary: redactText(result.summary) } : {}),
              requiredTools: [...step.required_tools],
              downstreamStepIds: diagnosis?.downstream_step_ids ?? [],
              ...(result?.verified_by ? { verifiedBy: result.verified_by } : {}),
            };
          })
        : store.listStepResults(runId).map((step) => ({
            stepId: step.step_id,
            description: step.summary ?? step.step_id,
            status: step.final_status,
            ...(recoveryById.has(step.step_id) ? { classification: recoveryById.get(step.step_id)!.classification } : {}),
            attempts: step.attempts_used,
            verificationPassed: step.verification_passed,
            ...(step.verification_reason ? { verificationReason: redactText(step.verification_reason) } : {}),
            ...(step.failure_reason ? { failureReason: redactText(step.failure_reason) } : {}),
            ...(step.summary ? { summary: redactText(step.summary) } : {}),
            requiredTools: [],
            downstreamStepIds: recoveryById.get(step.step_id)?.downstream_step_ids ?? [],
            ...(step.verified_by ? { verifiedBy: step.verified_by } : {}),
          }));
      const gates = store.listGateResults(runId).map(({ kind, result }) => ({
        kind,
        passed: result.passed,
        finalMessage: redactText(result.final_message),
        stages: parseGateStages(result),
      }));
      return {
        run: toDesktopRun(run),
        steps,
        budgetSnapshotAvailable: store.loadBudgetSnapshot(runId) !== null,
        worktreeAvailable: run.isolation === 'worktree' && recovery.worktree.path !== null && recovery.worktree.problems === null,
        ...(plan ? { plan: toDesktopPlan(plan) } : {}),
        analysis: toDesktopAnalysis(recovery),
        gates,
      };
    } finally {
      store.close();
    }
  }

  async reconcile(input: { runId: string; stepId: string; decision: ReconcileDecision; note?: string }): Promise<DesktopTaskDetail> {
    assertRunId(input.runId);
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(input.stepId)) throw new Error('步骤 ID 无效');
    if (input.note && input.note.length > 2000) throw new Error('核对说明最多 2000 个字符');
    const store = this.openStore();
    try {
      this.requireCurrentProjectRun(store, input.runId);
      await applyReconcileDecision(store, input.runId, input.stepId, input.decision, input.note);
    } finally {
      store.close();
    }
    return this.detail(input.runId);
  }

  async diff(runId: string): Promise<DesktopTaskWorktreeDiff> {
    assertRunId(runId);
    const store = this.openStore();
    try {
      const run = this.requireCurrentProjectRun(store, runId);
      const record = this.requireWorktreeRecord(run);
      if (!isSamePath(record.root, this.runtime.config.worktree.root)) {
        throw new Error('任务记录中的 worktree 根目录与当前配置不一致；请先恢复创建任务时的 worktree.root 配置');
      }
      const result = await readWorktreeDiff(record);
      return {
        runId: result.runId,
        path: result.path,
        branch: result.branch,
        baseCommit: result.baseCommit,
        head: result.head,
        files: result.files,
        stat: redactText(result.stat),
        patch: redactText(result.patch),
        patchTruncated: result.patchTruncated,
        untrackedCount: result.untrackedCount,
      };
    } finally {
      store.close();
    }
  }

  async clean(input: { runId: string; force: boolean }): Promise<{ path: string; branch: string; branchDeleted: boolean }> {
    assertRunId(input.runId);
    const store = this.openStore();
    try {
      const run = this.requireCurrentProjectRun(store, input.runId);
      if (run.status === 'running' || run.status === 'planned') throw new Error('任务仍在运行或等待执行，不能清理 worktree');
      return await removeReviewWorktree(this.requireWorktreeRecord(run), {
        root: this.runtime.config.worktree.root,
        force: input.force,
      });
    } finally {
      store.close();
    }
  }

  workflows(): DesktopWorkflowOption[] {
    return listWorkflows().map(({ id, name, description }) => ({ id, name, description }));
  }

  private openStore(): TaskRunStore {
    return TaskRunStore.fromRuntime(this.runtime);
  }

  private requireCurrentProjectRun(store: TaskRunStore, runId: string): TaskRunSummary {
    const run = store.getRunSummary(runId);
    if (!run) throw new Error(`找不到任务记录：${runId}`);
    if (!this.isCurrentProjectRun(run)) throw new Error('任务不属于当前项目');
    return run;
  }

  private isCurrentProjectRun(run: TaskRunSummary): boolean {
    return isSamePath(run.workspace, this.projectPath) || isSamePath(run.workspace, this.workspaceRoot);
  }

  private requireWorktreeRecord(run: TaskRunSummary): ReviewWorktreeRecord {
    if (run.isolation !== 'worktree') throw new Error('该任务没有 worktree 产物');
    if (!run.worktreePath || !run.worktreeBranch || !run.baseCommit) throw new Error('worktree 记录不完整，拒绝操作');
    return {
      runId: run.runId,
      repoRoot: run.workspace,
      root: run.worktreeRoot ?? this.runtime.config.worktree.root,
      path: run.worktreePath,
      branch: run.worktreeBranch,
      baseCommit: run.baseCommit,
    };
  }
}

function toDesktopRun(run: TaskRunSummary): DesktopTaskRunSummary {
  return {
    runId: run.runId,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    prompt: redactText(run.prompt),
    status: run.status,
    workspace: run.workspace,
    model: run.model,
    exitCode: run.exitCode,
    finalMessage: run.finalMessage ? redactText(run.finalMessage) : null,
    durationMs: run.durationMs,
    toolCalls: run.toolCalls,
    modelCalls: run.modelCalls,
    totalTokens: run.totalTokens,
    metricsSource: run.metricsSource,
    isolation: run.isolation,
    worktreePath: run.worktreePath,
    worktreeBranch: run.worktreeBranch,
    baseCommit: run.baseCommit,
  };
}

export function toDesktopPlan(plan: TaskPlan, requirements?: RequirementReport): DesktopTaskPlan {
  return {
    planId: plan.plan_id,
    userRequest: redactText(plan.user_request),
    steps: plan.steps.map((step) => ({
      stepId: step.step_id,
      description: redactText(step.description),
      dependencies: [...step.dependencies],
      requiredTools: [...step.required_tools],
      riskLevel: step.risk_level,
      verification: [step.verification.type, step.verification.target].filter(Boolean).join(' · '),
    })),
    ...(requirements ? { requirementDraft: {
      ready: requirements.analysis.ready,
      reasons: requirements.analysis.reasons.map(redactText),
      criteria: requirements.requirement.acceptanceCriteria.map((criterion) => ({
        description: redactText(criterion.description),
        verificationMethod: redactText(criterion.verificationMethod),
        testable: criterion.testable,
      })),
    } } : {}),
  };
}

function toDesktopAnalysis(analysis: Awaited<ReturnType<typeof analyzeTaskRun>>): DesktopTaskAnalysis {
  return {
    verdict: analysis.verdict,
    message: redactText(analysis.message),
    willRunStepIds: [...analysis.will_run_step_ids],
    skipStepIds: [...analysis.skip_step_ids],
    reconcileStepIds: [...analysis.reconcile_step_ids],
    blockers: analysis.blockers.map(redactText),
    nextActions: analysis.next_actions.map(redactText),
  };
}

function parseGateStages(result: GateResultRecord): DesktopTaskGateStage[] {
  if (!result.details_json) return [];
  try {
    const value: unknown = JSON.parse(result.details_json);
    if (!Array.isArray(value)) return [];
    return value.flatMap((row): DesktopTaskGateStage[] => {
      if (row === null || typeof row !== 'object' || Array.isArray(row)) return [];
      const stage = row as Record<string, unknown>;
      if (typeof stage.name !== 'string') return [];
      return [{
        name: redactText(stage.name),
        passed: stage.passed === true,
        durationMs: typeof stage.duration_ms === 'number' ? stage.duration_ms : 0,
        ...(typeof stage.note === 'string' ? { note: redactText(stage.note) } : {}),
        ...(typeof stage.failure_summary === 'string' ? { failureSummary: redactText(stage.failure_summary) } : {}),
      }];
    });
  } catch {
    return [];
  }
}

function assertRunId(runId: string): void {
  if (!RUN_ID.test(runId)) throw new Error('任务 ID 格式无效');
}

function isSamePath(left: string, right: string): boolean {
  return resolve(left).toLocaleLowerCase() === resolve(right).toLocaleLowerCase();
}
