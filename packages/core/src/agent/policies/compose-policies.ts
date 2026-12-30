/**
 * 多策略组合辅助函数。
 *
 * 强制执行两项核心安全/资源不变量：
 *  1. 工具权限只能向下收窄：任何策略的 narrowTools 结果都会与 availableTools 取交集，
 *     绝不能向模型暴露不在 allowedTools 范围内的工具。
 *  2. 准入预留原子释放：多策略串联执行 beforeModelRequest 时，若后置策略拒绝或抛错，
 *     前置策略已获得的预留会立即调用 release()，避免并发额度永久泄露。
 */
import type { ChatResponse, ModelToolSpec } from '@forgex/models';
import type { ChatMessage, RequestTokenBreakdown } from '@forgex/shared';
import type {
  LoopPolicy,
  LoopPolicyContext,
  LoopPolicyDirective,
  ModelRequestAdmission,
} from './types.js';

export interface ComposedRequestPreparation {
  toolSpecs: ModelToolSpec[];
  projectMessages?: (messages: readonly ChatMessage[]) => ChatMessage[];
  estimateFactor?: number;
  bufferDeltas: boolean;
}

export interface ComposedAdmissionHandle {
  maxOutputTokens?: number;
  settle(usage: ChatResponse['usage']): LoopPolicyDirective | void;
  release(): void;
}

function isStopDirective(
  value: ModelRequestAdmission | Extract<LoopPolicyDirective, { action: 'stop' }> | void,
): value is Extract<LoopPolicyDirective, { action: 'stop' }> {
  return Boolean(value && typeof value === 'object' && 'action' in value && value.action === 'stop');
}

/**
 * 组合所有策略的 prepareRequest 结果。
 * 保证 toolSpecs 始终是 ctx.availableTools 的子集（按工具名校验）。
 */
export function composeRequestPreparation(
  policies: ReadonlyArray<LoopPolicy>,
  ctx: LoopPolicyContext,
): ComposedRequestPreparation {
  const allowedByName = new Map<string, ModelToolSpec>();
  for (const spec of ctx.availableTools) {
    allowedByName.set(spec.function.name, spec);
  }

  let currentTools: ModelToolSpec[] = [...ctx.availableTools];
  const projectors: Array<(messages: readonly ChatMessage[]) => ChatMessage[]> = [];
  let estimateFactor: number | undefined;
  let bufferDeltas = false;

  for (const policy of policies) {
    const prep = policy.prepareRequest?.(ctx);
    if (!prep) continue;

    if (prep.narrowTools) {
      const narrowed = prep.narrowTools(currentTools);
      const currentNames = new Set(currentTools.map((spec) => spec.function.name));
      const seen = new Set<string>();
      const nextTools: ModelToolSpec[] = [];
      for (const spec of narrowed) {
        const name = spec.function.name;
        if (!currentNames.has(name) || seen.has(name)) continue;
        const canonical = allowedByName.get(name);
        if (canonical) {
          seen.add(name);
          nextTools.push(canonical);
        }
      }
      currentTools = nextTools;
    }

    if (prep.projectMessages) {
      projectors.push(prep.projectMessages);
    }

    if (typeof prep.estimateFactor === 'number' && Number.isFinite(prep.estimateFactor) && prep.estimateFactor > 0) {
      estimateFactor = prep.estimateFactor;
    }

    if (prep.bufferDeltas) {
      bufferDeltas = true;
    }
  }

  const projectMessages = projectors.length === 0
    ? undefined
    : (messages: readonly ChatMessage[]): ChatMessage[] => {
        let current: readonly ChatMessage[] = messages;
        for (const project of projectors) {
          current = project(current);
        }
        return Array.isArray(current) ? [...current] : Array.from(current);
      };

  return {
    toolSpecs: currentTools,
    ...(projectMessages ? { projectMessages } : {}),
    ...(estimateFactor !== undefined ? { estimateFactor } : {}),
    bufferDeltas,
  };
}

/**
 * 串联执行所有策略的 beforeModelRequest 准入与预留。
 * 若任一策略返回 stop 或抛出异常，自动逆序释放先前所有已获取的预留。
 */
export async function acquireModelRequestAdmission(
  policies: ReadonlyArray<LoopPolicy>,
  ctx: LoopPolicyContext & {
    requestMessages: ReadonlyArray<ChatMessage>;
    toolSpecs: ReadonlyArray<ModelToolSpec>;
    requestContext: RequestTokenBreakdown;
    estimateFactor: number;
  },
): Promise<
  | { ok: true; handle: ComposedAdmissionHandle }
  | { ok: false; stop: Extract<LoopPolicyDirective, { action: 'stop' }> }
> {
  const acquired: ModelRequestAdmission[] = [];
  let maxOutputTokens: number | undefined;
  let released = false;

  const releaseAll = (): void => {
    if (released) return;
    released = true;
    for (let index = acquired.length - 1; index >= 0; index -= 1) {
      acquired[index]?.release?.();
    }
  };

  try {
    for (const policy of policies) {
      if (!policy.beforeModelRequest) continue;
      const decision = await policy.beforeModelRequest(ctx);
      if (!decision) continue;
      if (isStopDirective(decision)) {
        releaseAll();
        return { ok: false, stop: decision };
      }
      acquired.push(decision);
      if (
        typeof decision.maxOutputTokens === 'number'
        && Number.isFinite(decision.maxOutputTokens)
        && decision.maxOutputTokens > 0
      ) {
        maxOutputTokens = maxOutputTokens === undefined
          ? decision.maxOutputTokens
          : Math.min(maxOutputTokens, decision.maxOutputTokens);
      }
    }
  } catch (error) {
    releaseAll();
    throw error;
  }

  let settled = false;
  return {
    ok: true,
    handle: {
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      settle(usage: ChatResponse['usage']): LoopPolicyDirective | void {
        if (settled) return undefined;
        settled = true;
        released = true;
        for (const admission of acquired) {
          const directive = admission.settle?.(usage);
          if (directive && directive.action !== 'continue') return directive;
        }
        return undefined;
      },
      release: releaseAll,
    },
  };
}
