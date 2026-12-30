/**
 * BudgetPolicy：统一任务预算账本与子代理资源限制的可插拔策略。
 *
 * 将原先内联在 AgentLoop 中的预算与准入逻辑收口为独立 LoopPolicy：
 *  - 迭代次数预算（TaskBudgetController.recordIteration + maxIterations + onModelRequest 钩子）
 *  - 模型请求准入与两阶段 Token 预留（canAfford / reserveTokens / settleTokens / releaseTokens）
 *  - 工具调用次数预算（TaskBudgetController.recordToolCalls + beforeToolCalls 钩子）
 *
 * 释放保证：AgentLoop 在模型请求异常、取消或后置准入拒绝时，必定调用 release() 归还预留额度。
 */
import {
  ForgeError,
  type BudgetTokenReservation,
  type TaskBudgetController,
} from '@forgex/shared';
import { toToolErrorInfo } from '../loop/tool-messages.js';
import type { LoopPolicy, LoopPolicyDirective } from './types.js';

const MIN_OUTPUT_HEADROOM_TOKENS = 256;

export interface BudgetPolicyOptions {
  /** 分层任务预算账本（Task / Agent / Worker 共享）。 */
  budgetLedger?: TaskBudgetController;
  /** 显式单轮最大迭代次数；未设置表示不限制。 */
  maxIterations?: number;
  /** 每次迭代进入模型请求前的钩子（如 SubAgentRunner.ResourceLimiter）。 */
  onModelRequest?: (iteration: number) => void;
  /** 每次模型响应返回真实用量后的钩子。 */
  onModelUsage?: (totalTokens: number) => void;
  /** 工具批量执行前的自定义名额检查（返回 false 表示预算不足）。 */
  beforeToolCalls?: (count: number) => boolean;
}

/** 创建统一预算与准入控制策略。 */
export function createBudgetPolicy(options: BudgetPolicyOptions = {}): LoopPolicy {
  const maxIterations = options.maxIterations === undefined
    ? undefined
    : Math.max(1, Math.floor(options.maxIterations));

  return {
    id: 'budget',

    beforeIteration(ctx): LoopPolicyDirective | void {
      const ledger = options.budgetLedger ?? ctx.budgetLedger;
      if (ledger && !ledger.recordIteration()) {
        const error = new ForgeError('BUDGET_EXCEEDED', ledger.exceededReason ?? '任务预算耗尽');
        return {
          action: 'stop',
          reason: 'error',
          error: toToolErrorInfo(error),
        };
      }

      if (maxIterations !== undefined && ctx.iteration > maxIterations) {
        ctx.events.emit({
          type: 'notice',
          level: 'warn',
          message: `已达到显式设置的最大迭代次数 ${maxIterations}，本轮未完成`,
          ts: Date.now(),
        });
        return {
          action: 'stop',
          reason: 'max_iterations',
        };
      }

      if (ctx.signal.aborted) {
        return { action: 'stop', reason: 'aborted' };
      }

      options.onModelRequest?.(ctx.iteration);
      if (ctx.signal.aborted) {
        return { action: 'stop', reason: 'aborted' };
      }
      return undefined;
    },

    beforeModelRequest(ctx) {
      const ledger = options.budgetLedger ?? ctx.budgetLedger;
      const estimatedPrompt = ctx.requestContext.admissionEstimate
        ?? Math.ceil(ctx.requestContext.estimatedInput * ctx.estimateFactor);
      const remaining = ledger?.remainingTokens?.();
      const allowedOutput = remaining === undefined
        ? undefined
        : Math.min(ctx.maxOutputTokens, Math.floor(remaining - estimatedPrompt));

      let insufficient = ledger?.canAfford
        ? !ledger.canAfford(estimatedPrompt + MIN_OUTPUT_HEADROOM_TOKENS)
        : allowedOutput !== undefined && allowedOutput < MIN_OUTPUT_HEADROOM_TOKENS;

      let reservation: BudgetTokenReservation | null = null;
      if (!insufficient && ledger?.reserveTokens) {
        reservation = ledger.reserveTokens(estimatedPrompt + MIN_OUTPUT_HEADROOM_TOKENS);
        if (!reservation) insufficient = true;
      }

      if (insufficient) {
        const error = new ForgeError(
          'BUDGET_EXCEEDED',
          'token budget insufficient before model request (estimated prompt + minimum output)',
        );
        return {
          action: 'stop',
          reason: 'error',
          stopCause: 'token_admission',
          error: toToolErrorInfo(error),
        };
      }

      return {
        ...(allowedOutput !== undefined && allowedOutput < ctx.maxOutputTokens
          ? { maxOutputTokens: allowedOutput }
          : {}),
        settle(usage): LoopPolicyDirective | void {
          options.onModelUsage?.(usage.totalTokens);
          if (
            ledger
            && !(reservation
              ? (ledger.settleTokens?.(reservation, usage.totalTokens) ?? ledger.recordTokens(usage.totalTokens))
              : ledger.recordTokens(usage.totalTokens))
          ) {
            const error = new ForgeError('BUDGET_EXCEEDED', ledger.exceededReason ?? '任务 Token 预算耗尽');
            return {
              action: 'stop',
              reason: 'error',
              error: toToolErrorInfo(error),
            };
          }
          return undefined;
        },
        release() {
          if (reservation) {
            ledger?.releaseTokens?.(reservation);
            reservation = null;
          }
        },
      };
    },

    beforeToolCalls(ctx): LoopPolicyDirective | void {
      const ledger = options.budgetLedger ?? ctx.budgetLedger;
      const count = ctx.toolCalls.length;
      if (
        (ledger && !ledger.recordToolCalls(count))
        || (options.beforeToolCalls && !options.beforeToolCalls(count))
      ) {
        return {
          action: 'stop',
          reason: 'aborted',
          syntheticToolError: {
            code: 'SUBAGENT_BUDGET_EXCEEDED',
            message: '工具调用预算不足，未执行',
            countAsToolCalls: false,
          },
        };
      }
      return undefined;
    },
  };
}
