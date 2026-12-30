/**
 * ProgressGuardPolicy：封装 ProgressDetector 的可插拔防停滞策略。
 *
 * 支持两种档位（profile）：
 *  - 'standard'（默认）：保留全部维度（exact_repeat / cycle / file_reread / repeated_error / token_budget / time_budget），
 *    适合受控任务执行；
 *  - 'minimal'：适合开放对话（chat / rpc），保留 exact_repeat、cycle 与预算硬约束，
 *    放宽探索性文件重读（关闭 file_reread）并提高 repeated_error 容忍度。
 */
import { ForgeError } from '@forgex/shared';
import { callShapeSignature, callSignature, safeParse } from '../loop/tool-signatures.js';
import { toToolErrorInfo } from '../loop/tool-messages.js';
import {
  ProgressDetector,
  extractReadPaths,
  type ProgressDetectorOptions,
} from '../progress-detector.js';
import type { LoopPolicy, LoopPolicyDirective } from './types.js';

export type ProgressGuardProfile = 'standard' | 'minimal';

export interface ProgressGuardPolicyOptions extends ProgressDetectorOptions {
  /** 停滞检测档位，默认 'standard'。 */
  profile?: ProgressGuardProfile;
}

/** 创建可插拔的执行进展与防死循环策略。 */
export function createProgressGuardPolicy(options: ProgressGuardPolicyOptions = {}): LoopPolicy {
  const profile: ProgressGuardProfile = options.profile ?? 'standard';
  const detectorOptions: ProgressDetectorOptions = {
    ...options,
    ...(profile === 'minimal' && options.errorRepeatThreshold === undefined
      ? { errorRepeatThreshold: 5 }
      : {}),
  };

  let progress = new ProgressDetector(detectorOptions);

  return {
    id: 'progress-guard',

    beforeRun() {
      progress = new ProgressDetector(detectorOptions);
    },

    beforeIteration(ctx): LoopPolicyDirective | void {
      const budgetStall = progress.checkBudget();
      if (!budgetStall) return undefined;
      ctx.logger?.warn('执行预算耗尽，终止本轮', { dimension: budgetStall.dimension });
      ctx.events.emit({
        type: 'notice',
        level: 'warn',
        message: `执行预算耗尽（${budgetStall.dimension}）：${budgetStall.message}`,
        ts: Date.now(),
      });
      const error = new ForgeError('BUDGET_EXCEEDED', budgetStall.message);
      return {
        action: 'stop',
        reason: 'error',
        error: toToolErrorInfo(error),
      };
    },

    afterModelResponse(ctx) {
      progress.addTokens(ctx.response.usage.totalTokens);
      return undefined;
    },

    beforeToolCalls(ctx): LoopPolicyDirective | void {
      const readFiles = profile === 'minimal'
        ? []
        : ctx.toolCalls.flatMap((call) => extractReadPaths(call.function.name, safeParse(call.function.arguments)));
      const stall = progress.observeCalls({
        signatures: ctx.toolCalls.map(callSignature),
        shapeSignatures: ctx.toolCalls.map(callShapeSignature),
        toolNames: ctx.toolCalls.map((call) => call.function.name),
        readFiles,
      });
      if (!stall) return undefined;
      ctx.logger?.warn('检测到执行停滞，终止本轮', { dimension: stall.dimension, message: stall.message });
      ctx.events.emit({
        type: 'notice',
        level: 'warn',
        message: `检测到执行停滞（${stall.dimension}）：${stall.message}`,
        ts: Date.now(),
      });
      const code = stall.dimension === 'exact_repeat' || stall.dimension === 'cycle'
        ? 'LOOP_DETECTED'
        : 'PROGRESS_STALLED';
      return {
        action: 'stop',
        reason: 'loop_detected',
        syntheticToolError: {
          code,
          message: '检测到重复或停滞，已中止执行',
          countAsToolCalls: true,
        },
      };
    },

    afterToolResults(ctx): LoopPolicyDirective | void {
      ctx.results.forEach((result, index) => {
        progress.observeFileEvidence(ctx.toolCalls[index]!.function.name, result);
      });
      const errorStall = progress.observeResults(
        ctx.results.map((result) => ({
          ok: result.ok,
          summary: result.summary,
          error: result.error,
        })),
      );
      if (!errorStall) return undefined;
      ctx.logger?.warn('检测到重复错误，终止本轮', { dimension: errorStall.dimension, message: errorStall.message });
      ctx.events.emit({
        type: 'notice',
        level: 'warn',
        message: `检测到执行停滞（${errorStall.dimension}）：${errorStall.message}`,
        ts: Date.now(),
      });
      return {
        action: 'stop',
        reason: 'loop_detected',
      };
    },
  };
}
