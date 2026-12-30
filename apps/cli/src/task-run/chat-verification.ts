/**
 * 交互式聊天轮次的「确定性验证 → 定点修复」闭环。
 *
 * 为什么存在：交互式 plain/TUI 聊天直接调用 Agent.run，改完即结束，
 * 不像任务流水线那样有质量门禁——曾经因此把编译不过、测试红的改动交付出去。
 * 这里复用 ProductionQualityGate 与 gate-repair：确定性检查优先（有 ground truth），
 * 红则把真实报错交给同一 Agent 定点修复一次，再重跑门禁。review 只作为后续补刀，
 * 不替代确定性检查。
 */
import type { QGResult } from './production-quality-gate.js';
import { assessGateRepair, buildGateRepairPrompt } from './gate-repair.js';

export type ChatVerifyMode = 'off' | 'confirm' | 'auto';

/** 命中即视为「本轮改动了源码」的工具；只有改过源码才值得跑验证。 */
export const EDIT_TOOLS: ReadonlySet<string> = new Set([
  'edit_file',
  'edit_file_hashline',
  'write_file',
  'apply_workspace_edit',
]);

/** 最小化的门禁契约，便于注入假实现做单测。 */
export interface VerificationGate {
  run(options: { cwd: string; sessionId: string; signal: AbortSignal }): Promise<QGResult>;
}

export interface ChatVerificationDeps {
  mode: ChatVerifyMode;
  signal: AbortSignal;
  /** 本轮用户指令，写入修复提示词让 Agent 知道原始目标 */
  task: string;
  workspace: string;
  sessionId: string;
  gate: VerificationGate;
  /** 用修复提示词驱动一次 Agent 回合（返回其结束原因） */
  repairTurn: (prompt: string) => Promise<{ reason: string }>;
  /** 门禁通过后的只读审查补刀（可选；提供即启用），失败不影响门禁结论 */
  review?: () => Promise<{ reason: string }>;
  /** mode=confirm 时用于询问；缺省时 confirm 模式直接跳过 */
  confirm?: () => Promise<boolean>;
  log: (line: string) => void;
}

export interface ChatVerificationOutcome {
  /** 是否真的跑了门禁（off/confirm 拒绝/未验证都可能是 false 之外的组合） */
  ran: boolean;
  verdict?: QGResult['verdict'];
  /** 是否尝试过把失败交给 Agent 修复 */
  repaired: boolean;
  /** 是否跑过审查补刀 */
  reviewed: boolean;
}

export async function runChatVerification(deps: ChatVerificationDeps): Promise<ChatVerificationOutcome> {
  if (deps.mode === 'off') return { ran: false, repaired: false, reviewed: false };

  if (deps.mode === 'confirm') {
    if (!deps.confirm || !(await deps.confirm())) return { ran: false, repaired: false, reviewed: false };
  }

  const { gate, workspace, sessionId, signal } = deps;
  deps.log('[验证] 检测到源码改动，运行质量门禁（build/typecheck/test）…\n');

  let result = await gate.run({ cwd: workspace, sessionId, signal });

  if (result.verdict === 'unverified') {
    deps.log('[验证] 未发现可运行的测试/构建命令，本轮未验证（不等于通过）。\n');
    return { ran: true, verdict: 'unverified', repaired: false, reviewed: false };
  }

  let repaired = false;
  if (result.verdict === 'failed') {
    const decision = assessGateRepair(result, { enabled: true, aborted: signal.aborted });
    if (!decision.eligible) {
      deps.log(`[验证] 门禁失败，且无法安全自动修复：${decision.reason}\n`);
      return { ran: true, verdict: 'failed', repaired: false, reviewed: false };
    }

    deps.log('[验证] 门禁失败，把失败证据交给 Agent 定点修复一次…\n');
    const repair = await deps.repairTurn(buildGateRepairPrompt(decision, { task: deps.task, workspace }));
    if (repair.reason !== 'completed' || signal.aborted) {
      deps.log(`[验证] 修复回合未正常完成（${repair.reason}），不重跑门禁。\n`);
      return { ran: true, verdict: 'failed', repaired: false, reviewed: false };
    }

    deps.log('[验证] 重跑门禁确认修复结果…\n');
    result = await gate.run({ cwd: workspace, sessionId, signal });
    repaired = true;
    if (result.verdict !== 'passed') {
      deps.log('[验证] 修复后门禁仍未通过，请查看上方失败阶段。\n');
      return { ran: true, verdict: result.verdict, repaired, reviewed: false };
    }
  }

  deps.log('[验证] 质量门禁通过。\n');

  let reviewed = false;
  if (deps.review) {
    deps.log('[验证] 执行只读代码审查补刀…\n');
    try {
      const review = await deps.review();
      reviewed = review.reason === 'completed';
      if (!reviewed) deps.log(`[验证] 审查补刀未完成（${review.reason}）。\n`);
    } catch (err) {
      deps.log(`[验证] 审查补刀异常（不影响门禁结论）：${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  return { ran: true, verdict: result.verdict, repaired, reviewed };
}
