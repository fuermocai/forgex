import { stdin, stderr } from 'node:process';
import { ForgeError } from '@forgex/shared';
import { flagBool, flagString, type ParsedArgs } from '../args.js';
import type { VerificationConfig } from '../config/verification.js';
import { resolveExecutionRoute } from './execution-router.js';
import { configuredTest } from './plan-step-execution.js';
import { getWorkflow } from './workflow-catalog.js';
import { preflightWorkflow } from './workflow-plan.js';
import { emitText } from './run-report.js';

/** Resolve task flags and reject invalid workflows before creating execution state. */
export async function prepareRun(args: ParsedArgs, verification: VerificationConfig, hasHostApproval: boolean) {
  const resumeRunId = flagString(args.flags, 'resume');
  const prompt = (args.positionals.join(' ').trim() || (resumeRunId ? '' : await readStdin())).trim();
  if (!prompt && !resumeRunId) {
    throw new ForgeError('CONFIG_INVALID', '缺少任务内容：请传入 prompt 或通过标准输入提供');
  }
  const json = flagBool(args.flags, 'json');
  const autoApprove = flagBool(args.flags, 'yes');
  const planOnly = flagBool(args.flags, 'plan');
  const useWorktree = flagBool(args.flags, 'worktree');
  const workflowId = flagString(args.flags, 'workflow');
  const useRequirements = flagBool(args.flags, 'requirements');
  const requestedExecution = flagString(args.flags, 'execution');
  const specialMode = Boolean(resumeRunId || planOnly || workflowId || useRequirements);
  const configuredTests = verification.auto === false && verification.commands.some(c => c.name === 'tests');
  const route = resolveExecutionRoute(requestedExecution, specialMode, prompt, configuredTests);
  const executionPath = route.path;
  const explicitPlanTest=executionPath==='plan'&&!specialMode?configuredTest(verification):undefined;
  const requestedProfile = flagString(args.flags, 'context-profile') ?? 'standard';
  if (requestedProfile !== 'standard' && requestedProfile !== 'compact') throw new ForgeError('CONFIG_INVALID', '--context-profile must be standard or compact');
  const contextProfile: 'standard' | 'compact' = specialMode ? 'standard' : requestedProfile;
  if (requestedExecution === 'auto') emitText(stderr,json,`Auto route: ${executionPath}, reason: ${route.reason}, context: ${contextProfile}\n`);
  const workflow = workflowId ? getWorkflow(workflowId) : undefined;
  if (workflowId && !workflow) {
    throw new ForgeError('CONFIG_INVALID', `没有找到工作流 ${workflowId}；运行 forgex workflows 查看可用项`);
  }
  // 工作流节点现在就是执行步骤（不再是"规划参考"）。执行前先做 fail closed 预检：
  // 永远无法验收的节点、无法安全执行的节点，直接拒绝，不产生任何副作用。
  // 人工审批通道 = 交互式 readline（--json / 宿主审批钩子下都没有可提问的终端）。
  const humanApprovalAvailable = Boolean(stdin.isTTY) && !json && !hasHostApproval;
  const workflowPreflightErrors = workflow
    ? preflightWorkflow(workflow, { humanApprovalAvailable })
    : [];
  if (workflow && workflowPreflightErrors.length > 0) {
    throw new ForgeError(
      'CONFIG_INVALID',
      `工作流 ${workflow.id} 无法执行：\n${workflowPreflightErrors.map((error) => `  - ${error.message}`).join('\n')}`,
      { details: { workflowId: workflow.id, errors: workflowPreflightErrors } },
    );
  }
  if (resumeRunId && (useWorktree || planOnly || workflowId || useRequirements)) {
    throw new ForgeError('CONFIG_INVALID', '--resume 不能与 --worktree / --plan / --workflow / --requirements 组合：恢复任务沿用中断前的计划和记录');
  }
  return { resumeRunId, prompt, json, autoApprove, planOnly, useWorktree, workflowId, useRequirements, specialMode, configuredTests, route, executionPath, explicitPlanTest, contextProfile, workflow, humanApprovalAvailable };
}

async function readStdin(): Promise<string> {
  if (stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString('utf8');
}
