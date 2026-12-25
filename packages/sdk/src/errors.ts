/**
 * Stable error type exposed by the ForgeX SDK.
 *
 * 宿主分支判断只依赖 `code`（与内部 `ErrorCode` 同一套取值），
 * `details` 用于结构化诊断，`cause` 保留原始错误便于本地排查。
 */
import { ForgeError, redactText } from '@forgex/shared';

export class ForgeXError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  /** 结构化诊断信息（已脱敏）；宿主可直接读取，不必解析 message。 */
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    options: { cause?: unknown; retryable?: boolean; details?: Record<string, unknown> } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'ForgeXError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    if (options.details) this.details = options.details;
  }
}

/**
 * 把内部错误映射成 SDK 稳定错误（04·S3）。
 *
 * 保留 code / retryable / details / cause：宿主靠 `code` 区分"权限拒绝"（`POLICY_DENIED`、
 * `APPROVAL_DENIED`）与"工具失败"（`TOOL_FAILED`），只保留 message 会让两者退化成一段文本。
 */
export function toForgeXError(error: unknown): ForgeXError {
  if (error instanceof ForgeXError) return error;
  if (error instanceof ForgeError) {
    const details = redactDetails(error.details, redactText);
    return new ForgeXError(error.code, redactText(error.message), {
      cause: error,
      retryable: error.retryable,
      ...(details ? { details } : {}),
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new ForgeXError('SDK_ERROR', redactText(message), { cause: error });
}

const MAX_DETAIL_DEPTH = 3;

/** 只脱敏字符串值，保留 keys/数字/布尔，避免把诊断信息整块打掉。 */
export function redactDetails(
  details: Record<string, unknown> | undefined,
  redact: (text: string) => string,
  depth = 0,
): Record<string, unknown> | undefined {
  if (!details) return undefined;
  if (depth > MAX_DETAIL_DEPTH) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (typeof value === 'string') out[key] = redact(value);
    else if (typeof value === 'number' || typeof value === 'boolean' || value === null) out[key] = value;
    else if (Array.isArray(value)) {
      out[key] = value.map((item) =>
        typeof item === 'string' ? redact(item)
          : item && typeof item === 'object' && !Array.isArray(item)
            ? redactDetails(item as Record<string, unknown>, redact, depth + 1)
            : item,
      );
    } else if (value && typeof value === 'object') {
      const nested = redactDetails(value as Record<string, unknown>, redact, depth + 1);
      if (nested) out[key] = nested;
    }
  }
  return out;
}
