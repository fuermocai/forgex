/** Stable error type exposed by the ForgeX SDK. */
export class ForgeXError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, options: { cause?: unknown; retryable?: boolean } = {}) {
    super(message, { cause: options.cause });
    this.name = 'ForgeXError';
    this.code = code;
    this.retryable = options.retryable ?? false;
  }
}
