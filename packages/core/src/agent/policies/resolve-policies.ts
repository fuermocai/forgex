/**
 * 策略装配与兼容适配器。
 *
 * 固定内置策略槽位顺序，确保无论调用方通过新式 policies 数组还是旧平铺选项传入，
 * 关键执行顺序始终保持一致：
 *   1. scoped-coding  （任务编码收敛、源码投影、写前检查）
 *   2. progress-guard （停滞与死循环检测）
 *   3. budget         （迭代/Token 准入与预留/工具调用配额）
 *   4. advisor        （独立审查与反馈回灌）
 *   5. 其余自定义策略  （按调用方注册顺序）
 */
import type { CodingVerificationCommand, TaskBudgetController } from '@forgex/shared';
import type { Advisor } from '../advisor.js';
import { createAdvisorPolicy } from './advisor-policy.js';
import { createBudgetPolicy } from './budget-policy.js';
import { createProgressGuardPolicy } from './progress-guard-policy.js';
import { createScopedCodingPolicy } from './scoped-coding-policy.js';
import type { LoopPolicy } from './types.js';

export interface ResolveLoopPoliciesInput {
  readonly instancePolicies: ReadonlyArray<LoopPolicy>;
  readonly runPolicies?: ReadonlyArray<LoopPolicy>;
  readonly repeatThreshold: number;
  readonly maxTokens: number;
  readonly maxDurationMs: number;
  readonly maxIterations?: number;
  readonly budgetLedger?: TaskBudgetController;
  readonly onModelRequest?: (iteration: number) => void;
  readonly onModelUsage?: (totalTokens: number) => void;
  readonly beforeToolCalls?: (count: number) => boolean;
  readonly advisor?: Advisor;
  readonly maxAdvisorFeedback: number;
  readonly contextProfile?: 'standard' | 'compact';
  readonly verificationCommands?: readonly CodingVerificationCommand[];
  readonly runtimeOwnsVerification?: boolean | 'plan';
  readonly stepReviewTarget?: string;
  readonly projectSourceHistory?: boolean;
  readonly initialSource?: { path: string; expectedHash: string };
  readonly runtimeCheckpoint?: CodingVerificationCommand & { target: string };
}

const BUILTIN_POLICY_IDS = new Set(['scoped-coding', 'progress-guard', 'budget', 'advisor']);

/** 组装单轮 AgentLoop.run() 的最终策略链（含旧平铺参数兼容）。 */
export function resolveLoopPolicies(input: ResolveLoopPoliciesInput): LoopPolicy[] {
  const explicit = [...input.instancePolicies, ...(input.runPolicies ?? [])];
  const explicitById = new Map<string, LoopPolicy>();
  const customPolicies: LoopPolicy[] = [];

  for (const policy of explicit) {
    if (BUILTIN_POLICY_IDS.has(policy.id)) {
      explicitById.set(policy.id, policy);
    } else {
      customPolicies.push(policy);
    }
  }

  const resolved: LoopPolicy[] = [];

  const scopedCoding = explicitById.get('scoped-coding')
    ?? (input.contextProfile === 'compact' || input.projectSourceHistory === true
      ? createScopedCodingPolicy({
          compact: input.contextProfile === 'compact',
          ...(input.verificationCommands ? { verificationCommands: input.verificationCommands } : {}),
          ...(input.runtimeOwnsVerification !== undefined
            ? { runtimeOwnsVerification: input.runtimeOwnsVerification }
            : {}),
          ...(input.stepReviewTarget ? { stepReviewTarget: input.stepReviewTarget } : {}),
          ...(input.projectSourceHistory !== undefined ? { projectSourceHistory: input.projectSourceHistory } : {}),
          ...(input.initialSource ? { initialSource: input.initialSource } : {}),
          ...(input.runtimeCheckpoint ? { runtimeCheckpoint: input.runtimeCheckpoint } : {}),
        })
      : undefined);
  if (scopedCoding) resolved.push(scopedCoding);

  resolved.push(
    explicitById.get('progress-guard')
      ?? createProgressGuardPolicy({
        repeatThreshold: input.repeatThreshold,
        maxTokens: input.maxTokens,
        maxDurationMs: input.maxDurationMs,
      }),
  );

  resolved.push(
    explicitById.get('budget')
      ?? createBudgetPolicy({
        ...(input.budgetLedger ? { budgetLedger: input.budgetLedger } : {}),
        ...(input.maxIterations !== undefined ? { maxIterations: input.maxIterations } : {}),
        ...(input.onModelRequest ? { onModelRequest: input.onModelRequest } : {}),
        ...(input.onModelUsage ? { onModelUsage: input.onModelUsage } : {}),
        ...(input.beforeToolCalls ? { beforeToolCalls: input.beforeToolCalls } : {}),
      }),
  );

  const advisor = explicitById.get('advisor')
    ?? (input.advisor
      ? createAdvisorPolicy({
          advisor: input.advisor,
          maxFeedback: input.maxAdvisorFeedback,
        })
      : undefined);
  if (advisor) resolved.push(advisor);

  resolved.push(...customPolicies);
  return resolved;
}
