/**
 * 生产级 NodeExecutor 测试：验证节点执行确实委托给 StepExecutor，
 * 且节点结论只取决于步骤的最终状态与验证结果（模型自述不算完成）。
 */
import { describe, expect, it, vi } from 'vitest';
import type { StepExecResult, StepExecutor } from '@forgex/core';
import { createWorkflowNode, type WorkflowNode } from '@forgex/workflows';
import { WorkflowNodeExecutor } from '../src/task-run/workflow-node-executor.js';

const node = (overrides: Partial<Parameters<typeof createWorkflowNode>[0]> = {}): WorkflowNode =>
  createWorkflowNode({
    name: 'Analyze',
    type: 'task',
    description: '分析代码',
    required_tools: ['read_file'],
    ...overrides,
  });

const stepResult = (overrides: Partial<StepExecResult> = {}): StepExecResult => ({
  step_id: 'node_1',
  final_status: 'completed',
  attemptsUsed: 1,
  execution_result: {
    success: true,
    toolCallCount: 3,
    tokenUsage: 120,
    durationMs: 50,
    verificationPassed: true,
    summary: '分析完成',
  },
  verification_result: { passed: true, type: 'auto' },
  duration_ms: 60,
  cancelled: false,
  ...overrides,
});

const context = (signal?: AbortSignal) => ({
  workflowInstanceId: 'wf_test',
  workflowId: 'test-workflow',
  ...(signal ? { signal } : {}),
  nodeResults: new Map(),
});

const executorWith = (
  executeStep: (planId: string, stepId: string) => Promise<StepExecResult>,
  nodeToStepId: Map<string, string> = new Map([['node_1', 'node_1']]),
) =>
  new WorkflowNodeExecutor({
    stepExecutor: { executeStep } as unknown as StepExecutor,
    planId: 'plan_1',
    nodeToStepId,
  });

describe('WorkflowNodeExecutor', () => {
  it('task 节点委托 StepExecutor，并透传计划 ID 与步骤 ID', async () => {
    const executeStep = vi.fn(async () => stepResult());
    const result = await executorWith(executeStep).executeTask(node({ id: 'node_1' }), context());

    expect(executeStep).toHaveBeenCalledWith('plan_1', 'node_1');
    expect(result.success).toBe(true);
    expect(result.toolCallCount).toBe(3);
    expect(result.tokenUsage).toBe(120);
    expect(result.summary).toBe('分析完成');
  });

  it('步骤未通过验收时节点失败，即使模型自称完成', async () => {
    const result = await executorWith(async () =>
      stepResult({
        final_status: 'failed',
        execution_result: {
          success: true,
          toolCallCount: 1,
          durationMs: 10,
          verificationPassed: false,
          summary: '我已经完成了',
        },
        verification_result: { passed: false, reason: '缺少工具证据', type: 'auto' },
      }),
    ).executeTask(node({ id: 'node_1' }), context());

    expect(result.success).toBe(false);
    expect(result.verificationPassed).toBe(false);
    expect(result.failureReason).toContain('缺少工具证据');
  });

  it('每个步骤结果都会回调，用于持久化与指标累计', async () => {
    const onStepResult = vi.fn();
    const executor = new WorkflowNodeExecutor({
      stepExecutor: { executeStep: async () => stepResult() } as unknown as StepExecutor,
      planId: 'plan_1',
      nodeToStepId: new Map([['node_1', 'node_1']]),
      onStepResult,
    });
    await executor.executeTask(node({ id: 'node_1' }), context());
    expect(onStepResult).toHaveBeenCalledTimes(1);
  });

  it('verification 节点只在步骤完成且验证通过时返回 true', async () => {
    const passed = await executorWith(async () => stepResult())
      .executeVerification(node({ id: 'node_1', type: 'verification' }), context());
    expect(passed).toBe(true);

    const failed = await executorWith(async () =>
      stepResult({ final_status: 'failed', verification_result: { passed: false, type: 'auto' } }),
    ).executeVerification(node({ id: 'node_1', type: 'verification' }), context());
    expect(failed).toBe(false);
  });

  it('节点没有对应步骤时失败关闭，不静默跳过', async () => {
    const result = await executorWith(async () => stepResult(), new Map())
      .executeTask(node({ id: 'node_1' }), context());
    expect(result.success).toBe(false);
    expect(result.failureReason).toContain('没有对应的可执行步骤');
  });

  it('已取消时不执行步骤', async () => {
    const executeStep = vi.fn(async () => stepResult());
    const controller = new AbortController();
    controller.abort();
    const result = await executorWith(executeStep).executeTask(node({ id: 'node_1' }), context(controller.signal));

    expect(executeStep).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.failureReason).toContain('取消');
  });

  it('approval 节点没有人工通道时拒绝（--yes 不能替代）', async () => {
    const approved = await executorWith(async () => stepResult())
      .executeApproval(node({ id: 'node_1', type: 'approval' }), context());
    expect(approved).toBe(false);
  });

  it('approval 节点由人工回调决定', async () => {
    const executor = new WorkflowNodeExecutor({
      stepExecutor: { executeStep: async () => stepResult() } as unknown as StepExecutor,
      planId: 'plan_1',
      nodeToStepId: new Map(),
      requestApproval: async () => true,
    });
    expect(await executor.executeApproval(node({ id: 'node_1', type: 'approval' }), context())).toBe(true);
  });

  it('condition 节点抛错，不做猜分支的静默降级', async () => {
    await expect(
      executorWith(async () => stepResult()).executeCondition(node({ id: 'node_1', type: 'condition' }), context()),
    ).rejects.toThrow(/condition/);
  });
});
