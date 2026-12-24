/**
 * 依赖调度的边界语义（11·N3）：依赖未完成不算满足；成环 fail closed。
 */
import { describe, expect, it } from 'vitest';

import { computeSchedule, topologicalOrder } from '../src/planning/dep-scheduler.js';
import { createStep, type TaskPlan, type TaskStep } from '../src/planning/types.js';

function planOf(steps: TaskStep[]): TaskPlan {
  const now = new Date().toISOString();
  return {
    plan_id: 'plan_test',
    user_request: 'test',
    created_at: now,
    updated_at: now,
    steps,
    status: 'pending',
    metadata: {},
  };
}

function step(id: string, deps: string[], status: TaskStep['status'] = 'pending'): TaskStep {
  const base = createStep({ task_id: 't', description: id, dependencies: deps });
  return { ...base, step_id: id, status };
}

describe('依赖就绪判定', () => {
  it('依赖指向计划外的 step_id 时不算满足', () => {
    const schedule = computeSchedule(planOf([step('a', ['ghost'])]));

    expect(schedule.total_ready_step_ids).not.toContain('a');
    expect(schedule.parallel_groups.flat()).not.toContain('a');
  });

  it('依赖仍在 pending 的步骤不进并行组', () => {
    const schedule = computeSchedule(planOf([
      step('a', []), // ready
      step('b', ['a']), // a 还没完成
    ]));

    expect(schedule.total_ready_step_ids).toEqual(['a']);
    for (const group of schedule.parallel_groups) expect(group).not.toContain('b');
  });

  it('依赖指向 failed 步骤时不算满足', () => {
    const schedule = computeSchedule(planOf([
      step('a', [], 'failed'),
      step('b', ['a'], 'ready'),
    ]));

    expect(schedule.parallel_groups.flat()).not.toContain('b');
  });

  it('依赖已完成的步骤可以进组，未完成的依赖不提前放行', () => {
    const schedule = computeSchedule(planOf([
      step('a', [], 'completed'),
      step('b', ['a']),
      step('c', ['a']),
      step('d', ['b', 'c']),
    ]));

    expect(schedule.cycle_step_ids).toEqual([]);
    expect(schedule.parallel_groups[0]?.sort()).toEqual(['b', 'c']);
    // d 的依赖 b/c 尚未完成，本轮不就绪
    expect(schedule.total_ready_step_ids).not.toContain('d');
  });
});

describe('成环 fail closed（11·N3）', () => {
  it('互相依赖的两步被报为环，且不产生执行顺序', () => {
    const schedule = computeSchedule(planOf([
      step('a', ['b'], 'ready'),
      step('b', ['a'], 'ready'),
    ]));

    expect(schedule.cycle_step_ids.sort()).toEqual(['a', 'b']);
    expect(schedule.parallel_groups.flat()).toEqual([]);
  });

  it('自依赖也被视为环', () => {
    const schedule = computeSchedule(planOf([step('a', ['a'], 'ready')]));

    expect(schedule.cycle_step_ids).toEqual(['a']);
  });

  it('topologicalOrder 遇到环时抛错，而不是把剩余步骤硬排在后面', () => {
    const steps = [step('a', ['b'], 'ready'), step('b', ['a'], 'ready')];

    expect(() => topologicalOrder(['a', 'b'], steps)).toThrowError(/依赖成环/);
  });

  it('无环时 topologicalOrder 保持稳定顺序', () => {
    const steps = [step('a', [], 'completed'), step('b', ['a'], 'ready'), step('c', ['a'], 'ready')];

    expect(topologicalOrder(['b', 'c'], steps)).toEqual(['b', 'c']);
  });
});
