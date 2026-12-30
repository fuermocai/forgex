import { describe, expect, it, vi } from 'vitest';
import { EDIT_TOOLS, runChatVerification, type ChatVerificationDeps } from '../src/task-run/chat-verification.js';
import type { QGResult, QGStageResult } from '../src/task-run/production-quality-gate.js';

function stage(overrides: Partial<QGStageResult> = {}): QGStageResult {
  return {
    name: 'tests',
    command: 'pnpm test',
    passed: false,
    exit_code: 1,
    duration_ms: 1,
    truncated: false,
    ...overrides,
  };
}

function gateResult(verdict: QGResult['verdict'], stages: QGStageResult[] = []): QGResult {
  return { verdict, stages, run_count: stages.length, total_count: stages.length };
}

function makeGate(results: QGResult[]): { run: ReturnType<typeof vi.fn> } {
  const queue = [...results];
  return {
    run: vi.fn(async () => {
      const next = queue.shift();
      if (!next) throw new Error('gate.run called more times than scripted');
      return next;
    }),
  };
}

function baseDeps(overrides: Partial<ChatVerificationDeps>): ChatVerificationDeps {
  return {
    mode: 'auto',
    signal: new AbortController().signal,
    task: '修复问题',
    workspace: '/repo',
    sessionId: 's1',
    gate: makeGate([gateResult('passed', [stage({ passed: true, exit_code: 0 })])]),
    repairTurn: vi.fn(async () => ({ reason: 'completed' })),
    log: () => {},
    ...overrides,
  };
}

describe('runChatVerification', () => {
  it('mode=off 不跑门禁', async () => {
    const gate = makeGate([gateResult('passed')]);
    const outcome = await runChatVerification(baseDeps({ mode: 'off', gate }));
    expect(outcome.ran).toBe(false);
    expect(gate.run).not.toHaveBeenCalled();
  });

  it('mode=confirm 且用户拒绝 → 不跑门禁', async () => {
    const gate = makeGate([gateResult('passed')]);
    const outcome = await runChatVerification(baseDeps({ mode: 'confirm', gate, confirm: async () => false }));
    expect(outcome.ran).toBe(false);
    expect(gate.run).not.toHaveBeenCalled();
  });

  it('门禁通过 → 不触发修复', async () => {
    const gate = makeGate([gateResult('passed', [stage({ passed: true, exit_code: 0 })])]);
    const repairTurn = vi.fn(async () => ({ reason: 'completed' }));
    const outcome = await runChatVerification(baseDeps({ gate, repairTurn }));
    expect(outcome).toMatchObject({ ran: true, verdict: 'passed', repaired: false });
    expect(repairTurn).not.toHaveBeenCalled();
  });

  it('门禁失败且可修复 → 修复一次并重跑门禁，最终通过', async () => {
    const gate = makeGate([gateResult('failed', [stage()]), gateResult('passed', [stage({ passed: true, exit_code: 0 })])]);
    const repairTurn = vi.fn(async () => ({ reason: 'completed' }));
    const outcome = await runChatVerification(baseDeps({ gate, repairTurn }));
    expect(outcome).toMatchObject({ ran: true, verdict: 'passed', repaired: true });
    expect(gate.run).toHaveBeenCalledTimes(2);
    expect(repairTurn).toHaveBeenCalledTimes(1);
  });

  it('门禁失败但不可安全修复（如审批被拒）→ 不触发修复', async () => {
    const gate = makeGate([gateResult('failed', [stage({ errorCode: 'POLICY_DENIED' })])]);
    const repairTurn = vi.fn(async () => ({ reason: 'completed' }));
    const outcome = await runChatVerification(baseDeps({ gate, repairTurn }));
    expect(outcome).toMatchObject({ ran: true, verdict: 'failed', repaired: false });
    expect(gate.run).toHaveBeenCalledTimes(1);
    expect(repairTurn).not.toHaveBeenCalled();
  });

  it('修复回合未正常完成 → 不重跑门禁', async () => {
    const gate = makeGate([gateResult('failed', [stage()])]);
    const repairTurn = vi.fn(async () => ({ reason: 'aborted' }));
    const outcome = await runChatVerification(baseDeps({ gate, repairTurn }));
    expect(outcome).toMatchObject({ ran: true, verdict: 'failed', repaired: false });
    expect(gate.run).toHaveBeenCalledTimes(1);
  });

  it('无可用命令（unverified）→ 报告未验证，不修复', async () => {
    const gate = makeGate([gateResult('unverified')]);
    const repairTurn = vi.fn(async () => ({ reason: 'completed' }));
    const outcome = await runChatVerification(baseDeps({ gate, repairTurn }));
    expect(outcome).toMatchObject({ ran: true, verdict: 'unverified', repaired: false });
    expect(repairTurn).not.toHaveBeenCalled();
  });

  it('门禁通过且提供 review → 执行审查补刀', async () => {
    const gate = makeGate([gateResult('passed', [stage({ passed: true, exit_code: 0 })])]);
    const review = vi.fn(async () => ({ reason: 'completed' }));
    const outcome = await runChatVerification(baseDeps({ gate, review }));
    expect(outcome).toMatchObject({ ran: true, verdict: 'passed', reviewed: true });
    expect(review).toHaveBeenCalledTimes(1);
  });

  it('未提供 review → 不跑审查', async () => {
    const gate = makeGate([gateResult('passed', [stage({ passed: true, exit_code: 0 })])]);
    const outcome = await runChatVerification(baseDeps({ gate }));
    expect(outcome).toMatchObject({ ran: true, verdict: 'passed', reviewed: false });
  });

  it('修复后通过 → 仍执行审查补刀', async () => {
    const gate = makeGate([gateResult('failed', [stage()]), gateResult('passed', [stage({ passed: true, exit_code: 0 })])]);
    const repairTurn = vi.fn(async () => ({ reason: 'completed' }));
    const review = vi.fn(async () => ({ reason: 'completed' }));
    const outcome = await runChatVerification(baseDeps({ gate, repairTurn, review }));
    expect(outcome).toMatchObject({ ran: true, verdict: 'passed', repaired: true, reviewed: true });
  });

  it('EDIT_TOOLS recognizes the registered edit_file_hashline tool name', () => {
    expect(EDIT_TOOLS.has('edit_file')).toBe(true);
    expect(EDIT_TOOLS.has('edit_file_hashline')).toBe(true);
    expect(EDIT_TOOLS.has('write_file')).toBe(true);
    expect(EDIT_TOOLS.has('hashline_edit')).toBe(false);
  });
});
