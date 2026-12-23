import { stdout } from 'node:process';
import type { TaskRunStatus } from './task-run-store.js';
import type { ReviewWorktreeRecord } from './review-worktree.js';
import type { RequirementReport } from './requirement-report.js';

/* ========================================================================== */
/* 输出辅助                                                                    */
/* ========================================================================== */

interface EmitPayload {
  runId?: string;
  plan?: unknown;
  execution?: unknown;
  gateResult?: unknown;
  repair?: unknown;
  planError?: string;
  planErrorCode?: string;
  cancellationReason?: string;
  finalStatus?: TaskRunStatus;
  exitCode?: number;
  worktree?: { path: string; branch: string; baseCommit: string; runId: string };
  worktreeError?: string;
  resumeError?: string;
  analysis?: unknown;
  isolation?: 'in_place' | 'worktree';
  workflowId?: string;
  requirementReport?: RequirementReport;
}

export function worktreeInfo(worktree: ReviewWorktreeRecord): NonNullable<EmitPayload['worktree']> {
  return {
    runId: worktree.runId,
    path: worktree.path,
    branch: worktree.branch,
    baseCommit: worktree.baseCommit,
  };
}

/** 产物落在哪、怎么看、怎么清——每次 worktree 运行结束都要说清楚 */
export function emitWorktreeFooter(worktree: ReviewWorktreeRecord, json: boolean): void {
  if (json) return;
  stdout.write(
    [
      '',
      '📦 产物保存在隔离 worktree（未合并、未复制回原工作区、未删除）',
      `   路径: ${worktree.path}`,
      `   分支: ${worktree.branch}（基线 ${worktree.baseCommit.slice(0, 8)}）`,
      `   查看差异: forgex task diff ${worktree.runId}`,
      `   清理产物: forgex task clean ${worktree.runId}`,
      '',
    ].join('\n'),
  );
}

export function emitResult(payload: EmitPayload, json: boolean, status: TaskRunStatus | 'planned' | 'invalid_plan', exitCode: number): void {
  if (json) {
    stdout.write(
      JSON.stringify(
        {
          runId: payload.runId ?? null,
          taskStatus: status,
          exitCode,
          ...payload,
        },
        null,
        2,
      ) + '\n',
    );
  } else {
    const banner =
      status === 'completed' ? '🎉 任务完成（质量门禁通过）'
      : status === 'failed' ? '❌ 任务失败'
      : status === 'blocked' ? '⚠️  任务被阻塞'
      : status === 'unverified' ? '🔎 任务执行但未验证（无可用测试脚本）'
      : status === 'aborted' ? '⏹️  任务取消'
      : status === 'invalid_plan' ? '🚫 计划生成失败'
      : '📋 计划已生成';
    stdout.write(`\n${banner}\n`);
    if (status !== 'planned' && status !== 'invalid_plan') {
      const plan = payload.plan as { steps: { description: string; step_id: string; status?: string }[] } | undefined;
      const exec = payload.execution as { completed?: number; failed?: number; cancelled?: number; total_steps?: number; results?: unknown[] } | undefined;
      if (plan && exec) {
        stdout.write(`   ${exec.completed ?? 0}/${exec.total_steps ?? plan.steps.length} 步完成，${exec.failed ?? 0} 失败，${exec.cancelled ?? 0} 取消\n`);
      }
      const gate = payload.gateResult as { verdict?: string; run_count?: number; total_count?: number } | null;
      if (gate) stdout.write(`   质量门禁: ${gate.verdict}（${gate.run_count}/${gate.total_count} 阶段）\n`);
      if (payload.worktree) stdout.write(`   隔离 worktree: ${payload.worktree.path}（分支 ${payload.worktree.branch}）\n`);
    }
    if (payload.planError) stdout.write(`   计划错误: ${payload.planError}\n`);
    if (payload.worktreeError) stdout.write(`   隔离失败: ${payload.worktreeError}\n`);
    if (payload.cancellationReason) stdout.write(`   ${payload.cancellationReason}\n`);
  }
}

export function emitText(stream: NodeJS.WritableStream, json: boolean, text: string): void {
  if (!json) stream.write(text);
}
