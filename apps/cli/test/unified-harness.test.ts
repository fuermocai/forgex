/**
 * 统一任务控制层测试：只验证编排状态机本身，所有协作者用桩注入，
 * 不依赖模型、工具执行、数据库或真实门禁脚本。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  UnifiedHarness,
  isTerminalPhase,
  type ExecutionSummary,
  type GateVerdictLike,
  type HarnessDeps,
  type HarnessSnapshot,
} from '../src/task-run/unified-harness.js';

interface TestPlan { steps: string[] }
interface TestExecution extends ExecutionSummary { plan_id: string }
interface TestGate extends GateVerdictLike { stages: string[] }

type Deps = HarnessDeps<TestPlan, TestExecution, TestGate>;

const okExecution = (overrides: Partial<TestExecution> = {}): TestExecution => ({
  plan_id: 'plan-1', completed: 2, total: 2, failed: 0, cancelled: 0, status: 'completed', ...overrides,
});
const gate = (verdict: TestGate['verdict']): TestGate => ({ verdict, stages: ['tests'] });

function makeDeps(overrides: Partial<Deps> = {}): Deps {
  const base: Deps = {
    generatePlan: vi.fn(async (): Promise<TestPlan> => ({ steps: ['a', 'b'] })),
    executePlan: vi.fn(async (): Promise<TestExecution> => okExecution()),
    runGate: vi.fn(async (): Promise<TestGate> => gate('passed')),
  };
  return { ...base, ...overrides } as Deps;
}

describe('UnifiedHarness 正常闭环', () => {
  it('计划→执行→门禁通过，返回 completed 并按阶段发事件', async () => {
    const deps = makeDeps();
    const events: string[] = [];
    const harness = new UnifiedHarness(deps);
    const result = await harness.run({
      goal: '修复登录 bug',
      workspace: '/tmp/work',
      emit: (event) => events.push(`${event.phase}:${event.kind}`),
    });

    expect(result.status).toBe('completed');
    expect(result.phase).toBe('completed');
    expect(result.goal).toBe('修复登录 bug');
    expect(result.reason).toContain('门禁通过');
    expect(result.plan?.steps).toEqual(['a', 'b']);
    expect(result.execution?.completed).toBe(2);
    expect(result.gate?.verdict).toBe('passed');
    expect(events).toContain('planning:start');
    expect(events).toContain('executing:start');
    expect(events).toContain('gate:start');
    // 事件顺序：计划早于执行，执行早于门禁
    expect(events.indexOf('planning:start')).toBeLessThan(events.indexOf('executing:start'));
    expect(events.indexOf('executing:start')).toBeLessThan(events.indexOf('gate:start'));
    expect(deps.generatePlan).toHaveBeenCalledTimes(1);
    expect(deps.executePlan).toHaveBeenCalledTimes(1);
    expect(deps.runGate).toHaveBeenCalledTimes(1);
  });

  it('每阶段都写入快照，终态快照可直接用于恢复', async () => {
    const persistSnapshot = vi.fn();
    const harness = new UnifiedHarness(makeDeps({ persistSnapshot }));
    const result = await harness.run({ goal: 'x' });

    expect(persistSnapshot).toHaveBeenCalled();
    const snapshot = UnifiedHarness.toSnapshot(result);
    expect(snapshot.phase).toBe('completed');
    expect(snapshot.plan).toBeDefined();
    expect(snapshot.execution).toBeDefined();
    expect(snapshot.gate?.verdict).toBe('passed');
  });

  it('does not replay an interrupted repair phase after resume', async () => {
    const repair = vi.fn(async () => ({ ok: true }));
    const deps = makeDeps({
      runGate: vi.fn(async () => gate('failed')),
      assessRepair: () => ({ eligible: true, reason: 'safe failure' }),
      repair,
    });
    const result = await new UnifiedHarness(deps).run({
      resumeFrom: {
        goal: 'task', phase: 'repair',
        plan: { steps: ['a'] },
        execution: okExecution(),
        gate: gate('failed'),
      },
      repairEnabled: true,
    });

    expect(result.status).toBe('blocked');
    expect(result.reason).toContain('核对修复副作用');
    expect(repair).not.toHaveBeenCalled();
  });

  it('未传审批钩子时自动批准，传入时拒绝即 aborted 且不执行', async () => {
    const deps = makeDeps();
    const harness = new UnifiedHarness(deps);
    const result = await harness.run({ goal: 'x', approve: () => false });
    expect(result.status).toBe('aborted');
    expect(result.reason).toContain('未批准');
    expect(deps.executePlan).not.toHaveBeenCalled();
  });
});

describe('UnifiedHarness 安全停止后验收',()=>{
  const incomplete=()=>okExecution({failed:1,completed:1,status:'failed'});
  it('diagnostic gate may pass but never completes unfinished plan or triggers repair',async()=>{
    const repair=vi.fn(async()=>({ok:true}));
    const deps=makeDeps({executePlan:async()=>incomplete(),incompleteGateMode:()=> 'diagnostic',repair});
    const result=await new UnifiedHarness(deps).run({goal:'x',repairEnabled:true});
    expect(result.status).toBe('failed');
    expect(result.gate?.verdict).toBe('passed');
    expect(result.execution?.failed).toBe(1);
    expect(repair).not.toHaveBeenCalled();
  });
  it('explicit repair recovery runs at most one feedback round and one rerun',async()=>{
    const repair=vi.fn(async()=>({ok:true}));
    const runGate=vi.fn().mockResolvedValueOnce(gate('failed')).mockResolvedValueOnce(gate('passed'));
    const deps=makeDeps({executePlan:async()=>incomplete(),incompleteGateMode:()=> 'repair',repair,runGate,assessRepair:()=>({eligible:true,reason:'verified test failure'})});
    const result=await new UnifiedHarness(deps).run({goal:'x',repairEnabled:true});
    expect(result.status).toBe('completed');
    expect(result.execution?.failed).toBe(1);
    expect(repair).toHaveBeenCalledTimes(1);
    expect(runGate).toHaveBeenCalledTimes(2);
  });
});
describe('UnifiedHarness 失败与取消', () => {
  it('步骤失败时不跑门禁，返回 failed', async () => {
    const deps = makeDeps({
      executePlan: vi.fn(async (): Promise<TestExecution> => okExecution({ failed: 1, completed: 1, status: 'failed' })),
    });
    const result = await new UnifiedHarness(deps).run({ goal: 'x' });
    expect(result.status).toBe('failed');
    expect(result.reason).toContain('跳过质量门禁');
    expect(deps.runGate).not.toHaveBeenCalled();
  });

  it('执行被取消返回 aborted；截断返回 blocked', async () => {
    const cancelled = await new UnifiedHarness(makeDeps({
      executePlan: vi.fn(async (): Promise<TestExecution> => okExecution({ cancelled: 2, completed: 0, status: 'cancelled' })),
    })).run({ goal: 'x' });
    expect(cancelled.status).toBe('aborted');

    const truncated = await new UnifiedHarness(makeDeps({
      executePlan: vi.fn(async (): Promise<TestExecution> => okExecution({ truncated: true, completed: 1, status: 'partial' })),
    })).run({ goal: 'x' });
    expect(truncated.status).toBe('blocked');
  });

  it('门禁未验证返回 unverified，不进入修复', async () => {
    const repair = vi.fn(async () => ({ ok: true }));
    const deps = makeDeps({
      runGate: vi.fn(async (): Promise<TestGate> => gate('unverified')),
      repair,
    });
    const result = await new UnifiedHarness(deps).run({ goal: 'x', repairEnabled: true });
    expect(result.status).toBe('unverified');
    expect(repair).not.toHaveBeenCalled();
  });

  it('计划阶段收到 AbortSignal 返回 aborted', async () => {
    const controller = new AbortController();
    const deps = makeDeps({
      generatePlan: vi.fn(async (): Promise<TestPlan> => {
        controller.abort();
        return { steps: [] };
      }),
    });
    const result = await new UnifiedHarness(deps).run({ goal: 'x', signal: controller.signal });
    expect(result.status).toBe('aborted');
    expect(deps.executePlan).not.toHaveBeenCalled();
  });

  it('协作者抛错转成 failed，不向外抛出', async () => {
    const deps = makeDeps({
      executePlan: vi.fn(async (): Promise<TestExecution> => { throw new Error('boom'); }),
    });
    const result = await new UnifiedHarness(deps).run({ goal: 'x' });
    expect(result.status).toBe('failed');
    expect(result.reason).toBe('boom');
  });
});

describe('UnifiedHarness 修复闭环', () => {
  it('门禁失败且资格通过：修复一次并重跑门禁一次，最终 completed', async () => {
    let gateCalls = 0;
    const runGate = vi.fn(async (): Promise<TestGate> => {
      gateCalls += 1;
      return gateCalls === 1 ? gate('failed') : gate('passed');
    });
    const repair = vi.fn(async () => ({ ok: true, reason: '已修复' }));
    const deps = makeDeps({
      runGate,
      repair,
      assessRepair: () => ({ eligible: true, reason: '失败阶段可定位' }),
    });

    const result = await new UnifiedHarness(deps).run({ goal: 'x', repairEnabled: true });

    expect(result.status).toBe('completed');
    expect(result.phase).toBe('completed');
    expect(result.gate?.verdict).toBe('passed');
    expect(result.repair?.eligible).toBe(true);
    expect(result.repair?.attempted).toBe(true);
    expect(result.repair?.rerunVerdict).toBe('passed');
    expect(runGate).toHaveBeenCalledTimes(2);
    expect(repair).toHaveBeenCalledTimes(1);
  });

  it('未启用 repairEnabled 时门禁失败直接 failed', async () => {
    const repair = vi.fn(async () => ({ ok: true }));
    const deps = makeDeps({ runGate: vi.fn(async (): Promise<TestGate> => gate('failed')), repair });
    const result = await new UnifiedHarness(deps).run({ goal: 'x' });
    expect(result.status).toBe('failed');
    expect(repair).not.toHaveBeenCalled();
  });

  it('资格不通过时不修复；修复回合异常结束时不重跑门禁', async () => {
    const deps = makeDeps({
      runGate: vi.fn(async (): Promise<TestGate> => gate('failed')),
      assessRepair: () => ({ eligible: false, reason: '输出被截断' }),
      repair: vi.fn(async () => ({ ok: true })),
    });
    const refused = await new UnifiedHarness(deps).run({ goal: 'x', repairEnabled: true });
    expect(refused.status).toBe('failed');
    expect(refused.repair?.attempted).toBe(false);
    expect(refused.repair?.reason).toContain('截断');
    expect(deps.runGate).toHaveBeenCalledTimes(1);

    const unsuccessfulGate = vi.fn(async (): Promise<TestGate> => gate('failed'));
    const unsuccessful = await new UnifiedHarness(makeDeps({
      runGate: unsuccessfulGate,
      assessRepair: () => ({ eligible: true, reason: '可修复' }),
      repair: vi.fn(async () => ({ ok: false, reason: 'Agent 未正常完成' })),
    })).run({ goal: 'x', repairEnabled: true });
    expect(unsuccessful.status).toBe('failed');
    expect(unsuccessful.repair?.rerunVerdict).toBeUndefined();
    expect(unsuccessfulGate).toHaveBeenCalledTimes(1);
  });
});

describe('UnifiedHarness 恢复', () => {
  it('从门禁后快照恢复：跳过计划/执行，只重跑一次门禁', async () => {
    const deps = makeDeps();
    const runGate = vi.fn(async (): Promise<TestGate> => gate('passed'));
    deps.runGate = runGate;
    const snapshot: HarnessSnapshot<TestPlan, TestGate> = {
      goal: 'x',
      phase: 'gate',
      plan: { steps: ['a'] },
      execution: okExecution({ completed: 1, total: 1 }),
      gate: gate('failed'),
    };

    const result = await new UnifiedHarness(makeDeps({
      generatePlan: deps.generatePlan,
      executePlan: deps.executePlan,
      runGate,
      repair: vi.fn(async () => ({ ok: true })),
      assessRepair: () => ({ eligible: true, reason: '可修复' }),
    })).resume(snapshot, { repairEnabled: true });

    expect(result.status).toBe('completed');
    expect(result.repair?.attempted).toBe(true);
    expect(result.repair?.rerunVerdict).toBe('passed');
    expect(deps.generatePlan).not.toHaveBeenCalled();
    expect(deps.executePlan).not.toHaveBeenCalled();
    expect(runGate).toHaveBeenCalledTimes(1);
  });

  it('从执行阶段快照恢复：沿用计划但重跑执行', async () => {
    const snapshot: HarnessSnapshot<TestPlan, TestGate> = {
      goal: 'x',
      phase: 'executing',
      plan: { steps: ['a'] },
      execution: okExecution({ completed: 0, total: 1, status: 'partial' }),
    };
    const deps = makeDeps();
    const result = await new UnifiedHarness(deps).resume(snapshot);
    expect(result.status).toBe('completed');
    expect(deps.generatePlan).not.toHaveBeenCalled();
    expect(deps.executePlan).toHaveBeenCalledTimes(1);
  });
});

describe('isTerminalPhase', () => {
  it('只把终态识别为终态', () => {
    for (const phase of ['completed', 'failed', 'blocked', 'unverified', 'aborted'] as const) {
      expect(isTerminalPhase(phase)).toBe(true);
    }
    for (const phase of ['planning', 'executing', 'gate', 'repair'] as const) {
      expect(isTerminalPhase(phase)).toBe(false);
    }
  });
});

describe('UnifiedHarness durable recovery boundaries', () => {
  it.each(['gate', 'rerun_gate'] as const)('blocks an interrupted %s without calling collaborators', async (phase) => {
    const deps = makeDeps();
    const result = await new UnifiedHarness(deps).resume({
      goal: 'x', phase, plan: { steps: ['a'] }, execution: okExecution(),
    });
    expect(result.status).toBe('blocked');
    expect(deps.generatePlan).not.toHaveBeenCalled();
    expect(deps.executePlan).not.toHaveBeenCalled();
    expect(deps.runGate).not.toHaveBeenCalled();
  });

  it('does not repeat repair after a completed rerun failed', async () => {
    const repair = vi.fn(async () => ({ ok: true }));
    const deps = makeDeps({ repair, assessRepair: () => ({ eligible: true, reason: 'safe failure' }) });
    const result = await new UnifiedHarness(deps).resume({
      goal: 'x', phase: 'rerun_gate', plan: { steps: ['a'] }, execution: okExecution(),
      gate: gate('failed'), repair: { eligible: true, attempted: true, reason: 'already repaired', rerunVerdict: 'failed' },
    }, { repairEnabled: true });
    expect(result.status).toBe('failed');
    expect(repair).not.toHaveBeenCalled();
    expect(deps.runGate).not.toHaveBeenCalled();
    expect(UnifiedHarness.toSnapshot(result).repair?.attempted).toBe(true);
  });

  it('asks for approval again when resuming an unapproved snapshot', async () => {
    const deps = makeDeps();
    const approve = vi.fn(() => false);
    const result = await new UnifiedHarness(deps).resume({
      goal: 'x', phase: 'awaiting_approval', plan: { steps: ['a'] },
    }, { approve });
    expect(result.status).toBe('aborted');
    expect(approve).toHaveBeenCalledTimes(1);
    expect(deps.executePlan).not.toHaveBeenCalled();
  });

  it('persists the gate intent before invoking the gate collaborator', async () => {
    const snapshots: Array<HarnessSnapshot<TestPlan, TestGate>> = [];
    const deps = makeDeps({
      persistSnapshot: (snapshot) => { snapshots.push(structuredClone(snapshot)); },
      runGate: async () => {
        expect(snapshots.at(-1)?.phase).toBe('gate');
        expect(snapshots.at(-1)?.gate).toBeUndefined();
        return gate('passed');
      },
    });
    expect((await new UnifiedHarness(deps).run({ goal: 'x' })).status).toBe('completed');
  });
});
