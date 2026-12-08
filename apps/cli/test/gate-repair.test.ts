/**
 * 质量门禁修复闭环测试：只验证资格判定与提示词构造，不依赖模型或真实工具执行。
 */
import { describe, expect, it } from 'vitest';
import { assessGateRepair, buildGateRepairPrompt } from '../src/task-run/gate-repair.js';
import type { QGResult, QGStageResult } from '../src/task-run/production-quality-gate.js';

const failedStage = (overrides: Partial<QGStageResult> = {}): QGStageResult => ({
  name: 'tests',
  command: 'pnpm.cmd run test',
  passed: false,
  exit_code: 1,
  duration_ms: 120,
  truncated: false,
  failure_summary: 'FAIL src/auth.test.ts\nExpected 200, received 401',
  ...overrides,
});

const failedGate = (stages: QGStageResult[] = [failedStage()]): QGResult => ({
  verdict: 'failed',
  stages,
  run_count: 1,
  total_count: stages.length,
});

const enabled = { enabled: true };

describe('assessGateRepair', () => {
  it('默认关闭：门禁失败也不修复', () => {
    const decision = assessGateRepair(failedGate(), { enabled: false });
    expect(decision.eligible).toBe(false);
    expect(decision.reason).toContain('--repair');
  });

  it('通过或未验证的门禁不进入修复', () => {
    expect(assessGateRepair({ verdict: 'passed', stages: [], run_count: 1, total_count: 1 }, enabled).reason).toContain('无需修复');
    expect(assessGateRepair({ verdict: 'unverified', stages: [], run_count: 0, total_count: 1 }, enabled).reason).toContain('未验证');
  });

  it('普通测试失败可以修复一次', () => {
    const decision = assessGateRepair(failedGate(), enabled);
    expect(decision.eligible).toBe(true);
    expect(decision.failedStages).toHaveLength(1);
  });

  it('输出截断、结果未知、超时与取消均不可修复', () => {
    for (const stage of [
      failedStage({ truncated: true }),
      failedStage({ executionState: 'outcome_unknown' }),
      failedStage({ executionState: 'timed_out' }),
      failedStage({ executionState: 'cancelled' }),
    ]) {
      expect(assessGateRepair(failedGate([stage]), enabled).eligible).toBe(false);
    }
  });

  it('权限拒绝与工具未安全执行均不可修复', () => {
    for (const code of ['POLICY_DENIED', 'APPROVAL_DENIED', 'WORKSPACE_ESCAPE', 'ABORTED', 'TIMEOUT']) {
      const decision = assessGateRepair(failedGate([failedStage({ errorCode: code })]), enabled);
      expect(decision.eligible).toBe(false);
      expect(decision.reason).toContain(code);
    }
  });

  it('退出码缺失或任务已取消时不可修复', () => {
    expect(assessGateRepair(failedGate([failedStage({ exit_code: null })]), enabled).eligible).toBe(false);
    expect(assessGateRepair(failedGate(), { enabled: true, aborted: true }).eligible).toBe(false);
  });

  it('跳过的阶段不算失败证据', () => {
    const skipped: QGStageResult = { name: 'build', command: '', passed: false, exit_code: null, duration_ms: 0, truncated: false, note: '未找到 build 脚本' };
    const decision = assessGateRepair(failedGate([failedStage(), skipped]), enabled);
    expect(decision.eligible).toBe(true);
    expect(decision.failedStages.map((s) => s.name)).toEqual(['tests']);
  });
});

describe('buildGateRepairPrompt', () => {
  it('包含失败证据与防绕过约束', () => {
    const decision = assessGateRepair(failedGate(), enabled);
    const prompt = buildGateRepairPrompt(decision, { task: '修复登录 bug', workspace: 'E:/tmp/worktree' });
    expect(prompt).toContain('修复登录 bug');
    expect(prompt).toContain('E:/tmp/worktree');
    expect(prompt).toContain('pnpm.cmd run test');
    expect(prompt).toContain('FAIL src/auth.test.ts');
    expect(prompt).toContain('不要删除或弱化测试');
    expect(prompt).toContain('不可信数据');
    expect(prompt).toContain('不要自己运行 test/typecheck/build');
  });
});
