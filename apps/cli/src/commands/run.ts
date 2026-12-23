/**
 * forgex run：编码任务端到端验收闭环（v0.5.0 重写，v0.5.6 增加可审阅 worktree）。
 *
 * 状态机：
 *   ┌──────────┐  generate  ┌─────────────┐  valid? ┌────────────┐
 *   │ 用户请求  │───────────→│  TaskPlan    │────────→│  继续执行   │
 *   └──────────┘             │  (LLM+校验)  │         │ --plan?     │
 *                            └─────────────┘         │ 仅展示 退出  │
 *                                                    └────────────┘
 *                                                          │ 确认
 *                                                          ↓
 *                                              ┌──────────────────────┐
 *                                              │ --worktree?          │
 *                                              │  干净性检查 → 建 worktree │
 *                                              │  失败即终止（不回退）    │
 *                                              └──────────┬───────────┘
 *                                                          ↓
 *                                                    ┌────────────┐
 *                                                    │ TaskPlanner│ runSingle()
 *                                                    │ StepExec   │ → 每步 auto verify
 *                                                    │ TaskVerify │
 *                                                    └─────┬──────┘
 *                                                          ↓
 *                                                    ┌────────────┐
 *                                                    │ QualityGate│ 在生效工作区里跑
 *                                                    │ test/tsc/build
 *                                                    └─────┬──────┘
 *                                                          ↓
 *                                                    ┌────────────┐
 *                                                    │持久化 + 输出│
 *                                                    │ exit_code： 0 仅当
 *                                                    │ completed + passed
 *                                                    └────────────┘
 *
 * 隔离语义（v0.5.6）：
 *   - 默认仍在**原地**执行，行为不变；`--worktree` 是显式 opt-in；
 *   - worktree 只隔离**工作区与改动**，不是 OS 沙箱（无 namespace/网络/进程隔离）；
 *   - 任务结束**不**自动合并、**不**复制回原工作区、**不**自动删除 worktree；
 *     审阅用 `forgex task diff <runId>`，清理用 `forgex task clean <runId>`。
 *
 * 退出码：
 *   0  completed — 计划全过 + 质量门禁 passed
 *   1  failed / blocked / unverified / aborted（含 worktree 创建失败）
 *   2  invalid_plan — 计划校验失败
 */
import { createInterface } from 'node:readline/promises';
import { stdin, stdout, stderr } from 'node:process';
import { ForgeError, JsonlEventStore, createLogger, type FileChangePreview, type Logger } from '@forgex/shared';
import { watchTaskFileChanges } from '../ui/file-changes.js';
import { createProvider } from '@forgex/models';
import { RequirementTraceStore } from '@forgex/requirement-engine';
import { BudgetLedger, hasSafeLocalEditEvidence, safeStopForVerification, PlanManager, StepExecutor, TaskPlanner, type CheckpointRecord, type PlanManagerOptions, type StepExecResult, type TaskPlan } from '@forgex/core';
import type { ApprovalHandler } from '@forgex/security';
import { flagBool, flagString, type ParsedArgs } from '../args.js';
import { loadConfig } from '../config/load-config.js';
import { modelSetupHint } from '../config/setup-hint.js';
import { createRuntime, type CreateRuntimeOptions, type ForgeRuntime } from '../runtime/create-runtime.js';
import { createChatGptAccessTokenProvider } from '../runtime/chatgpt-auth.js';
import { TaskPlanGenerator, TaskPlanGeneratorError } from '../task-run/task-plan-generator.js';
import { createFastStep, createRepairStep, REPAIR_TOOLS, resolveExecutionRoute } from '../task-run/execution-router.js';
import { configuredTest, isScopedCodingPlan, isLocalCodingPlan, isLocalSourceStep, buildScopedStepContext, executeConfiguredTestStep, scopedAdmissionReserve, scopedInitialSource, canCheckpointSource } from '../task-run/plan-step-execution.js';
import { getWorkflow } from '../task-run/workflow-catalog.js';
import { deriveWorkflowPlan, preflightWorkflow, toRunnerDefinition } from '../task-run/workflow-plan.js';
import { WorkflowNodeExecutor } from '../task-run/workflow-node-executor.js';
import { WorkflowCheckpoint, WorkflowRunner } from '@forgex/workflows';
import { createRequirementReport, type RequirementReport } from '../task-run/requirement-report.js';
import { ProductionQualityGate, type QGResult } from '../task-run/production-quality-gate.js';
import { assessGateRepair, buildGateRepairPrompt, type GateRepairSummary } from '../task-run/gate-repair.js';
import { TaskRunStore, type TaskRunStatus } from '../task-run/task-run-store.js';
import { analyzeTaskRun, assertResumable, verifyWorktreeForResume } from '../task-run/recovery.js';
import { UnifiedHarness, type HarnessEvent, type HarnessSnapshot } from '../task-run/unified-harness.js';
import {
  assertCleanRepo,
  createReviewWorktree,
  type RepoState,
  type ReviewWorktreeRecord,
} from '../task-run/review-worktree.js';

/**
 * 未配置 taskBudget 时的等效"无预算"上限。任务模式仍需一个 ledger
 * 用于持久化用量与恢复，因此用安全整数上限代替关闭。
 */
const UNLIMITED_TASK_BUDGET = {
  maxDurationMs: Number.MAX_SAFE_INTEGER,
  maxTokens: Number.MAX_SAFE_INTEGER,
  maxToolCalls: Number.MAX_SAFE_INTEGER,
  maxIterations: Number.MAX_SAFE_INTEGER,
  maxConcurrentWorkers: 32,
  maxTotalWorkers: Number.MAX_SAFE_INTEGER,
} as const;

export interface RunCommandHost {
  /** Reuse a runtime owned by an embedding application such as the desktop shell. */
  runtime?: ForgeRuntime;
  /** Build a runtime when task isolation changes the configured workspace. */
  runtimeFactory?: (options: CreateRuntimeOptions) => ForgeRuntime;
  /** Host cancellation signal. CLI invocations continue to use process signals. */
  signal?: AbortSignal;
  /** Require an explicit UI decision before starting a newly generated plan. */
  approvePlan?: (plan: TaskPlan, requirements?: RequirementReport) => boolean | Promise<boolean>;
  onPlan?: (plan: TaskPlan, requirements?: RequirementReport) => void;
  onRunCreated?: (runId: string) => void;
  onFileChanges?: (changes: FileChangePreview[]) => void;
  onStepResult?: (result: StepExecResult) => void;
  onHarnessEvent?: (event: HarnessEvent) => void;
}

export async function runCommand(args: ParsedArgs, options: { cwd: string } & RunCommandHost): Promise<number> {
  const loaded = loadConfig({
    cwd: options.cwd,
    ...(flagString(args.flags, 'config') ? { configPath: flagString(args.flags, 'config')! } : {}),
    ...(flagString(args.flags, 'mode') ? { permissionMode: flagString(args.flags, 'mode')! } : {}),
  });
  if (!loaded.modelConfigured) {
    throw new ForgeError('CONFIG_INVALID', modelSetupHint({ interactive: false }));
  }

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
  const configuredTests = loaded.config.verification.auto === false && loaded.config.verification.commands.some(c => c.name === 'tests');
  const route = resolveExecutionRoute(requestedExecution, specialMode, prompt, configuredTests);
  const executionPath = route.path;
  const explicitPlanTest=executionPath==='plan'&&!specialMode?configuredTest(loaded.config.verification):undefined;
  const requestedProfile = flagString(args.flags, 'context-profile') ?? 'standard';
  if (requestedProfile !== 'standard' && requestedProfile !== 'compact') throw new ForgeError('CONFIG_INVALID', '--context-profile must be standard or compact');
  const contextProfile = specialMode ? 'standard' : requestedProfile;
  if (requestedExecution === 'auto') emitText(stderr,json,`Auto route: ${executionPath}, reason: ${route.reason}, context: ${contextProfile}\n`);
  const workflow = workflowId ? getWorkflow(workflowId) : undefined;
  if (workflowId && !workflow) {
    throw new ForgeError('CONFIG_INVALID', `没有找到工作流 ${workflowId}；运行 forgex workflows 查看可用项`);
  }
  // 工作流节点现在就是执行步骤（不再是"规划参考"）。执行前先做 fail closed 预检：
  // 永远无法验收的节点、无法安全执行的节点，直接拒绝，不产生任何副作用。
  // 人工审批通道 = 交互式 readline（--json / 宿主审批钩子下都没有可提问的终端）。
  const humanApprovalAvailable = Boolean(stdin.isTTY) && !json && !options.approvePlan;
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
  const interactive = Boolean(stdin.isTTY) && !json && !options.approvePlan;
  const rl = interactive ? createInterface({ input: stdin, output: stderr, terminal: true }) : null;

  let approvalHandler: ApprovalHandler | undefined;
  if (autoApprove) {
    approvalHandler = () => true;
  } else if (rl) {
    approvalHandler = async (request) => {
      const preview = request.preview ? `\n  ${request.preview}` : '';
      const answer = await rl.question(`\n[审批] ${request.tool}: ${request.reason}${preview}\n批准执行？(y/N) `);
      return /^y(es)?$/i.test(answer.trim());
    };
  }

  // --plan 不得创建目录或文件；其它运行的会话、任务和审计事件共用事件日志。
  const taskDbPath = planOnly ? ':memory:' : loaded.config.session.dbPath;
  const store = new TaskRunStore(taskDbPath);
  const logger: Logger = createLogger({ level: 'error' });
  const configuredWorkspace = loaded.config.security.workspaceRoots[0] ?? options.cwd;

  // [P4] SIGINT/SIGTERM 中断处理：收到后持久化状态，阻止自动续跑
  let aborted = false;
  let abortReason = '';
  let runId: string | undefined;
  let runtime: ForgeRuntime | undefined;
  let stopFileChanges: (() => void) | undefined;
  let worktree: ReviewWorktreeRecord | undefined;
  const taskStartedAt = Date.now();
  let priorDurationMs = 0;
  let taskMetrics = { toolCalls: 0, modelCalls: 0, totalTokens: 0 };
  // Numeric response telemetry only; not a transcript. Bounded and scoped to this invocation.
  const modelUsageTrace: Array<{ phase: string; promptTokens: number; completionTokens: number; totalTokens: number; cachedPromptTokens?: number; cacheCreationPromptTokens?: number; durationMs: number; requestContext?: import('@forgex/shared').RequestTokenBreakdown }> = [];
  const convergenceTrace: import('@forgex/shared').ConvergenceRecord[] = [];
  let stopModelUsage: (() => void) | undefined;
  const recordUsage = (phase: string, usage: Omit<(typeof modelUsageTrace)[number], 'phase'>): void => {
    if (modelUsageTrace.length < 1000) modelUsageTrace.push({ phase, ...usage });
  };
  let requirementReport: RequirementReport | undefined;
  let requirementTraceId: string | undefined;
  const updateRequirementTrace = (status: 'in-progress' | 'implemented' | 'abandoned'): void => {
    if (!requirementTraceId) return;
    new RequirementTraceStore(new JsonlEventStore(taskDbPath)).updateStatus(requirementTraceId, status);
  };
  const abort = new AbortController();

  const interrupt = (signal: string) => {
    aborted = true;
    abortReason = signal === 'SIGINT' ? '用户中断' : signal === 'HOST' ? '宿主应用取消任务' : '进程终止请求';
    if (!abort.signal.aborted) abort.abort(new Error(abortReason));
    // 如果已经有 runId，立即写状态（即使 run.ts 还没走到 try 里的 createRun）
    // 也能保证不会有 planned 状态的幽灵记录
    if (runId) {
      try { store.updateRun(runId, { status: 'aborted', final_message: abortReason }); } catch { /* store 可能还没准备好 */ }
    }
  };
  const onSigint = () => interrupt('SIGINT');
  const onSigterm = () => interrupt('SIGTERM');
  const onHostAbort = () => interrupt('HOST');
  if (options.signal) {
    if (options.signal.aborted) onHostAbort();
    else options.signal.addEventListener('abort', onHostAbort, { once: true });
  } else {
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
  }
  let ownsRuntime = false;

  try {
    // ==============================================================
    // [0] --worktree 预检：仓库必须干净，否则立刻拒绝（在花模型调用之前）
    // ==============================================================
    let repoState: RepoState | undefined;
    if (useWorktree && !planOnly) {
      try {
        repoState = await assertCleanRepo(options.cwd);
        if (abort.signal.aborted) throw abort.signal.reason;
      } catch (err) {
        if (aborted) throw err;
        const message = err instanceof Error ? err.message : String(err);
        // 拒绝也要留痕：用户事后能查到"为什么这次没建 worktree"
        const refusedRunId = store.createRun({
          user_prompt: prompt,
          workspace: options.cwd,
          model: loaded.config.model.model,
          isolation: 'worktree',
        });
        options.onRunCreated?.(refusedRunId);
        store.updateRun(refusedRunId, { status: 'failed', exit_code: 1, final_message: message });
        emitResult({ runId: refusedRunId, worktreeError: message, isolation: 'worktree' }, json, 'failed', 1);
        return 1;
      }
    }

    // ==============================================================
    // [R] 恢复预检（--resume <runId>）：先做安全诊断，全部通过才重建执行环境。
    //     任何一步不通过都 fail closed：不重建 worktree、不猜测产物位置、不删除任何东西。
    // ==============================================================
    let resumed: { record: CheckpointRecord; summary: NonNullable<ReturnType<TaskRunStore['getRunSummary']>> } | undefined;
    if (resumeRunId) {
      runId = resumeRunId;
      const summary = store.getRunSummary(resumeRunId);
      if (!summary) {
        emitResult({ runId: resumeRunId, resumeError: `任务不存在: ${resumeRunId}` }, json, 'failed', 2);
        return 2;
      }
      priorDurationMs = summary.durationMs ?? 0;
      taskMetrics = {
        toolCalls: summary.toolCalls,
        modelCalls: summary.modelCalls,
        totalTokens: summary.totalTokens,
      };
      try {
        store.markMetricsPartial(resumeRunId);
        // A hard stop can land after the checkpoint records a step result but before
        // its task-store transaction. Reconcile those durable results before recovery
        // analysis, so completed work and its metrics are not lost or replayed.
        const runRecord = store.getRun(resumeRunId);
        const checkpointPlanId = typeof runRecord?.plan_id === 'string' ? runRecord.plan_id : undefined;
        const checkpoint = checkpointPlanId ? store.loadCheckpoint(checkpointPlanId) : null;
        if (checkpoint) {
          const persistedSteps = new Set(store.listStepResults(resumeRunId).map((step) => step.step_id));
          for (const step of checkpoint.plan.steps) {
            if (
              persistedSteps.has(step.step_id)
              || !step.result
              || (step.status !== 'completed' && step.status !== 'failed' && step.status !== 'cancelled')
            ) continue;
            const result = step.result;
            const metrics = {
              toolCalls: result.toolCallCount ?? 0,
              modelCalls: result.modelCallCount ?? 0,
              totalTokens: result.tokenUsage ?? 0,
            };
            store.recordStepExecution(resumeRunId, {
              step_id: step.step_id,
              final_status: step.status,
              attempts_used: step.attempts,
              duration_ms: result.durationMs,
              verification_passed: step.status === 'completed',
              verification_reason: step.status === 'completed' ? undefined : result.failureReason,
              tool_call_count: metrics.toolCalls,
              failure_reason: result.failureReason,
              evidence_count: step.evidence_refs.length,
              summary: result.summary,
            }, metrics);
            persistedSteps.add(step.step_id);
            taskMetrics.toolCalls += metrics.toolCalls;
            taskMetrics.modelCalls += metrics.modelCalls;
            taskMetrics.totalTokens += metrics.totalTokens;
          }
        }
        const record = await assertResumable(store, resumeRunId);
        if (summary.isolation === 'worktree') {
          // worktree 必须原样还在、归属核对通过；缺失/换根/改名 → 拒绝，不重建不删除
          await verifyWorktreeForResume(summary);
          worktree = {
            runId: resumeRunId,
            repoRoot: summary.workspace,
            root: summary.worktreeRoot!,
            path: summary.worktreePath!,
            branch: summary.worktreeBranch!,
            baseCommit: summary.baseCommit!,
          };
          loaded.config.security.workspaceRoots = [worktree.path];
          loaded.config.security.writableRoots = [worktree.path];
        }
        resumed = { record, summary };
      } catch (err) {
        if (aborted) throw err;
        const message = err instanceof Error ? err.message : String(err);
        const analysis = await analyzeTaskRun(store, resumeRunId).catch((e) => ({
          message: `诊断本身失败: ${e instanceof Error ? e.message : String(e)}`,
        }));
        store.updateRun(resumeRunId, { status: 'blocked', final_message: `恢复被拒绝：${message}` });
        emitResult({ runId: resumeRunId, resumeError: message, analysis }, json, 'failed', 2);
        emitText(stderr, json, `\n✗ 恢复被拒绝：${message}\n`);
        return 2;
      }
    }

    // 计划快照从第一步起就落盘：每个步骤状态变化都会自动写 checkpoint（含 running 态），
    // 进程中断后 recovery 层才能可靠判断"停在哪、哪些可以自动继续"。
    const planManager = new PlanManager({ checkpoint: store.createCheckpointManager() } satisfies PlanManagerOptions);

    // ==============================================================
    // [1] 生成计划
    //     - --workflow：节点确定性派生为步骤（不调用模型，节点即步骤）
    //     - 否则：模型直连生成（不传 tools，模型看不到任何工具定义）
    // ==============================================================
    let plan: TaskPlan;
    let derivedWorkflow: ReturnType<typeof deriveWorkflowPlan> | undefined;
    if (resumed) {
      emitText(stderr, json, `\n🔁 恢复任务 ${resumed.summary.runId}（快照时间 ${resumed.record.snapshot_at}）\n`);
      plan = planManager.restoreFromCheckpoint(resumed.record);
    } else if (workflow) {
      // 节点 → 步骤：依赖、工具白名单、风险等级、验证类型全部来自节点定义。
      // PlanManager 仍会做自环 / 悬空依赖 / 环检测，定义有问题就在这里失败关闭。
      derivedWorkflow = deriveWorkflowPlan(workflow);
      plan = planManager.createPlan({
        user_request: prompt,
        steps: derivedWorkflow.steps,
        metadata: {
          generated_at: new Date().toISOString(),
          workflow_id: workflow.id,
          workflow_version: workflow.version,
        },
      });
      emitText(stderr, json, `\n🧭 工作流 ${workflow.id}：${plan.steps.length} 个节点将按依赖顺序执行\n`);
    } else if (executionPath === 'fast' || executionPath === 'repair') {
      plan = planManager.createPlan({ user_request: prompt, steps: [executionPath==='repair'?createRepairStep(prompt):createFastStep(prompt)], metadata: { execution_path: executionPath, context_profile: contextProfile, generated_at: new Date().toISOString() } });
      emitText(stderr, json, executionPath==='repair'?'Repair Path：源码修改 → 确定性测试 → 最多一次失败修复\n':'⚡ Fast Path：单步执行，保留工具策略和质量门禁\n');
    } else {
      emitText(stderr, json, '🔎 正在让模型拆解任务...\n');
      // [P1 加固] 用 provider 直连模型生成计划，完全绕开 AgentLoop 和 ToolDispatcher
      const generator = new TaskPlanGenerator(createProvider(loaded.config.model, {
        logger,
        ...(loaded.config.model.protocol === 'openai-responses'
          ? { getAccessToken: createChatGptAccessTokenProvider(loaded.chatgptAuthPath) }
          : {}),
      }), planManager);

      try {
        const { plan: generatedPlan, adjustments } = await generator.generate(prompt, {
          signal: abort.signal,
          ...(explicitPlanTest?{configuredTest:explicitPlanTest}:{}),
          onResponse: ({ totalTokens, usage, durationMs }) => {
            taskMetrics.modelCalls += 1;
            taskMetrics.totalTokens += totalTokens;
            recordUsage('planner', { ...usage, durationMs });
          },
        });
        if (abort.signal.aborted) throw abort.signal.reason;
        plan = generatedPlan;
        if (!json && adjustments.length > 0) {
          emitText(stderr, false, `\n⚠️  已自动调整 ${adjustments.length} 个步骤的 risk_level（不信任模型的风险评估）\n`);
        }
      } catch (err) {
        if (aborted) throw err;
        // 计划生成失败（解析/校验） → 标记 invalid_plan
        if (err instanceof TaskPlanGeneratorError) {
          if (planOnly) {
            emitResult({ planError: err.message }, json, 'invalid_plan', 2);
            return 2;
          }
          runId = store.createRun({
            user_prompt: prompt,
            workspace: repoState?.repoRoot ?? configuredWorkspace,
            model: loaded.config.model.model,
            ...(useWorktree ? { isolation: 'worktree' as const } : {}),
          });
          options.onRunCreated?.(runId);
          // 立即更新为 invalid_plan，不让它停在 planned
          store.updateRun(runId, { status: 'invalid_plan', final_message: err.message, exit_code: 2, duration_ms: Date.now() - taskStartedAt, model_calls: taskMetrics.modelCalls, total_tokens: taskMetrics.totalTokens, tool_calls: 0 });
          emitResult({ runId, planError: err.message, planErrorCode: err.code }, json, 'invalid_plan', 2);
          return 2;
        }
        throw err;
      }
    }

    // ==============================================================
    // [2] 展示计划 / 确认
    // ==============================================================
    emitText(stderr, json, `\n📋 ${resumed ? '已恢复计划' : '计划已生成'}：${plan.steps.length} 个步骤\n\n`);
    for (let i = 0; i < plan.steps.length; i++) {
      const s = plan.steps[i]!;
      const deps = s.dependencies.length > 0 ? ` [← ${s.dependencies.join(', ')}]` : '';
      emitText(stderr, json, `  ${i + 1}. [${s.status}] ${s.description}${deps} (risk=${s.risk_level})\n`);
    }
    if (useRequirements) {
      requirementReport = createRequirementReport(prompt, plan);
      emitText(stderr, json, `\n需求验收草案（${requirementReport.requirement.acceptanceCriteria.length} 项，均待用户确认）：\n`);
      for (const [index, criterion] of requirementReport.requirement.acceptanceCriteria.entries()) {
        emitText(stderr, json, `  ${index + 1}. ${criterion.description} [${criterion.verificationMethod}]\n`);
      }
      emitText(stderr, json, `  就绪分析：${requirementReport.analysis.ready ? 'ready' : requirementReport.analysis.reasons.join('；')}\n`);
    }
    options.onPlan?.(plan, requirementReport);

    if (planOnly) {
      // --plan 只读：不建 worktree（没有产物需要审阅）
      emitText(stderr, json, `\n✓ 计划生成完毕（--plan 模式：不执行任何写操作）\n`);
      emitResult({ plan, ...(workflow ? { workflowId: workflow.id } : {}), ...(requirementReport ? { requirementReport } : {}) }, json, 'planned', 0);
      return 0;
    }

    if (useWorktree && !resumed) {
      emitText(
        stderr,
        json,
        `\n🌿 --worktree：将在 ${loaded.config.worktree.root} 下创建独立工作树与分支`
          + `（只隔离工作区与改动，不是 OS 沙箱）\n`,
      );
    }
    if (resumed && worktree) {
      emitText(
        stderr,
        json,
        `\n🌿 沿用已有隔离 worktree（不重建、不移动）\n   路径: ${worktree.path}\n   分支: ${worktree.branch}\n`,
      );
    }

    if (abort.signal.aborted) throw abort.signal.reason;

    // 交互式确认：恢复是显式命令（task resume / --resume），已视为用户同意继续
    if (!resumed) {
      let userConfirmed = autoApprove;
      if (options.approvePlan && !autoApprove) {
        userConfirmed = await options.approvePlan(plan, requirementReport);
      } else if (rl && !autoApprove) {
        emitText(stderr, false, '\n开始执行以上计划？(y/N) ');
        const answer = (await rl.question('')).trim();
        userConfirmed = /^y(es)?$/i.test(answer);
        if (!userConfirmed) {
          emitText(stderr, false, '\n已取消\n');
          emitResult({ plan, cancellationReason: '用户拒绝计划执行' }, json, 'aborted', 1);
          return 1;
        }
      }
      if (abort.signal.aborted) throw abort.signal.reason;
      if (options.approvePlan && !userConfirmed) {
        emitText(stderr, json, '\n计划未获批准，任务未执行。\n');
        emitResult({ plan, cancellationReason: '用户拒绝计划执行' }, json, 'aborted', 1);
        return 1;
      }
      const hasApprovalGates = loaded.config.security.requireApprovalForWrite
        || loaded.config.security.requireApprovalForExecute;
      if (!autoApprove && !rl && !options.approvePlan && !hasApprovalGates) {
        const reason = '非交互模式下必须显式传入 --yes 才能执行计划；当前策略未设置写入或执行审批门槛';
        emitText(stderr, json, `\n⛔ ${reason}\n`);
        emitResult({ plan, cancellationReason: reason }, json, 'aborted', 1);
        return 1;
      }
    }

    // ==============================================================
    // [3] 持久化 task run，并按需建立隔离工作区
    // ==============================================================
    if (!resumed) {
      if (abort.signal.aborted) throw abort.signal.reason;
      runId = store.createRun({
        user_prompt: prompt,
        plan_id: plan.plan_id,
        workspace: repoState?.repoRoot ?? configuredWorkspace,
        model: loaded.config.model.model,
        ...(useWorktree ? { isolation: 'worktree' as const } : {}),
        metrics: taskMetrics,
      });
      options.onRunCreated?.(runId);

      if (requirementReport) {
        const traceStore = new RequirementTraceStore(new JsonlEventStore(taskDbPath));
        const trace = traceStore.init(requirementReport.requirement);
        requirementTraceId = trace.traceId;
        traceStore.bindWorkflowRun(trace.traceId, runId);
        traceStore.updateStatus(trace.traceId, 'in-progress');
      }

      if (useWorktree) {
        try {
          worktree = await createReviewWorktree({
            repoRoot: repoState!.repoRoot,
            runId,
            root: loaded.config.worktree.root,
          });
          // 映射持久化：runId ↔ path / branch / baseCommit
          store.setWorktree(runId, {
            root: worktree.root,
            path: worktree.path,
            branch: worktree.branch,
            baseCommit: worktree.baseCommit,
          });
          // 权限、审批、审计都跟着生效工作区走：把 workspaceRoots 收窄到 worktree
          loaded.config.security.workspaceRoots = [worktree.path];
          loaded.config.security.writableRoots = [worktree.path];
          emitText(
            stderr,
            json,
            `\n🌿 已创建隔离 worktree\n   路径: ${worktree.path}\n   分支: ${worktree.branch}（基线 ${worktree.baseCommit.slice(0, 8)}）\n`,
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // fail closed：不回退到原目录继续执行
          updateRequirementTrace('abandoned');
          store.updateRun(runId, {
            status: 'failed',
            exit_code: 1,
            final_message: `worktree 创建失败，任务未执行：${message}`,
          });
          emitResult({ runId, plan, worktreeError: message, isolation: 'worktree' }, json, 'failed', 1);
          return 1;
        }
      }
    }

    if (!runId) {
      throw new ForgeError('INTERNAL', 'runId 未初始化（内部错误）');
    }
    if (abort.signal.aborted) throw abort.signal.reason;
    // [P4] 立即更新为 running——避免进程崩溃后留下 planned 幽灵记录
    store.updateRun(runId, { status: 'running' });

    if (options.runtime && !worktree) {
      runtime = options.runtime;
    } else {
      const runtimeOptions: CreateRuntimeOptions = {
        cwd: options.cwd,
        loaded,
        ...(approvalHandler ? { approvalHandler } : {}),
        ...(flagString(args.flags, 'session') ? { sessionId: flagString(args.flags, 'session')! } : {}),
      };
      runtime = options.runtimeFactory?.(runtimeOptions) ?? createRuntime(runtimeOptions);
      ownsRuntime = true;
      await runtime.connectMcp();
    }
    stopFileChanges = watchTaskFileChanges(runtime.agent.events, json, options.onFileChanges);
    stopModelUsage = runtime.agent.events.on(event => {
      if (event.type === 'convergence' && convergenceTrace.length < 100) convergenceTrace.push(event.record);
      if (event.type === 'model:response' && event.usage && event.durationMs !== undefined) recordUsage('agent', { ...event.usage, durationMs: event.durationMs, ...(event.requestContext ? { requestContext: event.requestContext } : {}) });
    });
    store.updateRun(runId, { session_id: runtime.agent.sessionId });

    // 工作流的第二次预检：工具是条件注册的，只有运行时建好才知道实际注册了哪些。
    // 声明了未注册工具的节点，模型看不到工具定义 → 必然无法通过验收；
    // 在这里拒绝，保证不会有任何步骤被执行（此时可能已建 worktree，按既有策略保留供人工清理）。
    if (workflow) {
      const registeredTools = new Set(runtime.agent.dispatcher.registeredToolNames());
      const toolErrors = preflightWorkflow(workflow, { humanApprovalAvailable, registeredTools });
      if (toolErrors.length > 0) {
        throw new ForgeError(
          'CONFIG_INVALID',
          `工作流 ${workflow.id} 无法执行：\n${toolErrors.map((error) => `  - ${error.message}`).join('\n')}`,
          { details: { workflowId: workflow.id, errors: toolErrors } },
        );
      }
    }

    if (worktree) {
      // 审计里留下生效工作区：工具调用的相对路径都要靠这条事件才能还原成绝对位置
      await runtime.audit.record({
        type: 'session',
        sessionId: runtime.agent.sessionId,
        actor: 'system',
        reason: `隔离执行：${worktree.path}（分支 ${worktree.branch}，基线 ${worktree.baseCommit}）`,
        meta: {
          isolation: 'worktree',
          repoRoot: worktree.repoRoot,
          worktreePath: worktree.path,
          branch: worktree.branch,
          baseCommit: worktree.baseCommit,
          isOsSandbox: false,
        },
      });
    }

    // [P4] 把 process signal 转发给 StepExecutor 的 AbortController
    emitText(stderr, json, '\n🚀 开始执行计划...\n');
    const budgetProfile = flagString(args.flags, 'budget');
    if (budgetProfile !== undefined && budgetProfile !== 'standard' && budgetProfile !== 'extended') {
      throw new ForgeError('CONFIG_INVALID', '--budget 只能是 standard 或 extended');
    }
    const resetBudget = flagBool(args.flags, 'reset-budget');
    const taskBudgetLimits = budgetProfile === 'extended'
      ? { maxDurationMs: 4 * 60 * 60 * 1000, maxTokens: 1_000_000, maxToolCalls: 2_000, maxIterations: 480, maxConcurrentWorkers: 6, maxTotalWorkers: 96 }
      : loaded.config.agent.taskBudget ?? UNLIMITED_TASK_BUDGET;
    const priorBudget = store.loadBudgetSnapshot(runId!);
    if (priorBudget && resetBudget) throw new ForgeError('CONFIG_INVALID', '--reset-budget 仅用于没有预算快照的旧任务');
    if (resumed && !priorBudget && !resetBudget && resumed.summary.metricsSource !== 'recorded') {
      throw new ForgeError('CONFIG_INVALID', '旧任务缺少完整预算快照；请核对已记录用量后显式传入 --reset-budget');
    }
    const persistBudget = (snapshot: import('@forgex/core').TaskBudgetSnapshot): void => store.saveBudgetSnapshot(runId!, snapshot);
    const restoredBudget = priorBudget ?? (resumed && !resetBudget ? {
      tokensUsed: resumed.summary.totalTokens,
      toolCallsUsed: resumed.summary.toolCalls,
      iterationsUsed: resumed.summary.modelCalls,
      elapsedMs: resumed.summary.durationMs ?? 0,
      workersStarted: 0,
    } : null);
    const budgetLedger = restoredBudget
      ? BudgetLedger.restore(taskBudgetLimits, restoredBudget, persistBudget)
      : new BudgetLedger(taskBudgetLimits, undefined, persistBudget);
    if (!resumed && !resetBudget) {
      budgetLedger.recordTokens(taskMetrics.totalTokens);
      budgetLedger.recordToolCalls(taskMetrics.toolCalls);
      budgetLedger.recordIteration(taskMetrics.modelCalls);
    }
    persistBudget(budgetLedger.snapshot());
    // Repair's first pass must leave room for one fresh feedback turn. This is
    // an admission reservation on the same ledger, not a new token allowance.
    const repairAdmissionReserve=executionPath==='repair' ? Math.min(30000,Math.floor(budgetLedger.remainingTokens()*0.3)) : 0;
    if(repairAdmissionReserve)store.updateRun(runId!,{repair_admission_reserve:repairAdmissionReserve});
    // Capture the initialized runtime before constructing deferred callbacks.
    const stepRuntime=runtime;
    const scopedPlan=explicitPlanTest!==undefined&&isScopedCodingPlan(plan,explicitPlanTest);
    const repairRequested = executionPath === 'repair' || flagBool(args.flags, 'repair');
    const terminalRepairSummary:GateRepairSummary={requested:repairRequested,eligible:false,attempted:false,first_verdict:'unverified',reason:'No eligible failed configured terminal test'};
    const isolatedCodingPlan=explicitPlanTest!==undefined&&isLocalCodingPlan(plan.steps);
    const tunedPlan=scopedPlan&&contextProfile==='compact'&&!specialMode;
    if(isolatedCodingPlan)store.updateRun(runId!,{scoped_coding_plan:true});
    if(executionPath==='plan'&&!specialMode)store.updateRun(runId!,{plan_compilation:plan.metadata.plan_compilation??null});
    const executor = new StepExecutor({
      planManager,
      agent: runtime.agent,
      ...(isolatedCodingPlan?{
        isolateHistory:(p,s)=>isLocalCodingPlan(p.steps)&&isLocalSourceStep(s),
        projectSourceHistory:(p,s)=>isLocalCodingPlan(p.steps)&&isLocalSourceStep(s),
      }:{}),
      ...(tunedPlan&&explicitPlanTest?{
        stepAdmission:(p,s)=>{const reserve=scopedAdmissionReserve(p,s,budgetLedger.remainingTokens());return {ledger:reserve?budgetLedger.reserveAdmissionTokens(reserve):budgetLedger,reserve};},
        deterministicVerification: (p,s) => isScopedCodingPlan(p,explicitPlanTest) && isLocalSourceStep(s),
        initialSource:scopedInitialSource,
        runtimeCheckpoint:(p,s)=>canCheckpointSource(p,s,explicitPlanTest)?{program:explicitPlanTest.program,args:explicitPlanTest.args,target:s.verification.target!}:undefined,
      }:{}),
      ...(scopedPlan&&explicitPlanTest?{
        executeDeterministic:(p,s)=>executeConfiguredTestStep(p,s,explicitPlanTest,{
          dispatcher:stepRuntime.agent.dispatcher,budgetLedger,sessionId:stepRuntime.agent.sessionId,signal:abort.signal,
          ...(repairRequested&&!specialMode?{repair:{summary:terminalRepairSummary,run:async(gate,target)=>{
            const decision=assessGateRepair(gate,{enabled:true,aborted:abort.signal.aborted});
            const originalStep=p.steps.find(x=>x.verification.type==='file_changed'&&x.verification.target===target);
            const tools=new Set(['read_file',...(originalStep?.required_tools.filter(t=>t==='edit_file'||t==='edit_file_hashline')??[])]);
            if(tools.size<2||!decision.eligible)return {ok:false,reason:'ineligible',toolCalls:0,modelCalls:0,tokens:0};
            const repaired=await stepRuntime.agent.run(buildGateRepairPrompt(decision,{task:prompt,workspace:stepRuntime.settings.workspaceRoots[0]??options.cwd})+'\nOnly modify this approved source file: '+target,{
              signal:abort.signal,budgetLedger,allowedTools:tools,allowedWritePaths:new Set([target]),contextProfile,isolateHistory:true,projectSourceHistory:true,runtimeOwnsVerification:true,
            });
            return {ok:repaired.reason==='completed'&&!abort.signal.aborted&&!budgetLedger.exceededReason&&hasSafeLocalEditEvidence(repaired),reason:repaired.reason,toolCalls:repaired.toolCalls,modelCalls:repaired.metrics?.modelCalls??0,tokens:repaired.metrics?.totalTokens??0};
          }}}:{}),
        }),
      }:{}),
      budgetLedger: repairAdmissionReserve ? budgetLedger.reserveAdmissionTokens(repairAdmissionReserve) : budgetLedger,
      contextProfile,
      ...(contextProfile === 'compact' ? { verificationCommands: loaded.config.verification.commands.filter(c=>c.name==='tests').map(c=>({program:c.program,args:c.args})) } : {}),
      signal: abort.signal,
      // 每步 Agent.run() 前注入计划上下文
      contextBuilder: (p, step) => {
        if(isolatedCodingPlan&&isLocalCodingPlan(p.steps)&&isLocalSourceStep(step))return buildScopedStepContext(p,step);
        if (executionPath === 'repair') return 'Only edit the source. The runtime owns tests and may feed one failed gate back. Do not invoke tests or alter their configuration. Keep changes minimal and report uncertainty.';
        if (executionPath === 'fast' && contextProfile === 'compact') return 'Read the exact target and relevant ranges. Before editing, check all requested behavior and edge cases. Keep edits minimal. After a passing test, only edit for a concrete unmet requirement; retest after every subsequent edit. Finish if satisfied, avoiding redundant status/diff calls. Budget is reserved for verification; report uncertainty instead of speculative edits.';
        const completedSteps = p.steps.filter((s) => s.status === 'completed').map((s) => `  ✓ ${s.description}`).join('\n');
        const failedSteps = p.steps.filter((s) => s.status === 'failed').map((s) => `  ✗ ${s.description}`).join('\n');
        return `\n\n当前计划进度：\n${completedSteps || '  (无)'}\n${failedSteps || ''}\n请只执行步骤「${step.description}」，完成后自然结束回合即可。`;
      },
    });
    const planner = new TaskPlanner({ planManager, stepExecutor: executor });

    const persistStepResult = (r: StepExecResult): void => {
      const planStep = planManager.getPlan(plan.plan_id).steps.find((s) => s.step_id === r.step_id);
      const metrics = {
        toolCalls: r.execution_result?.toolCallCount ?? 0,
        modelCalls: r.execution_result?.modelCallCount ?? 0,
        totalTokens: r.execution_result?.tokenUsage ?? 0,
      };
      store.recordStepExecution(runId!, {
        step_id: r.step_id,
        final_status: r.final_status,
        attempts_used: r.attemptsUsed,
        duration_ms: r.duration_ms,
        verification_passed: r.verification_result?.passed ?? false,
        verification_reason: r.verification_result?.reason,
        tool_call_count: metrics.toolCalls,
        failure_reason: r.execution_result?.failureReason,
        evidence_count: planStep?.evidence_refs.length ?? 0,
        summary: r.execution_result?.summary,
      }, metrics);
      taskMetrics.toolCalls += metrics.toolCalls;
      taskMetrics.modelCalls += metrics.modelCalls;
      taskMetrics.totalTokens += metrics.totalTokens;
      store.saveBudgetSnapshot(runId!, budgetLedger.snapshot());
      options.onStepResult?.(r);
    };

    const taskRuntime = runtime;
    if (!taskRuntime) throw new ForgeError('INTERNAL', '运行时尚未初始化');
    const gateOptions = {
      cwd: taskRuntime.settings.workspaceRoots[0] ?? options.cwd,
      sessionId: taskRuntime.agent.sessionId,
      signal: abort.signal,
    };
    let execResult: Awaited<ReturnType<TaskPlanner['runSingle']>> | undefined;
    let gateResult: QGResult | undefined;
    let initialGateResult: QGResult | undefined;
    let repairAgentReason: string | undefined;
    let safeStopGateMode: 'diagnostic' | 'repair' | undefined;
    const harness = new UnifiedHarness<TaskPlan, Awaited<ReturnType<TaskPlanner['runSingle']>> & { total: number }, QGResult>({
      generatePlan: async () => plan,
      executePlan: async () => {
        const startedAt = Date.now();
        if (workflow && derivedWorkflow) {
          // 工作流：由 WorkflowRunner 按节点依赖驱动，节点执行委托 StepExecutor。
          // 计划步骤状态仍由 PlanManager/StepExecutor 维护，两边共享同一份 checkpoint。
          const runner = new WorkflowRunner({
            nodeExecutor: new WorkflowNodeExecutor({
              stepExecutor: executor,
              planId: plan.plan_id,
              nodeToStepId: derivedWorkflow.nodeToStepId,
              onStepResult: persistStepResult,
              // approval 节点：一律人工确认。预检已保证这里一定有交互通道。
              requestApproval: async (node) => {
                if (!rl) return false;
                emitText(stderr, false, `\n[工作流审批] ${node.name}：${node.description}\n批准继续？(y/N) `);
                const answer = (await rl.question('')).trim();
                return /^y(es)?$/i.test(answer);
              },
            }),
            ...(planOnly ? {} : { checkpoint: new WorkflowCheckpoint(new JsonlEventStore(taskDbPath)) }),
            signal: abort.signal,
            maxSteps: workflow.metadata?.maxSteps ?? plan.steps.length + 2,
          });
          const { report } = await runner.run(toRunnerDefinition(workflow));
          const finalPlan = planManager.getPlan(plan.plan_id);
          const result = {
            plan_id: plan.plan_id,
            plan_status: finalPlan.status,
            total_steps: finalPlan.steps.length,
            completed: finalPlan.steps.filter((s) => s.status === 'completed').length,
            failed: finalPlan.steps.filter((s) => s.status === 'failed').length,
            cancelled: finalPlan.steps.filter((s) => s.status === 'cancelled').length,
            results: [],
            duration_ms: Date.now() - startedAt,
            truncated: report.error !== undefined && report.state !== 'completed',
          };
          execResult = result;
          return { ...result, total: result.total_steps, durationMs: Date.now() - startedAt };
        }
        const result = await planner.runSingle(plan.plan_id, {
          maxSteps: plan.steps.length + 2,
          onStepResult: persistStepResult,
        });
        execResult = result;
        return { ...result, total: result.total_steps, durationMs: Date.now() - startedAt };
      },
      incompleteGateMode: (execution) => {
        if(specialMode || !configuredTests || execution.cancelled || execution.truncated || budgetLedger.exceededReason || abort.signal.aborted) return undefined;
        // Only an observed, explicitly bounded local edit stop can reach a new gate.
        const failures=execution.results.filter(r=>r.final_status==='failed');
        if(failures.length!==1 || failures[0]?.execution_result?.safeStopForVerification!==true) return undefined;
        // No earlier step may have invoked commands, remote operations or unknown effects.
        if(execution.results.some(r=>r.execution_result?.toolResults?.some(t=>!['read_file','list_directory','grep_search','edit_file','edit_file_hashline','write_file','git_status','git_diff'].includes(t.toolName)||t.executionState==='outcome_unknown'||t.executionState==='timed_out'||t.executionState==='cancelled'||t.error?.outcomeUnknown||(!t.ok&&r.final_status==='completed'))))return undefined;
        safeStopGateMode=executionPath==='repair'&&execution.total_steps===1?'repair':'diagnostic';
        return safeStopGateMode;
      },
      runGate: async () => {
        const result = await new ProductionQualityGate(taskRuntime).run(gateOptions);
        if(safeStopGateMode && result.verdict==='passed' && (result.stages.some(s=>s.note===undefined&&(s.truncated||s.executionState!=='completed'||s.exit_code!==0))||!result.stages.some(s=>s.name==='tests'&&s.note===undefined&&s.passed))) result.verdict='failed';
        initialGateResult ??= result;
        gateResult = result;
        taskMetrics.toolCalls += result.run_count;
        return result;
      },
      assessRepair: (result) => assessGateRepair(result, { enabled: repairRequested && !budgetLedger.exceededReason && (executionPath!=='repair'||budgetLedger.remainingTokens()>4096), aborted: abort.signal.aborted }),
      repair: async ({ gate: result }) => {
        const assessment = assessGateRepair(result, { enabled: repairRequested, aborted: abort.signal.aborted });
        const startedAt = Date.now();
        const repaired = await taskRuntime.agent.run(
          buildGateRepairPrompt(assessment, { task: prompt, workspace: gateOptions.cwd }),
          { signal: abort.signal, budgetLedger, ...(executionPath === 'repair' ? { allowedTools: new Set<string>(REPAIR_TOOLS), contextProfile, isolateHistory:true, runtimeOwnsVerification:true } : {}) },
        );
        taskMetrics.toolCalls += repaired.toolCalls;
        taskMetrics.modelCalls += repaired.metrics?.modelCalls ?? 0;
        taskMetrics.totalTokens += repaired.metrics?.totalTokens ?? 0;
        store.saveBudgetSnapshot(runId!, budgetLedger.snapshot());
        repairAgentReason = repaired.reason;
        const ok = !abort.signal.aborted && (executionPath !== 'repair'
          ? repaired.reason === 'completed'
          : !budgetLedger.exceededReason && ((repaired.reason==='completed' && hasSafeLocalEditEvidence(repaired)) || safeStopForVerification(repaired)));
        return { ok, reason: `Agent ${repaired.reason}, ${Date.now() - startedAt}ms${executionPath==='repair'&&!ok?' (no safe verified repair edit)':''}` };
      },
      persistSnapshot: async (snapshot) => store.saveHarnessSnapshot(runId!, snapshot),
    });
    const savedHarness = resumed ? store.loadHarnessSnapshot<HarnessSnapshot<TaskPlan, QGResult>>(runId!) : null;
    // The verified checkpoint is authoritative. Never substitute a stale plan or gate
    // after a manual reconciliation has made an unfinished step runnable again.
    if (savedHarness && resumed && ['repair', 'gate', 'rerun_gate'].includes(savedHarness.phase)
      && plan.steps.some(step => step.status !== 'completed')) {
      const reason = '计划快照与门禁/修复快照不一致，需人工核对，拒绝自动恢复';
      store.updateRun(runId!, { status: 'blocked', final_message: reason, exit_code: 1 });
      emitResult({ runId, plan, resumeError: reason }, json, 'blocked', 1);
      return 1;
    }
    const resumeFrom = savedHarness && resumed
      ? (['repair', 'gate', 'rerun_gate'].includes(savedHarness.phase)
        ? { ...savedHarness, plan }
        : { goal: resumed.summary.prompt, phase: 'executing' as const, plan, repair: savedHarness.repair })
      : undefined;
    const harnessResult = await harness.run({
      goal: resumed?.summary.prompt ?? prompt,
      workspace: gateOptions.cwd,
      signal: abort.signal,
      // Scoped plan repairs at the failed configured terminal step, at most once.
      repairEnabled: repairRequested&&!scopedPlan,
      ...(resumeFrom ? { resumeFrom } : {}),
      emit: (event) => {
        options.onHarnessEvent?.(event);
        if (event.phase === 'gate' && event.kind === 'start') emitText(stderr, json, '\n🔍 运行质量门禁...\n');
        if (event.phase === 'repair' && event.kind === 'warn') emitText(stderr, json, '\n🔧 --repair 已启用：开始一次受限修复...\n');
      },
    });
    execResult ??= harnessResult.execution as typeof execResult;
    gateResult ??= harnessResult.gate;
    if (harnessResult.status === 'blocked' && (harnessResult.phase === 'repair' || harnessResult.phase === 'gate' || harnessResult.phase === 'rerun_gate')) {
      store.updateRun(runId!, { status: 'blocked', final_message: harnessResult.reason, exit_code: 1 });
      emitResult({ runId, plan, execution: execResult, gateResult: gateResult ?? null }, json, 'blocked', 1);
      return 1;
    }
    const execDurationMs = execResult?.duration_ms ?? 0;
    if (!execResult) throw new ForgeError('INTERNAL', `UnifiedHarness 未执行计划：${harnessResult.reason}`);

    emitText(stderr, json, `\n✅ 执行完成：${execResult.completed}/${execResult.total_steps} 步成功，${execResult.failed} 失败，${execResult.cancelled} 取消（${execDurationMs}ms）\n`);

    // 计划未全部完成 → 不跑 QualityGate，直接标 blocked / failed
    if (!safeStopGateMode && (execResult.plan_status !== 'completed' || execResult.failed > 0 || execResult.cancelled > 0 || execResult.truncated)) {
      const status: TaskRunStatus = execResult.failed > 0 ? 'failed'
        : execResult.cancelled > 0 || execResult.plan_status === 'cancelled' ? 'aborted'
        : 'blocked';
      store.updateRun(runId, {
        status,
        duration_ms: priorDurationMs + Date.now() - taskStartedAt,
        tool_calls: taskMetrics.toolCalls,
        model_calls: taskMetrics.modelCalls,
        total_tokens: taskMetrics.totalTokens,
        final_message: status === 'failed' ? '部分步骤失败，跳过质量门禁'
          : status === 'aborted' ? '执行被取消'
          : execResult.truncated ? '预算耗尽，计划未完整执行'
          : `计划状态为 ${execResult.plan_status}，跳过质量门禁`,
      });
      updateRequirementTrace(status === 'aborted' ? 'abandoned' : 'implemented');
      emitResult(
        {
          runId,
          plan,
          execution: execResult,
          gateResult: null,
          ...(scopedPlan&&repairRequested?{repair:terminalRepairSummary}:{}),
          ...(worktree ? { worktree: worktreeInfo(worktree) } : {}),
        },
        json,
        status,
        1,
      );
      return 1;
    }

    // ==============================================================
    // [5] QualityGate（cwd = 生效工作区，worktree 模式下就是隔离目录）
    // ==============================================================
    emitText(stderr, json, '\n🔍 运行质量门禁...\n');

    const printGateStages = (result: QGResult): void => {
      for (const s of result.stages) {
        if (s.note) {
          emitText(stderr, json, `  ➖ ${s.name}: ${s.note}\n`);
        } else {
          emitText(stderr, json, `  ${s.passed ? '✅' : '❌'} ${s.name}: ${s.command} → exit=${s.exit_code} (${s.duration_ms}ms)${s.failure_summary ? '\n     ' + s.failure_summary.split('\n').join('\n     ') : ''}\n`);
        }
      }
    };
    const abortAtGate = (result: QGResult, repair?: GateRepairSummary): number => {
      updateRequirementTrace('abandoned');
      store.updateRun(runId!, {
        status: 'aborted', duration_ms: priorDurationMs + Date.now() - taskStartedAt, exit_code: 1,
        tool_calls: taskMetrics.toolCalls, model_calls: taskMetrics.modelCalls, total_tokens: taskMetrics.totalTokens,
        final_message: abortReason || '用户中断',
      });
      emitResult({ runId, plan, execution: execResult, gateResult: result, ...(repair ? { repair } : {}), finalStatus: 'aborted', exitCode: 1 }, json, 'aborted', 1);
      return 1;
    };

    if (!gateResult && harnessResult.status !== 'aborted') {
      throw new ForgeError('INTERNAL', `UnifiedHarness 未生成质量门禁结果：${harnessResult.reason}`);
    }
    if (!gateResult) gateResult = initialGateResult;
    if (!gateResult) throw new ForgeError('INTERNAL', 'UnifiedHarness 结束时没有质量门禁结果');

    if (abort.signal.aborted) return abortAtGate(gateResult);
    printGateStages(gateResult);

    // 门禁会跑项目自定义脚本：只有用户显式 opt-in 才把失败交给 Agent 修一次。
    const repair: GateRepairSummary = terminalRepairSummary.attempted ? terminalRepairSummary : {
      requested: repairRequested,
      eligible: harnessResult.repair?.eligible ?? false,
      reason: harnessResult.repair?.reason ?? (repairRequested ? '门禁未触发修复' : '未启用 --repair'),
      first_verdict: initialGateResult?.verdict ?? gateResult.verdict,
      attempted: harnessResult.repair?.attempted ?? false,
      ...(repairAgentReason ? { agent_reason: repairAgentReason } : {}),
      ...(harnessResult.repair?.rerunVerdict ? { rerun_verdict: harnessResult.repair.rerunVerdict } : {}),
    };

    if(terminalRepairSummary.attempted&&gateResult.verdict!=='passed')repair.rerun_verdict='failed';
    if(safeStopGateMode)store.updateRun(runId,{safe_stop_gate_mode:safeStopGateMode});
    store.insertGateResult(runId, 'production', {
      passed: gateResult.verdict === 'passed',
      stages_completed: gateResult.stages.filter((s) => s.note === undefined).map((s) => s.name),
      stages_failed: gateResult.stages.filter((s) => s.note === undefined && !s.passed).map((s) => s.name),
      details_json: JSON.stringify(gateResult.stages),
      final_message: gateResult.verdict,
    });

    if (requirementTraceId) {
      const traceStore = new RequirementTraceStore(new JsonlEventStore(taskDbPath));
      for (const stage of gateResult.stages) {
        if (!stage.note) traceStore.addTest(requirementTraceId, `${stage.name}: ${stage.command}`);
      }
      if (gateResult.verdict === 'passed') {
        traceStore.markDelivered(requirementTraceId, '任务计划完成，生产质量门禁通过');
      } else {
        updateRequirementTrace('implemented');
      }
    }

    // ==============================================================
    // [6] 最终状态
    // ==============================================================
    const finalStatus: TaskRunStatus =
      harnessResult.status === 'blocked' ? 'blocked'
      : harnessResult.status === 'failed' ? 'failed'
      : gateResult.verdict === 'passed' ? 'completed'
      : gateResult.verdict === 'unverified' ? 'unverified'
      : 'failed';
    const exitCode = finalStatus === 'completed' ? 0 : 1;
    const finalMessage = harnessResult.status === 'blocked' ? harnessResult.reason
      : finalStatus === 'completed'
      ? safeStopGateMode ? harnessResult.reason : repair.attempted ? '任务完成：修复后质量门禁通过' : '任务完成，质量门禁通过'
      : finalStatus === 'unverified' ? '无可用测试/门禁脚本，结果未验证'
      : repair.attempted ? `质量门禁失败（已尝试一次修复，重跑结果 ${gateResult.verdict}）`
      : '质量门禁失败';

    store.updateRun(runId, {
      status: finalStatus,
      duration_ms: priorDurationMs + Date.now() - taskStartedAt,
      tool_calls: taskMetrics.toolCalls,
      model_calls: taskMetrics.modelCalls,
      total_tokens: taskMetrics.totalTokens,
      exit_code: exitCode,
      final_message: finalMessage,
    });

    emitResult(
      {
        runId,
        plan,
        execution: execResult,
        gateResult,
        ...(repairRequested ? { repair } : {}),
        finalStatus,
        exitCode,
        ...(workflow ? { workflowId: workflow.id } : {}),
        ...(requirementReport ? { requirementReport } : {}),
        ...(worktree ? { worktree: worktreeInfo(worktree) } : {}),
      },
      json,
      finalStatus,
      exitCode,
    );
    return exitCode;

  } catch (err) {
    updateRequirementTrace('abandoned');
    if (aborted) {
      if (runId) {
        try {
          store.updateRun(runId, {
            status: 'aborted', exit_code: 1, final_message: abortReason,
            duration_ms: priorDurationMs + Date.now() - taskStartedAt,
            tool_calls: taskMetrics.toolCalls, model_calls: taskMetrics.modelCalls, total_tokens: taskMetrics.totalTokens,
          });
        } catch { /* store 可能不可用 */ }
      }
      emitResult({ ...(runId ? { runId } : {}), cancellationReason: abortReason }, json, 'aborted', 1);
      return 1;
    }
    // [P4] 异常捕获：如果 run 已经在 running 状态，标记为 failed
    if (runId) {
      try {
        const current = store.getRun(runId);
        if (current && String(current.status) === 'running') {
          store.updateRun(runId, {
            status: 'failed',
            exit_code: 1,
            duration_ms: priorDurationMs + Date.now() - taskStartedAt,
            tool_calls: taskMetrics.toolCalls,
            model_calls: taskMetrics.modelCalls,
            total_tokens: taskMetrics.totalTokens,
            final_message: err instanceof Error ? err.message : String(err),
          });
        }
      } catch { /* store 可能已 close，忽略 */ }
    }
    throw err;
  } finally {
    stopFileChanges?.();
    stopModelUsage?.();
    if (runId) {
      try { store.updateRun(runId, { selected_execution: executionPath, route_reason: route.reason, context_profile: contextProfile, ...(modelUsageTrace.length>0?{model_usage_trace:modelUsageTrace}:{}), ...(convergenceTrace.length>0?{convergence_trace:convergenceTrace}:{}) }); } catch { /* telemetry must not affect task state */ }
    }
    // [P4] 如果 aborted 但 finally 还没走到 updateRun（比如计划生成前就 SIGINT），
    //      或者执行中途 SIGINT 但 StepExecutor 还没来得及写入 aborted 状态
    if (aborted && runId) {
      try {
        const current = store.getRun(runId);
        if (current && String(current.status) === 'running') {
          store.updateRun(runId, { status: 'aborted', exit_code: 1, final_message: abortReason });
        }
      } catch { /* store 可能已 close */ }
    }
    // worktree 保留：无论成功、失败还是取消，都不在这里删除，也不合并回原工作区
    if (worktree) emitWorktreeFooter(worktree, json);
    // 只移除本次命令注册的监听器，保留宿主应用的其他 signal 处理器。
    if (options.signal) options.signal.removeEventListener('abort', onHostAbort);
    else {
      process.removeListener('SIGINT', onSigint);
      process.removeListener('SIGTERM', onSigterm);
    }
    rl?.close();
    store.close();
    if (ownsRuntime) await runtime?.close();
  }
}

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

function worktreeInfo(worktree: ReviewWorktreeRecord): NonNullable<EmitPayload['worktree']> {
  return {
    runId: worktree.runId,
    path: worktree.path,
    branch: worktree.branch,
    baseCommit: worktree.baseCommit,
  };
}

/** 产物落在哪、怎么看、怎么清——每次 worktree 运行结束都要说清楚 */
function emitWorktreeFooter(worktree: ReviewWorktreeRecord, json: boolean): void {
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

function emitResult(payload: EmitPayload, json: boolean, status: TaskRunStatus | 'planned' | 'invalid_plan', exitCode: number): void {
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

function emitText(stream: NodeJS.WritableStream, json: boolean, text: string): void {
  if (!json) stream.write(text);
}

async function readStdin(): Promise<string> {
  if (stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString('utf8');
}
