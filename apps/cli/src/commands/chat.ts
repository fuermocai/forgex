/**
 * forgex chat：交互式会话（默认命令）。
 *
 * stdin 与 stdout 都是 TTY 时启动 Ink TUI；否则（管道/CI/--plain）使用纯文本模式。
 * 两种模式共享同一套运行时与审批桥，行为一致，只有渲染方式不同。
 *
 * 首次运行没有模型配置时，交互终端仍直接进入 TUI；用户可在会话内用
 * `/connect` 或 `/key` 配置凭据。非交互调用仍要求显式配置模型。
 *
 * [P2 统一任务控制层] 默认路径（无 --prompt）是纯 Agent Loop，行为与以前完全一致。
 * 显式传入 `--prompt "<目标>"` 时，才把本次会话升级为 `run` 风格的受控任务闭环：
 * 计划 → 步骤执行与验收 → 质量门禁 → 可选修复重跑（--repair）→ 可恢复快照。
 * 控制层在 `task-run/unified-harness.ts`，chat 只负责装配依赖与渲染输出。
 *
 * 入口约定（显式 opt-in，渐进启用）：
 *   forgex chat --prompt "修复 P2 问题" [--repair] [--yes]
 * 注意：此入口以纯文本输出闭环进度（不渲染 Ink TUI）；worktree 隔离与 --plan
 * dry-run 仍请用 `forgex run`。会话内 slash 命令入口需要 UI 层改动，见交付说明。
 */
import { createInterface } from 'node:readline/promises';
import { stdin, stdout, stderr } from 'node:process';
import { ForgeError } from '@forgex/shared';
import type { TaskPlan } from '@forgex/core';
import { flagBool, flagString, type ParsedArgs } from '../args.js';
import { loadConfig, type LoadedConfig } from '../config/load-config.js';
import { modelSetupHint } from '../config/setup-hint.js';
import type { ForgeRuntime } from '../runtime/create-runtime.js';
import type { QGResult } from '../task-run/production-quality-gate.js';
import type { ExecutionSummary, HarnessEvent, HarnessResult } from '../task-run/unified-harness.js';
import { ApprovalBridge } from '../ui/approval-bridge.js';

/*
 * 按需导入：Ink/React、运行时和统一闭环只在实际走到的分支里加载。
 * 这样 `forgex chat` 在未配置模型或 `--plain`/管道模式下不会白付
 * Ink(~45MB) 与运行时(~50MB) 的启动内存。
 */

export async function chatCommand(args: ParsedArgs, options: { cwd: string }): Promise<void> {
  const configFlag = flagString(args.flags, 'config');
  const modeFlag = flagString(args.flags, 'mode');
  const readConfig = () =>
    loadConfig({
      cwd: options.cwd,
      ...(configFlag ? { configPath: configFlag } : {}),
      ...(modeFlag ? { permissionMode: modeFlag } : {}),
    });

  const loaded = readConfig();

  if (!loaded.modelConfigured) {
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (!interactive) {
      throw new ForgeError('CONFIG_INVALID', modelSetupHint({ interactive: false }));
    }
  }

  const bridge = new ApprovalBridge();

  // [P2] 显式入口：传入任务目标才进入统一闭环；不传则走原来的纯对话路径。
  const harnessGoal = flagString(args.flags, 'prompt');
  if (harnessGoal !== undefined) {
    await runHarnessGoal(harnessGoal, args, options, loaded, bridge);
    return;
  }

  const [{ createProgressGuardPolicy }, { createRuntime }] = await Promise.all([
    import('@forgex/core'),
    import('../runtime/create-runtime.js'),
  ]);
  const runtime = createRuntime({
    cwd: options.cwd,
    loaded,
    approvalHandler: bridge.handler,
    // 开放交互对话默认使用 minimal 防停滞档位：保留精确重复与周期死循环拦截，
    // 不因探索性重复读取文件而强行中断对话。
    loopPolicies: [createProgressGuardPolicy({ profile: 'minimal' })],
    ...(flagString(args.flags, 'session') ? { sessionId: flagString(args.flags, 'session')! } : {}),
  });
  try {
    await runtime.connectMcp();
  } catch (error) {
    await runtime.close();
    throw error;
  }

  // `--plan`：进入会话即处于计划模式（只读 + 只出方案），等价于进来先敲一次 /plan
  if (flagBool(args.flags, 'plan')) runtime.agent.setPlanMode(true);

  // 只看 stdout 会在 `echo "task" | forgex` 时误判：stdout 是终端、stdin 是管道，
  // Ink 拿不到输入会一直挂着。stdin 不是 TTY 时必须走纯文本。
  const plain = flagBool(args.flags, 'plain') || !process.stdout.isTTY || !process.stdin.isTTY;
  if (plain) {
    const { runPlainChat } = await import('../ui/plain.js');
    await runPlainChat(runtime, bridge);
    return;
  }

  // Ink/React 只在真正渲染 TUI 时加载：纯文本与 RPC 路径不需要这两套依赖。
  const [{ createElement }, { render }, { App }] = await Promise.all([
    import('react'),
    import('ink'),
    import('../ui/App.js'),
  ]);
  const app = render(
    createElement(App, {
      runtime,
      bridge,
    }),
    // Ctrl+C 交给 App 处理：运行中先取消任务，空闲时再退出；
    // Ink 默认会在 Ctrl+C 时直接卸载，导致“取消任务”永远无法触发。
    { exitOnCtrlC: false },
  );

  await app.waitUntilExit();
  // 退出时取消仍未处理的审批，避免后台挂起 Promise
  bridge.cancel();
  await runtime.close();
}

/* ========================================================================== */
/* 统一任务控制层接入（--prompt 显式入口）                                       */
/* ========================================================================== */

const PHASE_ICON: Readonly<Record<string, string>> = {
  planning: '📋', awaiting_approval: '❓', executing: '🚀', gate: '🔍',
  repair: '🔧', rerun_gate: '🔁',
};

function emitHarnessEvent(event: HarnessEvent): void {
  const icon = PHASE_ICON[event.phase] ?? '·';
  stderr.write(`${icon} [${event.phase}] ${event.message}\n`);
}

/**
 * 把 chat 的一次显式任务目标交给统一控制层，装配真实依赖并输出进度。
 * 默认对话路径不调用本函数；这里没有复制 run.ts 的编排逻辑，只做依赖注入。
 */
async function runHarnessGoal(
  goal: string,
  args: ParsedArgs,
  options: { cwd: string },
  loaded: LoadedConfig,
  bridge: ApprovalBridge,
): Promise<void> {
  if (flagBool(args.flags, 'plan') || flagBool(args.flags, 'worktree')) {
    stderr.write('提示：--prompt 闭环不支持 --plan dry-run / --worktree 隔离；请用 `forgex run` 使用这些能力。\n');
  }

  const controller = new AbortController();
  const onSigint = (): void => {
    if (!controller.signal.aborted) controller.abort(new Error('用户中断'));
  };
  process.once('SIGINT', onSigint);

  let runtime: ForgeRuntime | undefined;
  let stopFileChanges: (() => void) | undefined;
  let rl: ReturnType<typeof createInterface> | undefined;
  try {
    // 只有显式 `--prompt` 才需要规划/验收/门禁这条重链路，全部按需加载。
    const [
      { createRuntime },
      { PlanManager, StepExecutor, TaskPlanner },
      { TaskPlanGenerator },
      { ProductionQualityGate },
      { assessGateRepair, buildGateRepairPrompt },
      { UnifiedHarness },
      { watchTaskFileChanges },
    ] = await Promise.all([
      import('../runtime/create-runtime.js'),
      import('@forgex/core'),
      import('../task-run/task-plan-generator.js'),
      import('../task-run/production-quality-gate.js'),
      import('../task-run/gate-repair.js'),
      import('../task-run/unified-harness.js'),
      import('../ui/file-changes.js'),
    ]);

    runtime = createRuntime({
      cwd: options.cwd,
      loaded,
      approvalHandler: bridge.handler,
      ...(flagString(args.flags, 'session') ? { sessionId: flagString(args.flags, 'session')! } : {}),
    });
    await runtime.connectMcp();

    const planManager = new PlanManager();
    const gate = new ProductionQualityGate(runtime);
    const workspace = runtime.settings.workspaceRoots[0] ?? options.cwd;
    const repairEnabled = flagBool(args.flags, 'repair');
    const json = flagBool(args.flags, 'json');
    stopFileChanges = watchTaskFileChanges(runtime.agent.events, json);

    const harness = new UnifiedHarness<TaskPlan, ExecutionSummary, QGResult>({
      generatePlan: async (task, ctx) => {
        const generator = new TaskPlanGenerator(runtime!.provider, planManager);
        const { plan } = await generator.generate(task, { signal: ctx.signal });
        return plan;
      },
      executePlan: async (plan, ctx) => {
        const executor = new StepExecutor({
          planManager,
          agent: runtime!.agent,
          signal: ctx.signal,
          contextBuilder: (currentPlan, step) => {
            const completed = currentPlan.steps
              .filter((stepItem) => stepItem.status === 'completed')
              .map((stepItem) => `  ✓ ${stepItem.description}`)
              .join('\n');
            return `\n\n当前计划进度：\n${completed || '  (无)'}\n请只执行步骤「${step.description}」，完成后自然结束回合即可。`;
          },
        });
        const planner = new TaskPlanner({ planManager, stepExecutor: executor });
        const runResult = await planner.runSingle(plan.plan_id, {
          maxSteps: plan.steps.length + 2,
        });
        return {
          ...runResult,
          total: runResult.total_steps,
          status: runResult.plan_status,
        };
      },
      runGate: (ctx) => gate.run({
        cwd: workspace,
        sessionId: runtime!.agent.sessionId,
        signal: ctx.signal,
      }),
      assessRepair: (gateResult, ctx) => assessGateRepair(gateResult, {
        enabled: repairEnabled,
        aborted: ctx.isAborted,
      }),
      repair: async ({ goal: task, gate: gateResult, ctx }) => {
        const decision = assessGateRepair(gateResult, { enabled: true, aborted: ctx.isAborted });
        const repairResult = await runtime!.agent.run(
          buildGateRepairPrompt(decision, { task, workspace }),
          { signal: ctx.signal },
        );
        return {
          ok: repairResult.reason === 'completed',
          reason: repairResult.reason === 'completed'
            ? '修复回合完成'
            : `Agent 未正常完成（${repairResult.reason}），不重跑门禁`,
        };
      },
    });

    const autoApprove = flagBool(args.flags, 'yes');
    let approve: ((plan: TaskPlan) => boolean | Promise<boolean>) | undefined;
    if (autoApprove) {
      approve = undefined; // 控制层缺省自动批准
    } else if (stdin.isTTY) {
      rl = createInterface({ input: stdin, output: stderr, terminal: true });
      approve = async (plan) => {
        stderr.write('\n📋 计划：\n');
        for (const [index, step] of plan.steps.entries()) {
          stderr.write(`  ${index + 1}. ${step.description} (risk=${step.risk_level})\n`);
        }
        const answer = await rl!.question('\n开始执行以上计划？(y/N) ');
        return /^y(es)?$/i.test(answer.trim());
      };
    } else {
      approve = () => false;
      stderr.write('非交互模式下请显式传入 --yes 才执行计划。\n');
    }

    const result = await harness.run({
      goal,
      workspace,
      signal: controller.signal,
      repairEnabled,
      approve,
      emit: emitHarnessEvent,
    });

    if (json) {
      stdout.write(JSON.stringify({
        status: result.status,
        goal: result.goal,
        reason: result.reason,
        plan: result.plan,
        execution: result.execution,
        gate: result.gate,
        repair: result.repair,
        events: result.events,
      }, null, 2) + '\n');
    } else {
      stdout.write(formatHarnessResult(result));
    }
  } finally {
    stopFileChanges?.();
    process.removeListener('SIGINT', onSigint);
    rl?.close();
    bridge.cancel();
    await runtime?.close();
  }
}

function formatHarnessResult(result: HarnessResult<TaskPlan, ExecutionSummary, QGResult>): string {
  const banner = result.status === 'completed' ? '🎉 任务完成（质量门禁通过）'
    : result.status === 'unverified' ? '🔎 任务执行但未验证'
    : result.status === 'aborted' ? '⏹️  任务取消'
    : result.status === 'blocked' ? '⚠️  任务被阻塞'
    : '❌ 任务失败';
  const lines = ['', banner];
  if (result.plan) lines.push(`   计划: ${result.plan.steps.length} 步`);
  if (result.execution) {
    lines.push(`   执行: ${result.execution.completed}/${result.execution.total} 步成功，`
      + `${result.execution.failed} 失败，${result.execution.cancelled} 取消`);
  }
  if (result.gate) lines.push(`   质量门禁: ${result.gate.verdict}（${result.gate.run_count}/${result.gate.total_count} 阶段）`);
  if (result.repair) {
    lines.push(`   修复: ${result.repair.attempted ? '已尝试一次' : '未触发'}${result.repair.rerunVerdict ? `，重跑 ${result.repair.rerunVerdict}` : ''}`);
  }
  lines.push(`   ${result.reason}`, '');
  return lines.join('\n');
}
