/**
 * 工作流节点 → 计划步骤的确定性派生与执行前预检。
 *
 * 背景（v0.5.x 语义缺口）：
 *   `forgex run --workflow <id>` 过去只是把节点拼成提示词交给计划生成器
 *   （"工作流参考（只作为相关阶段的规划提示）"），计划仍由模型自由生成，
 *   节点并不构成步骤——选了工作流却没执行工作流。
 *
 * 本模块的职责：
 *   1. 把 WorkflowDefinition 的节点 **1:1 确定性派生** 为 TaskStep，
 *      依赖、工具白名单、风险等级、重试预算全部来自节点定义，不经过模型；
 *   2. 在任何副作用发生前做 **fail closed 预检**，把"永远无法验收"或
 *      "无法安全执行"的工作流直接拒绝，而不是跑到一半才失败。
 *
 * 为什么派生后仍要交给 StepExecutor：
 *   工具白名单、步骤验证（verifyStep）、重试策略、预算账本、checkpoint
 *   都已经在 StepExecutor 里实现并经过验证。这里只做"节点 → 步骤"的映射，
 *   不建立第二套执行链路（AGENTS.md：避免重复执行链路）。
 *
 * 隔离语义提醒：工作流节点执行仍受既有策略、审批、工作区校验与沙箱约束，
 * 派生本身不授予任何额外权限。
 */
import type { RiskLevel, TaskStep } from '@forgex/core';
import { createStep } from '@forgex/core';
import type { WorkflowDefinition, WorkflowNode } from '@forgex/workflows';

/** 风险等级从严到宽的顺序；取"更严格者"时用下标比较。 */
const RISK_ORDER: readonly RiskLevel[] = ['read', 'modify', 'run', 'deploy', 'critical'];

function stricterRisk(a: RiskLevel, b: RiskLevel): RiskLevel {
  return RISK_ORDER.indexOf(a) >= RISK_ORDER.indexOf(b) ? a : b;
}

/**
 * 按工具名推断风险等级（与 TaskPlanGenerator.inferRisk 同口径）。
 * 节点定义里的 risk_level 是人工维护的，但仍然与推断结果取更严格者：
 * 宁可多要审批，也不要因为定义写松了而少一道门。
 */
function inferRisk(tools: readonly string[]): RiskLevel {
  const set = new Set(tools);
  if (set.has('write_file') || set.has('delete_file') || set.has('edit_file')) return 'modify';
  if (set.has('run_command')) return 'run';
  return 'read';
}

export interface WorkflowPreflightOptions {
  /**
   * 是否存在可用的**人工**审批通道（交互式终端或宿主提供的审批钩子）。
   * 缺省视为没有——approval 节点一律要求人工确认，没有通道就拒绝执行。
   */
  humanApprovalAvailable?: boolean;
  /**
   * 运行时**实际注册**的工具名。传入后会校验节点声明的每个工具是否真的可用。
   * 不传则跳过这项检查（仅用于拿不到注册表的早期阶段）。
   */
  registeredTools?: ReadonlySet<string>;
}

export interface WorkflowPreflightError {
  /** 稳定错误码，便于上层分支与测试断言 */
  code:
    | 'NODE_WITHOUT_TOOLS'
    | 'TOOL_NOT_REGISTERED'
    | 'CONDITION_NODE_UNSUPPORTED'
    | 'APPROVAL_WITHOUT_HUMAN_CHANNEL'
    | 'EMPTY_WORKFLOW';
  /** 人类可读的说明，必须点明是哪个节点、为什么不能执行 */
  message: string;
  nodeId?: string;
}

/**
 * 执行前预检：只收集问题，不抛异常——调用方决定如何拒绝。
 *
 * 四条 fail closed 规则：
 *   1. required_tools 为空的节点：StepExecutor 对空工具集是 fail closed
 *      （allowedTools 传空 Set），而步骤验收要求最后一条工具结果成功作为
 *      证据——这类节点 **永远无法通过验收**，跑到它才失败既浪费预算又可能
 *      已产生副作用。
 *   2. 声明了未注册工具的节点：AgentLoop 会把不在注册表里的工具从模型可见的
 *      定义中过滤掉（agent-loop.ts 按 allowedTools ∩ registry 过滤 specs），
 *      模型看不到该工具就拿不到证据，同样必然验收失败。工具是条件注册的
 *      （ssh_inspect / lsp / dap_debug / browser_automation / code_session /
 *      delegate_task / memory_* / background_* 取决于配置），所以必须用运行时
 *      实际注册表核对，不能只信定义。
 *   3. condition 节点：本模块不实现分支语义（WorkflowRunner 的
 *      executeCondition 由调用方定义），内置工作流也未使用；遇到就拒绝，
 *      不做"猜一个分支"的静默降级。
 *   4. approval 节点：必须有人工审批通道。--yes 属于"自动批准工具调用"，
 *      不等于人工确认了 critical 级工作流节点，因此不能替代人工审批。
 */
export function preflightWorkflow(
  def: WorkflowDefinition,
  options: WorkflowPreflightOptions = {},
): WorkflowPreflightError[] {
  const errors: WorkflowPreflightError[] = [];

  if (def.nodes.length === 0) {
    errors.push({ code: 'EMPTY_WORKFLOW', message: `工作流 ${def.id} 没有任何节点，无法执行` });
    return errors;
  }

  for (const node of def.nodes) {
    if (node.type === 'condition') {
      errors.push({
        code: 'CONDITION_NODE_UNSUPPORTED',
        nodeId: node.id,
        message: `工作流 ${def.id} 的节点「${node.name}」是 condition 节点，当前执行链路不支持条件分支；请改用不含 condition 节点的工作流`,
      });
      continue;
    }

    if (node.type === 'approval' && options.humanApprovalAvailable !== true) {
      errors.push({
        code: 'APPROVAL_WITHOUT_HUMAN_CHANNEL',
        nodeId: node.id,
        message: `工作流 ${def.id} 的节点「${node.name}」需要人工审批，但当前没有可用的交互式审批通道；请在交互式终端运行（--yes 不能替代人工确认）`,
      });
      continue;
    }

    // approval 节点由 NodeExecutor 直接处理审批，不作为可执行步骤，
    // 因此不参与"空工具集"检查。
    if (node.type !== 'approval' && (node.required_tools?.length ?? 0) === 0) {
      errors.push({
        code: 'NODE_WITHOUT_TOOLS',
        nodeId: node.id,
        message: `工作流 ${def.id} 的节点「${node.name}」没有声明 required_tools：步骤执行器对空工具集是 fail closed，且步骤验证要求有成功的工具结果作为证据，该节点永远无法通过验收；请先在该节点上声明所需工具`,
      });
      continue;
    }

    // 声明了但运行时没注册的工具：模型看不到它的定义，拿不到验收证据。
    // 只在拿到实际注册表时才检查（registeredTools 未传则跳过）。
    if (node.type !== 'approval' && options.registeredTools) {
      const missing = (node.required_tools ?? []).filter((tool) => !options.registeredTools!.has(tool));
      if (missing.length > 0) {
        errors.push({
          code: 'TOOL_NOT_REGISTERED',
          nodeId: node.id,
          message: `工作流 ${def.id} 的节点「${node.name}」声明了当前运行时未注册的工具：${missing.join(', ')}；这些工具取决于配置（如 remoteHosts、languageServers、debugAdapters、browserAutomation、codeExecution、memory、后台任务），未注册时模型看不到工具定义，该节点必然无法通过验收`,
        });
      }
    }
  }

  return errors;
}

export interface DerivedWorkflowPlan {
  /** 可执行节点派生出的步骤（approval / condition 节点不在其中） */
  steps: TaskStep[];
  /** 节点 ID → step_id，供 NodeExecutor 定位要执行的步骤 */
  nodeToStepId: Map<string, string>;
  /** 审批节点 ID 列表（由 NodeExecutor 处理人工审批，不进计划） */
  approvalNodeIds: string[];
}

/**
 * 把节点 1:1 派生为计划步骤。
 *
 * 映射规则：
 *   - step_id 直接复用 node.id，便于审计与恢复时把步骤对回节点；
 *   - dependencies 只保留**可执行节点**之间的依赖。审批节点不在计划里，
 *     依赖它的节点会重映射到该审批节点的前置可执行节点——真正的先后约束
 *     仍由 WorkflowRunner 按原始节点依赖强制（审批不过，下游不会启动）；
 *   - verification：含 run_command 的节点用 command_exit_zero（要求退出码为 0
 *     的命令证据），其余用 auto（要求有成功的工具结果证据）。两者都只认
 *     外部证据，不认模型自述；
 *   - max_attempts 取节点定义（缺省 2），重试仍由 StepExecutor 的保守策略决定。
 *
 * 调用前必须先通过 preflightWorkflow。
 */
export function deriveWorkflowPlan(def: WorkflowDefinition): DerivedWorkflowPlan {
  const executable = def.nodes.filter((node) => node.type !== 'approval' && node.type !== 'condition');
  const executableIds = new Set(executable.map((node) => node.id));
  const byId = new Map(def.nodes.map((node) => [node.id, node]));

  /** 把依赖沿非可执行节点向前回溯，直到落在可执行节点上。 */
  const resolveDependencies = (node: WorkflowNode): string[] => {
    const resolved = new Set<string>();
    const visit = (nodeId: string): void => {
      const dependency = byId.get(nodeId);
      if (!dependency) return;
      if (executableIds.has(dependency.id)) {
        resolved.add(dependency.id);
        return;
      }
      // 非可执行节点（approval）：继续向前找它的前置可执行节点
      for (const upstream of dependency.dependencies) visit(upstream);
    };
    for (const dep of node.dependencies) visit(dep);
    return [...resolved];
  };

  const nodeToStepId = new Map<string, string>();
  const steps: TaskStep[] = [];

  for (const node of executable) {
    const requiredTools = node.required_tools ?? [];
    const declaredRisk: RiskLevel = node.risk_level ?? 'read';
    const risk = stricterRisk(declaredRisk, inferRisk(requiredTools));

    const verification: TaskStep['verification'] = requiredTools.includes('run_command')
      ? { type: 'command_exit_zero' }
      : { type: 'auto' };

    const step = createStep({
      task_id: node.id,
      description: `【${node.name}】${node.description}`,
      dependencies: resolveDependencies(node),
      required_tools: [...requiredTools],
      risk_level: risk,
      ...(node.max_attempts !== undefined ? { max_attempts: node.max_attempts } : {}),
      verification,
    });
    // 复用节点 ID 作为 step_id：审计、恢复与报告都能直接对回工作流节点
    step.step_id = node.id;
    nodeToStepId.set(node.id, node.id);
    steps.push(step);
  }

  return {
    steps,
    nodeToStepId,
    approvalNodeIds: def.nodes.filter((node) => node.type === 'approval').map((node) => node.id),
  };
}

/**
 * 构造传给 WorkflowRunner 的定义副本。
 *
 * 把节点 max_attempts 固定为 1：**禁止 WorkflowRunner 层的无条件重跑**。
 * 节点失败后的重试完全交给 StepExecutor——它只在"明确可重试的瞬时失败
 * 且本轮没有任何工具调用/结果"时才重放，避免把写入、命令等副作用执行两遍。
 * 保留原定义的重试预算会让同一节点最多被跑 (1 + runner 重试) × step 重试 次。
 */
export function toRunnerDefinition(def: WorkflowDefinition): WorkflowDefinition {
  return {
    ...def,
    nodes: def.nodes.map((node) => ({ ...node, max_attempts: 1 })),
  };
}
