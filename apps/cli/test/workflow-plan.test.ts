/**
 * 工作流节点 → 计划步骤派生与执行前预检测试。
 *
 * 重点覆盖 fail closed 边界：永远无法验收的节点、无法安全执行的节点，
 * 必须在任何副作用发生前被拒绝。
 */
import { describe, expect, it } from 'vitest';
import { createWorkflowNode, type WorkflowDefinition } from '@forgex/workflows';
import { deriveWorkflowPlan, preflightWorkflow, toRunnerDefinition } from '../src/task-run/workflow-plan.js';
import { listWorkflows } from '../src/task-run/workflow-catalog.js';

const definition = (nodes: WorkflowDefinition['nodes']): WorkflowDefinition => ({
  id: 'test-workflow',
  name: 'Test Workflow',
  description: '测试用工作流',
  version: 1,
  nodes,
});

const taskNode = (overrides: Partial<Parameters<typeof createWorkflowNode>[0]> = {}) =>
  createWorkflowNode({
    name: 'Analyze',
    type: 'task',
    description: '分析代码',
    required_tools: ['read_file'],
    risk_level: 'read',
    ...overrides,
  });

describe('preflightWorkflow', () => {
  it('拒绝没有声明 required_tools 的节点：空工具集永远无法通过验收', () => {
    const node = taskNode({ name: 'Report', required_tools: [] });
    const errors = preflightWorkflow(definition([node]), { humanApprovalAvailable: true });
    expect(errors).toHaveLength(1);
    expect(errors[0]!.code).toBe('NODE_WITHOUT_TOOLS');
    expect(errors[0]!.message).toContain('Report');
    expect(errors[0]!.nodeId).toBe(node.id);
  });

  it('拒绝 condition 节点：不做猜分支的静默降级', () => {
    const errors = preflightWorkflow(
      definition([taskNode({ name: 'Branch', type: 'condition', condition: 'x > 1' })]),
      { humanApprovalAvailable: true },
    );
    expect(errors.map((error) => error.code)).toContain('CONDITION_NODE_UNSUPPORTED');
  });

  it('approval 节点在没有人工通道时拒绝，--yes 不能替代人工确认', () => {
    const workflow = definition([
      taskNode(),
      createWorkflowNode({ name: 'Approve', type: 'approval', description: '人工审批', risk_level: 'critical' }),
    ]);
    expect(preflightWorkflow(workflow, { humanApprovalAvailable: false }).map((e) => e.code))
      .toContain('APPROVAL_WITHOUT_HUMAN_CHANNEL');
    expect(preflightWorkflow(workflow, { humanApprovalAvailable: true })).toHaveLength(0);
  });

  it('默认视为没有人工审批通道（缺省 fail closed）', () => {
    const workflow = definition([
      createWorkflowNode({ name: 'Approve', type: 'approval', description: '人工审批' }),
    ]);
    expect(preflightWorkflow(workflow)).toHaveLength(1);
  });

  it('approval 节点不参与空工具集检查', () => {
    const workflow = definition([
      createWorkflowNode({ name: 'Approve', type: 'approval', description: '人工审批' }),
    ]);
    expect(preflightWorkflow(workflow, { humanApprovalAvailable: true })).toHaveLength(0);
  });

  it('空工作流被拒绝', () => {
    expect(preflightWorkflow(definition([]))[0]!.code).toBe('EMPTY_WORKFLOW');
  });

  it('合法工作流通过预检', () => {
    const errors = preflightWorkflow(definition([taskNode()]), { humanApprovalAvailable: true });
    expect(errors).toHaveLength(0);
  });

  it('拒绝声明了未注册工具的节点：模型看不到工具定义，必然无法验收', () => {
    const node = taskNode({ name: 'Collect', required_tools: ['read_file', 'ssh_inspect'] });
    const errors = preflightWorkflow(definition([node]), {
      humanApprovalAvailable: true,
      registeredTools: new Set(['read_file', 'git_diff']),
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]!.code).toBe('TOOL_NOT_REGISTERED');
    expect(errors[0]!.nodeId).toBe(node.id);
    expect(errors[0]!.message).toContain('ssh_inspect');
    // 已注册的工具不应出现在缺失列表里
    expect(errors[0]!.message).not.toContain('read_file');
  });

  it('工具全部已注册时通过预检', () => {
    const node = taskNode({ required_tools: ['read_file', 'grep_search'] });
    const errors = preflightWorkflow(definition([node]), {
      humanApprovalAvailable: true,
      registeredTools: new Set(['read_file', 'grep_search', 'git_diff']),
    });
    expect(errors).toHaveLength(0);
  });

  it('不传 registeredTools 时跳过工具注册检查（早期阶段拿不到注册表）', () => {
    const node = taskNode({ required_tools: ['ssh_inspect'] });
    expect(preflightWorkflow(definition([node]), { humanApprovalAvailable: true })).toHaveLength(0);
  });

  it('空工具集节点不再叠加工具注册检查', () => {
    const node = taskNode({ name: 'Report', required_tools: [] });
    const errors = preflightWorkflow(definition([node]), {
      humanApprovalAvailable: true,
      registeredTools: new Set(['read_file']),
    });
    expect(errors.map((error) => error.code)).toEqual(['NODE_WITHOUT_TOOLS']);
  });

  it('approval 节点不参与工具注册检查', () => {
    const workflow = definition([
      createWorkflowNode({ name: 'Approve', type: 'approval', description: '人工审批' }),
    ]);
    expect(preflightWorkflow(workflow, {
      humanApprovalAvailable: true,
      registeredTools: new Set(['read_file']),
    })).toHaveLength(0);
  });
});

describe('内置工作流定义', () => {
  it('全部内置工作流都能通过预检（没有空工具集节点）', () => {
    for (const workflow of listWorkflows()) {
      const errors = preflightWorkflow(workflow, { humanApprovalAvailable: true });
      expect(errors, `工作流 ${workflow.id} 预检失败：${errors.map((e) => e.message).join('; ')}`).toHaveLength(0);
    }
  });

  it('内置工作流声明的工具都在无条件注册的工具集合内', () => {
    // 这些工具由 createBuiltinTools 无条件注册；条件注册的工具（ssh_inspect、lsp、
    // dap_debug、browser_automation、code_session、delegate_task、memory_*、background_*）
    // 取决于配置，内置工作流不应依赖它们，否则默认配置下必然跑不通。
    const unconditional = new Set([
      'read_file', 'list_directory', 'grep_search', 'edit_file', 'edit_file_hashline', 'write_file',
      'git_status', 'git_diff', 'inspect_process', 'inspect_port', 'inspect_disk', 'inspect_memory',
      'read_logs', 'run_command', 'correlate_code_runtime', 'hybrid_search', 'web_search', 'github_query',
    ]);
    for (const workflow of listWorkflows()) {
      for (const node of workflow.nodes) {
        for (const tool of node.required_tools ?? []) {
          expect(unconditional.has(tool), `工作流 ${workflow.id} 的节点「${node.name}」依赖条件注册工具 ${tool}`).toBe(true);
        }
      }
    }
  });
});

describe('deriveWorkflowPlan', () => {
  it('节点 1:1 派生为步骤，step_id 复用节点 ID 便于审计对回', () => {
    const analyze = taskNode({ name: 'Analyze' });
    const implement = taskNode({
      name: 'Implement',
      description: '修改代码',
      dependencies: [analyze.id],
      required_tools: ['edit_file'],
      risk_level: 'modify',
    });
    const { steps, nodeToStepId } = deriveWorkflowPlan(definition([analyze, implement]));

    expect(steps).toHaveLength(2);
    expect(nodeToStepId.get(analyze.id)).toBe(analyze.id);
    expect(steps.map((step) => step.step_id)).toEqual([analyze.id, implement.id]);
    expect(steps[1]!.dependencies).toEqual([analyze.id]);
    expect(steps[0]!.description).toContain('Analyze');
  });

  it('风险等级取节点声明与工具推断中更严格者', () => {
    // 节点声明 read，但工具含 edit_file → 推断 modify，必须取更严格的 modify
    const node = taskNode({ required_tools: ['edit_file'], risk_level: 'read' });
    const { steps } = deriveWorkflowPlan(definition([node]));
    expect(steps[0]!.risk_level).toBe('modify');
  });

  it('含 run_command 的节点用 command_exit_zero 验证，其余用 auto', () => {
    const test = taskNode({ name: 'Test', required_tools: ['run_command'], risk_level: 'run' });
    const analyze = taskNode({ name: 'Analyze', required_tools: ['read_file'] });
    const { steps } = deriveWorkflowPlan(definition([analyze, test]));
    expect(steps.find((s) => s.step_id === test.id)!.verification.type).toBe('command_exit_zero');
    expect(steps.find((s) => s.step_id === analyze.id)!.verification.type).toBe('auto');
  });

  it('审批节点不进计划，依赖它的节点重映射到审批节点的前置可执行节点', () => {
    const packageNode = taskNode({ name: 'Package', required_tools: ['run_command'] });
    const approve = createWorkflowNode({
      name: 'Approve',
      type: 'approval',
      description: '人工审批',
      dependencies: [packageNode.id],
      risk_level: 'critical',
    });
    const deliver = taskNode({
      name: 'Deliver',
      description: '交付产物',
      dependencies: [approve.id],
      required_tools: ['read_file'],
    });

    const { steps, approvalNodeIds, nodeToStepId } = deriveWorkflowPlan(
      definition([packageNode, approve, deliver]),
    );

    expect(approvalNodeIds).toEqual([approve.id]);
    expect(nodeToStepId.has(approve.id)).toBe(false);
    expect(steps).toHaveLength(2);
    // deliver 依赖 approve（不可执行）→ 回溯到 package
    const deliverStep = steps.find((s) => s.step_id === deliver.id)!;
    expect(deliverStep.dependencies).toEqual([packageNode.id]);
  });

  it('保留节点声明的重试预算', () => {
    const node = taskNode({ max_attempts: 5 });
    expect(deriveWorkflowPlan(definition([node])).steps[0]!.max_attempts).toBe(5);
  });
});

describe('toRunnerDefinition', () => {
  it('禁用 WorkflowRunner 层的无条件重跑，重试只由 StepExecutor 决定', () => {
    const node = taskNode({ max_attempts: 3 });
    const runner = toRunnerDefinition(definition([node]));
    expect(runner.nodes[0]!.max_attempts).toBe(1);
    // 不修改原定义
    expect(node.max_attempts).toBe(3);
  });
});
