/**
 * Provider 错误归一（审计项 03·M4）。
 *
 * 三个协议适配器（OpenAI 兼容 / OpenAI Responses / Anthropic Messages）
 * 各自手写了同一套故障分类，历史上出现过 429 在一个协议里可重试、在另一个
 * 协议里不可重试的分裂。这里把它收成单一实现：
 *   - 用户取消 → PROVIDER_ABORTED（永不重试、永不换模型）
 *   - 本地超时   → PROVIDER_TIMEOUT（仅在未吐出增量时重试）
 *   - 网络/未知  → PROVIDER_ERROR（仅在未吐出增量时重试）
 *   - HTTP 状态  → 429 一律 PROVIDER_RATE_LIMIT 可重试；5xx 可重试；其余不可重试
 *
 * 约定：已经吐出过增量（emittedAny）之后，任何可重试错误都降级为不可重试，
 * 否则调用方会拿到重复内容。
 */
import { ForgeError } from '@forgex/shared';

/** 网络层异常的归一上下文。 */
export interface ProviderFailureContext {
  /** 协议显示名，用于错误消息前缀 */
  provider: string;
  /** 本次请求配置的超时毫秒数（仅用于文案） */
  timeoutMs: number;
  /** AbortSignal 来自用户取消 */
  userAborted: boolean;
  /** 本地计时器判定超时 */
  timedOut: boolean;
  /** 是否已经向调用方吐出过增量 */
  emittedAny: boolean;
}

/** HTTP 状态码归一结果。 */
export interface ProviderHttpFacts {
  code: 'PROVIDER_RATE_LIMIT' | 'PROVIDER_ERROR';
  retryable: boolean;
  /** 常见误配的可读提示（认证失败、路径错误等），调用方可直接拼进消息 */
  hint: string;
}

/** HTTP 状态 → 统一错误码与可重试性。 */
export function providerHttpFacts(status: number): ProviderHttpFacts {
  const retryable = status === 429 || status >= 500;
  const code = status === 429 ? 'PROVIDER_RATE_LIMIT' : 'PROVIDER_ERROR';
  const hint =
    status === 401 || status === 403
      ? '（模型服务认证失败，请检查 API Key 或网关授权）'
      : status === 404
        ? '（请检查 baseUrl 是否包含正确路径，如 /v1）'
        : '';
  return { code, retryable, hint };
}

/** 任意原因 → 统一 ForgeError（不再重复判断取消/超时/网络）。 */
export function normalizeProviderError(cause: unknown, ctx: ProviderFailureContext): ForgeError {
  const retryable = !ctx.emittedAny;
  if (ctx.userAborted) {
    return new ForgeError('PROVIDER_ABORTED', `${ctx.provider} 请求已被用户取消`, { cause });
  }
  if (ctx.timedOut) {
    return new ForgeError('PROVIDER_TIMEOUT', `${ctx.provider} 请求超时（${ctx.timeoutMs}ms）`, {
      retryable,
      cause,
    });
  }
  return new ForgeError('PROVIDER_ERROR', `${ctx.provider} 请求失败: ${describeCause(cause)}`, {
    retryable,
    cause,
  });
}

/** 有界的、可脱敏的异常描述。 */
export function describeCause(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === 'string') return cause;
  return String(cause);
}
