/**
 * 生产级 NodeExecutor：把 WorkflowRunner 的节点执行委托给现有 StepExecutor。
 *
 * 为什么需要它：
 *   `packages/workflows` 里的 WorkflowRunner 早已实现节点调度、检查点与
 *   中断后的保守恢复，但全仓只有测试里的 mock NodeExecutor——CLI 从未
 *   调用过它。本文件补上生产实现，让 `forgex run --workflow` 真正按节点执行。
 *
 * 复用而非重建（AGENTS.md：避免重复执行链路）：
 *   - 工具白名单：StepExecutor 按 step.required_tools 传 allowedTools；
 *   - 步骤验收：verifyStep 只认外部证据（工具结果、退出码、文件内容）；
 *   - 重试：StepExecutor 的保守策略（仅瞬时失败且无工具调用才重放）；
 *   - 预算：共用同一个 BudgetLedger（任务级账本，不另起一套）；
 *   - 取消：共用同一个 AbortSignal。
 *
 * 安全约束：
 *   - approval 节点一律要求人工确认；自动批准（--yes）不能替代；
 *   - condition 节点在预检阶段已被拒绝，这里再兜底拒绝一次；
 *   - 节点执行仍然经过策略判定、工作区校验、审批与审计——本文件不绕过任何一层。
 */
import type { StepExecResult, StepExecutor, TaskPlan } from '@forgex/core';
import type {
  NodeExecutor,
  WorkflowContext,
  WorkflowNode,
  WorkflowNodeResult,
} from '@forgex/workflows';

export interface WorkflowNodeExecutorOptions {
  /** 现有步骤执行器（已注入 agent、预算账本、取消信号） */
  stepExecutor: StepExecutor;
  /** 派生计划所在的 plan_id */
  planId: string;
  /** 节点 ID → step_id 映射（由 deriveWorkflowPlan 产出） */
  nodeToStepId: ReadonlyMap<string, string>;
  /** 每个步骤执行完成后回调，用于持久化与指标累计（与现有 run 流程一致） */
  onStepResult?: (result: StepExecResult) => void;
  /**
   * 人工审批回调。approval 节点必须经它确认。
   * 不提供或返回 false → 节点按审批拒绝处理（工作流终止，不继续下游）。
   */
  requestApproval?: (node: WorkflowNode) => Promise<boolean>;
  /** 读取当前计划（用于把步骤结果映射回节点报告） */
  getPlan?: () => TaskPlan;
}

export class WorkflowNodeExecutor implements NodeExecutor {
  private readonly options: WorkflowNodeExecutorOptions;

  constructor(options: WorkflowNodeExecutorOptions) {
    this.options = options;
  }

  /**
   * task 节点：委托 StepExecutor 执行对应步骤。
   *
   * 节点成功与否完全由步骤的最终状态与验证结果决定，
   * 模型自称完成不算完成（StepExecutor + verifyStep 已经保证了这一点）。
   */
  async executeTask(node: WorkflowNode, ctx: WorkflowContext): Promise<WorkflowNodeResult> {
    return this.runStep(node, ctx);
  }

  /**
   * verification 节点：同样委托 StepExecutor，返回是否通过验证。
   *
   * 注意语义差异：WorkflowRunner 期望"是否通过"的布尔值，
   * 而步骤的最终状态已经包含验证结论，因此直接取 completed。
   */
  async executeVerification(node: WorkflowNode, ctx: WorkflowContext): Promise<boolean> {
    const result = await this.runStep(node, ctx);
    return result.success === true && result.verificationPassed === true;
  }

  /**
   * approval 节点：必须人工确认。
   * 没有审批通道时直接拒绝（fail closed）——不会因为 --yes 而自动放行。
   */
  async executeApproval(node: WorkflowNode, _ctx: WorkflowContext): Promise<boolean> {
    const request = this.options.requestApproval;
    if (!request) return false;
    return request(node);
  }

  /**
   * condition 节点：不支持。
   * 预检阶段已拒绝含 condition 节点的工作流；这里兜底抛出，
   * 避免未来有人绕过预检时静默走错分支。
   */
  async executeCondition(node: WorkflowNode, _ctx: WorkflowContext): Promise<string | null> {
    throw new Error(`不支持 condition 节点：${node.name}（${node.id}）`);
  }

  /** 定位节点对应的步骤并执行，把 StepExecResult 映射为 WorkflowNodeResult。 */
  private async runStep(node: WorkflowNode, ctx: WorkflowContext): Promise<WorkflowNodeResult> {
    const stepId = this.options.nodeToStepId.get(node.id);
    if (!stepId) {
      return {
        success: false,
        toolCallCount: 0,
        durationMs: 0,
        verificationPassed: false,
        failureReason: `节点 ${node.name}（${node.id}）没有对应的可执行步骤`,
      };
    }

    if (ctx.signal?.aborted) {
      return {
        success: false,
        toolCallCount: 0,
        durationMs: 0,
        verificationPassed: false,
        failureReason: '执行被取消',
      };
    }

    const execResult = await this.options.stepExecutor.executeStep(this.options.planId, stepId);
    this.options.onStepResult?.(execResult);

    const execution = execResult.execution_result;
    const completed = execResult.final_status === 'completed';
    return {
      success: completed,
      toolCallCount: execution?.toolCallCount ?? 0,
      ...(execution?.tokenUsage !== undefined ? { tokenUsage: execution.tokenUsage } : {}),
      // WorkflowRunner 会用自身计时覆盖 durationMs，这里给步骤实际耗时作为兜底
      durationMs: execResult.duration_ms,
      verificationPassed: execResult.verification_result?.passed ?? false,
      ...(completed ? {} : {
        failureReason: execResult.cancelled
          ? '执行被取消'
          : execResult.verification_result?.reason ?? execution?.failureReason ?? '步骤未通过验收',
      }),
      ...(execution?.summary !== undefined ? { summary: execution.summary } : {}),
    };
  }
}
