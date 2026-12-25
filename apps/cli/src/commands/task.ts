/**
 * forgex task：任务产物的审阅与清理入口（v0.5.6）。
 *
 *   forgex task list  [--json] [--limit <n>]
 *   forgex task show  <runId> [--json]
 *   forgex task diff  <runId> [--stat] [--patch] [--json]
 *   forgex task clean <runId> [--force]
 *   forgex task diagnose <runId> [--json]        # 中断诊断：停在哪、哪些能自动恢复
 *   forgex task reconcile <runId> [--step <id>] [--confirm-done|--confirm-retry|--block] [--note <s>]
 *   forgex task resume <runId> [--json]          # 安全恢复（委托 forgex run --resume）
 *   forgex task bg [--confirm-unknown] [--json]  # 结果未知的后台任务：非交互确认入口（CI 用）
 *
 * 恢复语义：
 *   - 自动继续：从未开始的步骤；已完成且验收通过的步骤直接跳过；
 *   - 必须人工核对（reconcile）：中断时 running 的步骤、验收证据缺失的步骤、
 *     被取消/失败的步骤——模型无权替你把这些标成"完成"。
 *
 * 设计约束：
 *   - 只读操作（list/show/diff）绝不修改仓库、worktree 或数据库；
 *   - `clean` 是**唯一**删除入口，且必须通过路径归属校验（见 review-worktree.ts）；
 *   - 没有"自动合并"或"自动复制回原工作区"的子命令——那是用户的决定，不是工具的决定。
 */
import { stdout } from 'node:process';
import { dirname, join } from 'node:path';
import { BackgroundTaskManager } from '@forgex/core';
import { ForgeError, JsonlEventStore, type JsonlEvent, type RunMetrics } from '@forgex/shared';
import { createUsageReport, type UsageMetricsEvent, type UsageRates, type UsageRunInput } from '@forgex/observability';
import { flagBool, flagNumber, type ParsedArgs } from '../args.js';
import { loadConfig } from '../config/load-config.js';
import { TaskRunStore, type TaskRunSummary } from '../task-run/task-run-store.js';
import { analyzeTaskRun, applyReconcileDecision, type ReconcileDecision } from '../task-run/recovery.js';
import {
  readWorktreeDiff,
  removeReviewWorktree,
  type ReviewWorktreeRecord,
} from '../task-run/review-worktree.js';

const USAGE = [
  '用法：',
  '  forgex task list [--limit <n>] [--json]',
  '  forgex task show <runId> [--json]',
  '  forgex task diff <runId> [--stat] [--patch] [--json]',
  '  forgex task clean <runId> [--force]',
  '  forgex task diagnose <runId> [--json]',
  '  forgex task reconcile <runId> [--step <id>] [--confirm-done|--confirm-retry|--block] [--note <文本>]',
  '  forgex task resume <runId> [--json]',
  '  forgex task bg [--confirm-unknown] [--json]',
  '    结果未知（unknown）的后台任务只能由人确认放弃；--confirm-unknown 提供非交互出口（CI 用，会写审计记录）',
  '  forgex task usage [--limit <n>] [--json] [<input USD/1M tokens> <output USD/1M tokens>]',
  '    Example: forgex task usage --limit 50 3.00 15.00',
  '',
].join('\n');

export async function taskCommand(args: ParsedArgs, options: { cwd: string }): Promise<number> {
  const sub = args.positionals[0] ?? 'list';
  const runId = args.positionals[1];
  const json = flagBool(args.flags, 'json');

  const loaded = loadConfig({
    cwd: options.cwd,
    ...(typeof args.flags.config === 'string' ? { configPath: args.flags.config } : {}),
  });
  const store = new TaskRunStore(loaded.config.session.dbPath);

  try {
    switch (sub) {
      case 'list':
        return listTasks(store, flagNumber(args.flags, 'limit') ?? 20, json);
      case 'usage':
        return usageTasks(store, loaded.config.session.dbPath, args, json);
      case 'show':
        return showTask(store, requireRunId(runId), json);
      case 'diff':
        return diffTask(store, loaded.config.worktree.root, requireRunId(runId), args, json);
      case 'clean':
        return cleanTask(store, loaded.config.worktree.root, requireRunId(runId), flagBool(args.flags, 'force'), json);
      case 'diagnose':
        return await diagnoseTask(store, requireRunId(runId), json);
      case 'reconcile':
        return await reconcileTask(store, requireRunId(runId), args, json);
      case 'resume':
        return await resumeTask(requireRunId(runId), args, options.cwd);
      case 'bg':
        return await backgroundTasksCommand(loaded.config.session.dbPath, args, json);
      default:
        throw new ForgeError('CONFIG_INVALID', `未知的 task 子命令: ${sub}\n\n${USAGE}`);
    }
  } finally {
    store.close();
  }
}

/* ------------------------------------------------------------------ */
/* list                                                                */
/* ------------------------------------------------------------------ */

function listTasks(store: TaskRunStore, limit: number, json: boolean): number {
  const runs = store.listRuns(limit);
  if (json) {
    stdout.write(JSON.stringify({ runs }, null, 2) + '\n');
    return 0;
  }
  if (runs.length === 0) {
    stdout.write('还没有任务记录。用 `forgex run "<任务>"` 创建。\n');
    return 0;
  }
  stdout.write(`${pad('RUN ID', 18)} ${pad('状态', 14)} ${pad('隔离', 9)} ${pad('创建时间', 20)} 任务\n`);
  for (const run of runs) {
    const isolation = run.isolation === 'worktree' ? 'worktree' : '原地';
    stdout.write(
      `${pad(run.runId, 18)} ${pad(run.status, 14)} ${pad(isolation, 9)} ${pad(run.createdAt, 20)} ${truncate(run.prompt, 60)}\n`,
    );
    if (run.worktreePath) stdout.write(`   产物: ${run.worktreePath}（分支 ${run.worktreeBranch ?? '?'}）\n`);
  }
  return 0;
}

function usageTasks(store: TaskRunStore, dbPath: string, args: ParsedArgs, json: boolean): number {
  const rates = parseUsageRates(args.positionals);
  const requestedLimit = flagNumber(args.flags, 'limit') ?? 50;
  const limit = Math.max(1, Math.min(200, Math.floor(requestedLimit)));
  const runs = store.listRuns(limit);
  const eventStore = new JsonlEventStore(dbPath, { createIfMissing: false });
  let events: JsonlEvent[];
  try {
    events = eventStore.readAll();
  } finally {
    eventStore.close();
  }

  const report = createUsageReport(buildUsageInputs(events, runs), rates);
  if (json) {
    stdout.write(JSON.stringify(report, null, 2) + '\n');
    return 0;
  }

  const totals = report.totals;
  stdout.write(`任务用量（最近 ${runs.length} 条，最多展示 ${limit} 条）\n`);
  stdout.write(`模型调用 ${totals.modelCalls} 次；工具调用 ${totals.toolCalls} 次；总 tokens ${totals.totalTokens}\n`);
  stdout.write(`输入/输出明细：${totals.completeUsageRuns}/${totals.runs} 条任务可核对`);
  if (totals.promptTokens !== null && totals.completionTokens !== null) {
    stdout.write(`；输入 ${totals.promptTokens}，输出 ${totals.completionTokens}`);
  } else {
    stdout.write('；汇总不可用（至少一条任务缺少完整明细）');
  }
  stdout.write('\n');
  if (rates) {
    stdout.write(`估算费率：输入 $${rates.inputUsdPerMillionTokens}/1M tokens，输出 $${rates.outputUsdPerMillionTokens}/1M tokens\n`);
    stdout.write('本组费率应用于列表中的所有模型；缓存输入 token 按输入费率计价，如需缓存折扣请传入加权输入费率。\n');
  }
  if (totals.estimatedUsd === null) {
    stdout.write(`估算费用：不可用（${totals.estimatedUsdUnavailableReason}）\n`);
  } else {
    stdout.write(`估算费用：$${totals.estimatedUsd.toFixed(6)} USD\n`);
  }

  if (report.runs.length > 0) {
    stdout.write('\nRUN ID             状态          模型                         tokens       输入/输出                   估算 USD\n');
    for (const run of report.runs) {
      const breakdown = run.promptTokens === null || run.completionTokens === null
        ? '不可用'
        : `${run.promptTokens}/${run.completionTokens}`;
      const cost = run.estimatedUsd === null ? '不可用' : `$${run.estimatedUsd.toFixed(6)}`;
      stdout.write(`${pad(run.runId, 18)} ${pad(run.status, 12)} ${pad(truncate(run.model, 27), 28)} ${pad(String(run.totalTokens), 12)} ${pad(breakdown, 26)} ${cost}\n`);
    }
  }
  return 0;
}

function parseUsageRates(positionals: readonly string[]): UsageRates | null {
  if (positionals.length > 3) {
    throw new ForgeError('CONFIG_INVALID', `task usage 最多接受输入和输出两个费率\n\n${USAGE}`);
  }
  const inputText = positionals[1];
  const outputText = positionals[2];
  if (inputText === undefined && outputText === undefined) return null;
  if (inputText === undefined || outputText === undefined) {
    throw new ForgeError('CONFIG_INVALID', '输入与输出费率必须同时提供，单位均为 USD/1M tokens');
  }
  const inputUsdPerMillionTokens = parseRate(inputText, '输入');
  const outputUsdPerMillionTokens = parseRate(outputText, '输出');
  return { inputUsdPerMillionTokens, outputUsdPerMillionTokens };
}

function parseRate(raw: string, label: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new ForgeError('CONFIG_INVALID', `${label}费率无效：${raw}；请使用非负数，单位为 USD/1M tokens`);
  }
  return value;
}

function buildUsageInputs(events: readonly JsonlEvent[], runs: readonly TaskRunSummary[]): UsageRunInput[] {
  const lifecycles = new Map<string, { startMs: number; endMs: number; sessionIds: Set<string> }>();
  for (const event of events) {
    const runId = stringValue(event.data.run_id);
    if (!runId) continue;
    if (event.type === 'task.run.created') {
      const sessionIds = new Set<string>();
      const sessionId = stringValue(event.data.session_id);
      if (sessionId) sessionIds.add(sessionId);
      const createdAt = Date.parse(stringValue(event.data.created_at) ?? event.ts);
      lifecycles.set(runId, { startMs: finiteTimestamp(createdAt, event.ts), endMs: Date.parse(event.ts), sessionIds });
      continue;
    }
    const lifecycle = lifecycles.get(runId);
    if (!lifecycle) continue;
    lifecycle.endMs = Math.max(lifecycle.endMs, Date.parse(event.ts));
    if (event.type === 'task.run.updated' && isRecord(event.data.patch)) {
      const sessionId = stringValue(event.data.patch.session_id);
      if (sessionId) lifecycle.sessionIds.add(sessionId);
    }
  }

  return runs.map((run) => {
    const lifecycle = lifecycles.get(run.runId);
    const startMs = lifecycle?.startMs ?? finiteTimestamp(Date.parse(run.createdAt), run.createdAt);
    const summaryEndMs = finiteTimestamp(Date.parse(run.updatedAt), run.updatedAt);
    const endMs = run.status === 'running'
      ? Date.now()
      : Math.max(summaryEndMs, lifecycle?.endMs ?? summaryEndMs);
    const sessionIds = new Set(lifecycle?.sessionIds ?? []);
    const inWindow = events.filter((event) => inTimeWindow(event.ts, startMs, endMs));

    // Include child sessions created during this task and explicit context rotations.
    // The time window prevents an old fork/rotation from being charged to this run.
    let changed = true;
    while (changed) {
      changed = false;
      for (const event of inWindow) {
        const parentSessionId = stringValue(event.data.parentSessionId);
        if (!parentSessionId || !sessionIds.has(parentSessionId)) continue;
        const childSessionId = event.type === 'session.rotated'
          ? stringValue(event.data.sessionId)
          : event.type === 'session.created' ? stringValue(event.data.id) : undefined;
        if (childSessionId && !sessionIds.has(childSessionId)) {
          sessionIds.add(childSessionId);
          changed = true;
        }
      }
    }

    const metrics: UsageMetricsEvent[] = [];
    for (const event of inWindow) {
      if (event.type !== 'metrics.recorded') continue;
      const sessionId = stringValue(event.data.sessionId);
      if (!sessionId || !sessionIds.has(sessionId) || !isRecord(event.data.metrics)) continue;
      metrics.push({ sessionId, timestamp: event.ts, metrics: event.data.metrics as Partial<RunMetrics> });
    }
    return {
      runId: run.runId,
      createdAt: run.createdAt,
      status: run.status,
      model: run.model,
      modelCalls: run.modelCalls,
      toolCalls: run.toolCalls,
      totalTokens: run.totalTokens,
      metricsSource: run.metricsSource,
      metrics,
    };
  });
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteTimestamp(value: number, fallback: string): number {
  return Number.isFinite(value) ? value : Date.parse(fallback);
}

function inTimeWindow(timestamp: string, startMs: number, endMs: number): boolean {
  const eventMs = Date.parse(timestamp);
  return Number.isFinite(eventMs) && eventMs >= startMs && eventMs <= endMs;
}

/* ------------------------------------------------------------------ */
/* show                                                                */
/* ------------------------------------------------------------------ */

function showTask(store: TaskRunStore, runId: string, json: boolean): number {
  const run = requireRun(store, runId);
  const steps = store.listStepResults(runId);
  if (json) {
    stdout.write(JSON.stringify({ run, steps }, null, 2) + '\n');
    return 0;
  }
  stdout.write(`runId      ${run.runId}\n`);
  stdout.write(`状态       ${run.status}${run.exitCode === null ? '' : `（exit=${run.exitCode}）`}\n`);
  stdout.write(`隔离       ${run.isolation === 'worktree' ? 'worktree（可审阅）' : '原地执行'}\n`);
  stdout.write(`工作区     ${run.workspace}\n`);
  stdout.write(`耗时       ${run.durationMs ?? 0}ms\n`);
  const metricsLabel = run.metricsSource === 'recorded' ? '已记录'
    : run.metricsSource === 'partial' ? '部分记录（中断时可能有遗漏）'
    : run.metricsSource === 'backfilled_estimate' ? '历史回填估算' : '不可用';
  stdout.write(`指标       ${metricsLabel}：模型 ${run.modelCalls} 次；工具 ${run.toolCalls} 次；tokens ${run.totalTokens}\n`);
  if (run.worktreePath) {
    stdout.write(`产物路径   ${run.worktreePath}\n`);
    stdout.write(`分支       ${run.worktreeBranch}\n`);
    stdout.write(`基线提交   ${run.baseCommit}\n`);
  }
  stdout.write(`创建时间   ${run.createdAt}\n`);
  if (run.finalMessage) stdout.write(`结论       ${run.finalMessage}\n`);
  if (steps.length > 0) {
    stdout.write('\n步骤：\n');
    for (const s of steps) {
      const verify = s.verification_passed ? '验证通过' : '验证未通过';
      stdout.write(
        `  ${s.final_status === 'completed' ? '✓' : '✗'} ${s.step_id}  ${s.final_status}  尝试 ${s.attempts_used} 次  ${verify}`
          + `${s.failure_reason ? `  ${truncate(s.failure_reason, 80)}` : ''}\n`,
      );
    }
  }
  return 0;
}

/* ------------------------------------------------------------------ */
/* diagnose：中断诊断（纯读取，不改任何状态）                           */
/* ------------------------------------------------------------------ */

async function diagnoseTask(store: TaskRunStore, runId: string, json: boolean): Promise<number> {
  const analysis = await analyzeTaskRun(store, runId);
  if (json) {
    stdout.write(JSON.stringify(analysis, null, 2) + '\n');
    return analysis.verdict === 'unrecoverable' ? 2 : 0;
  }
  stdout.write(`runId      ${analysis.runId}\n`);
  stdout.write(`状态       ${analysis.runStatus}  快照 ${analysis.snapshotAt ?? '无'}\n`);
  stdout.write(`诊断       ${analysis.message}\n`);
  if (analysis.blockers.length > 0) {
    stdout.write('\n阻塞项：\n');
    for (const b of analysis.blockers) stdout.write(`  ! ${b}\n`);
  }
  if (analysis.steps.length > 0) {
    stdout.write('\n步骤：\n');
    for (const st of analysis.steps) {
      const mark = st.classification === 'verified_done' || st.classification === 'manual_done' ? '✓'
        : st.classification === 'resumable' ? '·'
        : '✗';
      stdout.write(`  ${mark} ${st.step_id}  [${st.status}] ${st.classification}  ${st.reason}\n`);
    }
  }
  if (analysis.next_actions.length > 0) {
    stdout.write('\n下一步：\n');
    for (const a of analysis.next_actions) stdout.write(`  ${a}\n`);
  }
  return analysis.verdict === 'unrecoverable' ? 2 : 0;
}

/* ------------------------------------------------------------------ */
/* reconcile：人工核对（唯一能把中断步骤改为可继续状态的入口）           */
/* ------------------------------------------------------------------ */

async function reconcileTask(store: TaskRunStore, runId: string, args: ParsedArgs, json: boolean): Promise<number> {
  const stepId = typeof args.flags.step === 'string' ? args.flags.step : undefined;
  const note = typeof args.flags.note === 'string' ? args.flags.note : undefined;
  const decisions: ReconcileDecision[] = [];
  if (flagBool(args.flags, 'confirm-done')) decisions.push('confirm_done');
  if (flagBool(args.flags, 'confirm-retry')) decisions.push('confirm_retry');
  if (flagBool(args.flags, 'block')) decisions.push('block');
  if (decisions.length > 1) {
    throw new ForgeError('CONFIG_INVALID', '--confirm-done / --confirm-retry / --block 只能选一个');
  }

  // 无决定：展示待核对清单（原因、工具、验收规则、下游影响面），退出码 0
  if (decisions.length === 0) {
    const analysis = await analyzeTaskRun(store, runId);
    if (json) {
      stdout.write(JSON.stringify({ runId, verdict: analysis.verdict, reconcile: analysis.reconcile_step_ids, steps: analysis.steps, next_actions: analysis.next_actions }, null, 2) + '\n');
      return 0;
    }
    stdout.write(`待核对的步骤（${analysis.reconcile_step_ids.length}）：\n`);
    for (const st of analysis.steps) {
      if (st.classification !== 'needs_reconciliation' && st.classification !== 'failed') continue;
      stdout.write(`  ${st.step_id}  [${st.status}] ${st.description}\n`);
      stdout.write(`    原因: ${st.reason}\n`);
      stdout.write(`    工具: ${st.required_tools.join(', ') || '(无)'}  验收: ${JSON.stringify(st.verification)}\n`);
      stdout.write(`    下游受影响步骤: ${st.downstream_step_ids.join(', ') || '(无)'}\n`);
    }
    if (analysis.worktree.path) stdout.write(`worktree  ${analysis.worktree.path}\n`);
    stdout.write('\n决定方式：\n');
    for (const a of analysis.next_actions) stdout.write(`  ${a}\n`);
    return 0;
  }

  // 有决定：必须指定步骤
  if (!stepId) {
    throw new ForgeError('CONFIG_INVALID', '使用 --confirm-done / --confirm-retry / --block 时必须提供 --step <step_id>');
  }
  const decision = decisions[0]!;
  const result = await applyReconcileDecision(store, runId, stepId, decision, note);
  if (json) {
    stdout.write(JSON.stringify({ runId, decision, ...result }, null, 2) + '\n');
  } else {
    const label = decision === 'confirm_done' ? '已确认完成（人工背书）' : decision === 'confirm_retry' ? '已确认外部状态，恢复时将重新执行' : '已阻塞';
    stdout.write(`${stepId}: ${label}\n`);
    stdout.write(`下游受影响步骤: ${result.affected_downstream.join(', ') || '(无)'}\n`);
    stdout.write(`继续执行: forgex task resume ${runId}\n`);
  }
  return 0;
}

/* ------------------------------------------------------------------ */
/* resume：安全恢复（委托 run --resume，全部前置校验在那里执行）         */
/* ------------------------------------------------------------------ */

async function resumeTask(runId: string, args: ParsedArgs, cwd: string): Promise<number> {
  const { runCommand } = await import('./run.js');
  // 把 task resume 转成 run --resume：<runId>（无 prompt；诊断失败返回非零）
  const resumedArgs = {
    command: 'run',
    positionals: [],
    flags: { ...args.flags, resume: runId },
  } satisfies ParsedArgs;
  return await runCommand(resumedArgs, { cwd });
}

/* ------------------------------------------------------------------ */
/* diff                                                               */
/* ------------------------------------------------------------------ */

async function diffTask(
  store: TaskRunStore,
  configuredRoot: string,
  runId: string,
  args: ParsedArgs,
  json: boolean,
): Promise<number> {
  const record = requireWorktreeRecord(store, configuredRoot, runId);
  // 分页参数：--patch-offset 从上一段的 patchNextOffsetBytes 续看，--max-bytes 控制单页字节数
  const patchOffsetBytes = readByteCount(args.flags['patch-offset'], '--patch-offset');
  const maxPatchBytes = readByteCount(args.flags['max-bytes'], '--max-bytes');
  if (maxPatchBytes !== undefined && maxPatchBytes <= 0) {
    throw new ForgeError('CONFIG_INVALID', '--max-bytes 必须是正整数');
  }
  const diff = await readWorktreeDiff(record, {
    ...(patchOffsetBytes !== undefined ? { patchOffsetBytes } : {}),
    ...(maxPatchBytes !== undefined ? { maxPatchBytes } : {}),
  });

  if (json) {
    stdout.write(JSON.stringify(diff, null, 2) + '\n');
    return 0;
  }

  stdout.write(`runId      ${diff.runId}\n`);
  stdout.write(`worktree   ${diff.path}\n`);
  stdout.write(`分支       ${diff.branch}（基线 ${diff.baseCommit.slice(0, 8)}，HEAD ${diff.head.slice(0, 8)}）\n`);

  if (diff.files.length === 0) {
    stdout.write('\n没有变更：worktree 与基线一致。\n');
    return 0;
  }

  stdout.write(`\n变更文件（${diff.files.length}）：\n`);
  for (const file of diff.files) {
    stdout.write(`  ${pad(file.status, 11)} ${file.path}\n`);
  }
  if (diff.untrackedCount > 0) {
    stdout.write(`\n注意：其中 ${diff.untrackedCount} 个未跟踪文件不会出现在下面的 patch 里（git 不追踪它们）。\n`);
  }

  if (diff.stat) stdout.write(`\n统计：\n${indent(diff.stat, '  ')}\n`);

  if (flagBool(args.flags, 'patch')) {
    if (diff.patchTruncated) {
      stdout.write(`\n补丁（分页 ${diff.patchOffsetBytes}–${diff.patchNextOffsetBytes} / 共 ${diff.patchTotalBytes} 字节）：\n`);
      stdout.write(`${diff.patch}\n`);
      // 截断的补丁只是片段：必须显式告诉用户"还没看完"，并给出续看命令（18·Z5）
      stdout.write(
        `\n⚠ 补丁未看完：这只是片段，不得据此整份合并或判定改动范围。\n`
        + `  继续查看：forgex task diff ${runId} --patch --patch-offset ${diff.patchNextOffsetBytes}\n`
        + `  （已看 ${diff.patchNextOffsetBytes} / ${diff.patchTotalBytes} 字节，剩余 ${diff.patchTotalBytes - diff.patchNextOffsetBytes} 字节）\n`,
      );
    } else {
      const head = diff.patchOffsetBytes > 0 ? `（分页 ${diff.patchOffsetBytes}–${diff.patchTotalBytes}，已到末尾）` : '';
      stdout.write(`\n补丁${head}：\n${diff.patch}\n`);
    }
  } else if (!flagBool(args.flags, 'stat')) {
    stdout.write('\n加 --patch 查看补丁，加 --stat 只看统计。大改动用 --patch-offset 分页审阅。\n');
  }
  return 0;
}

/** 解析字节数参数：非法输入直接报参数错误，不静默按默认值跑 */
function readByteCount(raw: string | boolean | undefined, flag: string): number | undefined {
  if (raw === undefined || raw === false) return undefined;
  if (raw === true) throw new ForgeError('CONFIG_INVALID', `${flag} 需要一个字节数，例如 ${flag} 65536`);
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new ForgeError('CONFIG_INVALID', `${flag} 需要非负整数，收到 ${String(raw)}`);
  }
  return parsed;
}

/* ------------------------------------------------------------------ */
/* clean                                                              */
/* ------------------------------------------------------------------ */

async function cleanTask(
  store: TaskRunStore,
  configuredRoot: string,
  runId: string,
  force: boolean,
  json: boolean,
): Promise<number> {
  const record = requireWorktreeRecord(store, configuredRoot, runId);
  const removed = await removeReviewWorktree(record, { root: configuredRoot, force });

  if (json) {
    stdout.write(JSON.stringify({ runId, ...removed }, null, 2) + '\n');
  } else {
    stdout.write(`已删除 worktree: ${removed.path}\n`);
    stdout.write(`已删除分支: ${removed.branch}\n`);
    stdout.write(`任务记录保留：forgex task show ${runId}\n`);
  }
  return 0;
}

/* ------------------------------------------------------------------ */
/* bg：结果未知的后台任务管理入口                                     */
/* ------------------------------------------------------------------ */

/**
 * `unknown` 表示"运行时重启时任务仍在跑，副作用结果无法确认"。
 * 设计上它只能由人确认放弃（BackgroundTaskManager.stopTask 是唯一出口），
 * 交互终端里由模型调 background_stop 完成；CI/无人值守场景没有这个交互，
 * 因此这里提供一个显式、带审计的 `--confirm-unknown`。
 *
 * 安全约束：不带 flag 时只报告，绝不改动状态；发现 unknown 时返回 1，
 * 让 CI 明确失败而不是"带病继续"。
 */
export async function backgroundTasksCommand(dbPath: string, args: ParsedArgs, json: boolean): Promise<number> {  const manager = new BackgroundTaskManager({ outputDir: join(dirname(dbPath), 'background') });
  const confirm = flagBool(args.flags, 'confirm-unknown');
  // 记录是追加落盘的；恢复时"仍在运行/排队"的会统一升级为 unknown
  manager.restore();
  const all = manager.listTasks({ includeTerminal: true });
  const unknown = all.filter((task) => task.status === 'unknown');
  const active = all.filter((task) => task.status === 'running' || task.status === 'queued');
  const confirmed: string[] = [];

  if (confirm) {
    for (const task of unknown) {
      if (await manager.stopTask(task.id, 'forgex task bg --confirm-unknown（非交互确认放弃）')) {
        confirmed.push(task.id);
      }
    }
  }
  await manager.close();

  if (json) {
    stdout.write(JSON.stringify({
      unknown: unknown.map((task) => ({ id: task.id, toolName: task.toolName, createdAt: task.createdAt })),
      active,
      confirmed,
    }, null, 2) + '\n');
  } else if (unknown.length === 0) {
    stdout.write(active.length > 0 ? `没有结果未知的后台任务；仍有 ${active.length} 个任务在运行/排队。\n` : '没有结果未知的后台任务。\n');
  } else if (confirm) {
    stdout.write(`已确认放弃 ${confirmed.length} 个结果未知的后台任务（记录已写入 background 事件日志）：\n`);
    for (const id of confirmed) stdout.write(`  ${id}\n`);
  } else {
    stdout.write(`发现 ${unknown.length} 个结果未知的后台任务（运行时重启时仍在执行，副作用无法确认）：\n`);
    for (const task of unknown) stdout.write(`  ${pad(task.id, 22)} ${task.toolName}\n`);
    stdout.write('\n先核对实际结果（例如查服务端状态、看日志）；确认作业没有生效后再执行：\n');
    stdout.write('  forgex task bg --confirm-unknown\n');
    return 1;
  }
  return 0;
}

/* ------------------------------------------------------------------ */
/* 辅助                                                               */
/* ------------------------------------------------------------------ */

function requireRunId(runId: string | undefined): string {
  if (!runId) {
    throw new ForgeError('CONFIG_INVALID', `缺少 runId\n\n${USAGE}`);
  }
  return runId;
}

function requireRun(store: TaskRunStore, runId: string): TaskRunSummary {
  const run = store.getRunSummary(runId);
  if (!run) {
    throw new ForgeError('WORKTREE_NOT_FOUND', `找不到任务记录: ${runId}`);
  }
  return run;
}

/** 从数据库记录重建 worktree 句柄；记录不完整时拒绝而不是猜 */
function requireWorktreeRecord(store: TaskRunStore, configuredRoot: string, runId: string): ReviewWorktreeRecord {
  const run = requireRun(store, runId);
  if (run.isolation !== 'worktree') {
    throw new ForgeError(
      'WORKTREE_NOT_FOUND',
      `任务 ${runId} 是原地执行的，没有 worktree 产物（隔离方式：${run.isolation}）`,
      { details: { runId, isolation: run.isolation } },
    );
  }
  if (!run.worktreePath || !run.worktreeBranch || !run.baseCommit) {
    throw new ForgeError(
      'WORKTREE_NOT_FOUND',
      `任务 ${runId} 标记为 worktree 隔离，但记录里缺少路径/分支/基线信息，拒绝操作`,
      { details: { runId, worktreePath: run.worktreePath, branch: run.worktreeBranch, baseCommit: run.baseCommit } },
    );
  }
  return {
    runId,
    repoRoot: run.workspace,
    // 用记录里的根目录做归属判定；与当前配置不一致时由 removeReviewWorktree 拒绝
    root: run.worktreeRoot ?? configuredRoot,
    path: run.worktreePath,
    branch: run.worktreeBranch,
    baseCommit: run.baseCommit,
    ...(run.worktreePathHash ? { pathHash: run.worktreePathHash } : {}),
  };
}

function pad(text: string, width: number): string {
  // 中文按 2 个显示宽度算，避免表格错位
  const displayWidth = [...text].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);
  return text + ' '.repeat(Math.max(0, width - displayWidth));
}

function truncate(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`;
}

function indent(text: string, prefix: string): string {
  return text.split('\n').map((line) => `${prefix}${line}`).join('\n');
}
