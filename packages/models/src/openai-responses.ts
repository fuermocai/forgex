/**
 * OpenAI Responses API adapter for ChatGPT plan OAuth credentials.
 *
 * OAuth bearer tokens are sent only to OpenAI's fixed public API endpoint.
 */
import { ForgeError, estimateTokens, imageDataUrl, toolCallId, type ChatMessage, type Logger, type ToolCall } from '@forgex/shared';
import type { ChatRequest, ChatResponse, ModelConfig, ModelProvider, StreamHandlers, TokenUsage } from './types.js';

/** Dependencies for the Responses adapter, including a host-managed OAuth token source. */
export interface OpenAIResponsesOptions {
  config: ModelConfig;
  getAccessToken: () => Promise<string>;
  logger?: Logger;
  /** Test injection point; production uses the global fetch implementation. */
  fetchImpl?: typeof fetch;
}

interface ResponseToolCall {
  id: string;
  name: string;
  arguments: string;
}

interface ResponseEventState {
  content: string;
  calls: Map<number, ResponseToolCall>;
  usage?: TokenUsage;
  completed: boolean;
}

const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_ERROR_BODY = 2000;

/** Translates ForgeX chat and tool messages to OpenAI's Responses API. */
export class OpenAIResponsesProvider implements ModelProvider {
  readonly name: string;
  readonly config: Readonly<ModelConfig>;
  private readonly getAccessToken: () => Promise<string>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAIResponsesOptions) {
    const cfg = options.config;
    if (!cfg.model.trim()) throw new ForgeError('CONFIG_INVALID', 'Model name cannot be empty');
    if (!Number.isFinite(cfg.contextWindow) || cfg.contextWindow < 512) {
      throw new ForgeError('CONFIG_INVALID', 'contextWindow must be >= 512');
    }
    if (cfg.baseUrl.replace(/\/+$/, '') !== 'https://api.openai.com/v1') {
      throw new ForgeError('CONFIG_INVALID', 'ChatGPT plan credentials can only be used with https://api.openai.com/v1');
    }
    this.config = {
      ...cfg,
      protocol: 'openai-responses',
      baseUrl: 'https://api.openai.com/v1',
      timeoutMs: cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxRetries: 0,
      stream: true,
      maxOutputTokens: cfg.maxOutputTokens ?? 4096,
      name: cfg.name ?? 'OpenAI ChatGPT plan',
    };
    this.name = this.config.name ?? 'OpenAI ChatGPT plan';
    this.getAccessToken = options.getAccessToken;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async chat(request: ChatRequest, handlers: StreamHandlers = {}): Promise<ChatResponse> {
    if (!Array.isArray(request.messages) || request.messages.length === 0) {
      throw new ForgeError('CONFIG_INVALID', 'Request messages cannot be empty');
    }

    const timeoutController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, this.config.timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, timeoutController.signal]) : timeoutController.signal;
    let emittedAny = false;
    const state: ResponseEventState = { content: '', calls: new Map(), completed: false };

    try {
      const accessToken = await this.getAccessToken();
      const response = await this.fetchImpl(OPENAI_RESPONSES_URL, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
          accept: 'text/event-stream',
        },
        body: JSON.stringify(buildBody(this.config, request)),
        signal,
        redirect: 'error',
      }).catch((cause: unknown) => {
        if (request.signal?.aborted) throw new ForgeError('PROVIDER_ABORTED', 'Request was canceled by the user', { cause });
        if (timedOut) {
          throw new ForgeError('PROVIDER_TIMEOUT', `Model request timed out after ${this.config.timeoutMs}ms`, { cause });
        }
        throw new ForgeError('PROVIDER_ERROR', `Could not connect to OpenAI Responses API: ${errorMessage(cause)}`, { cause });
      });

      if (!response.ok) throw await httpError(response);
      if (!(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
        throw new ForgeError('PROVIDER_ERROR', 'OpenAI Responses API did not return a streaming response', { retryable: false });
      }
      await consumeStream(response, state, handlers, () => {
        emittedAny = true;
      });
      if (!state.completed) {
        throw new ForgeError('PROVIDER_ERROR', 'OpenAI Responses stream ended before response.completed', { retryable: false });
      }
      const calls = [...state.calls.entries()].sort(([left], [right]) => left - right).map(([, call]) => ({
        id: call.id,
        type: 'function' as const,
        function: { name: call.name, arguments: call.arguments || '{}' },
      }));
      return {
        message: {
          role: 'assistant',
          content: state.content.length > 0 ? state.content : null,
          ...(calls.length > 0 ? { tool_calls: calls } : {}),
        },
        finishReason: calls.length > 0 ? 'tool_calls' : 'stop',
        usage: state.usage ?? fallbackUsage(request.messages, state.content, calls),
        streamed: true,
      };
    } catch (error) {
      if (error instanceof ForgeError) {
        if (emittedAny && error.retryable) {
          throw new ForgeError(error.code, error.message, {
            retryable: false,
            details: { ...(error.details ?? {}), partialStream: true },
            cause: error,
          });
        }
        throw error;
      }
      if (request.signal?.aborted) throw new ForgeError('PROVIDER_ABORTED', 'Request was canceled by the user', { cause: error });
      if (timedOut) {
        throw new ForgeError('PROVIDER_TIMEOUT', `Model request timed out after ${this.config.timeoutMs}ms`, {
          retryable: !emittedAny,
          cause: error,
        });
      }
      throw new ForgeError('PROVIDER_ERROR', `OpenAI Responses request failed: ${errorMessage(error)}`, {
        retryable: !emittedAny,
        cause: error,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

function buildBody(config: Readonly<ModelConfig>, request: ChatRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: config.model,
    input: request.messages.flatMap(toInputItems),
    max_output_tokens: request.maxOutputTokens ?? config.maxOutputTokens,
    store: false,
    stream: true,
  };
  // Opt-in only; preserve the existing request for hosts without a cache key.
  if (config.promptCacheKey) body.prompt_cache_key = config.promptCacheKey;
  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      type: 'function',
      name: tool.function.name,
      description: tool.function.description,
      parameters: tool.function.parameters,
    }));
    body.tool_choice = 'auto';
  }
  return body;
}

function toInputItems(message: ChatMessage): Array<Record<string, unknown>> {
  if (message.role === 'tool') {
    if (!message.tool_call_id) {
      throw new ForgeError('CONFIG_INVALID', 'Tool result is missing its tool_call_id');
    }
    return [{ type: 'function_call_output', call_id: message.tool_call_id, output: message.content ?? '' }];
  }
  const items: Array<Record<string, unknown>> = [];
  if (message.role === 'user' && message.images && message.images.length > 0) {
    const content: Array<Record<string, unknown>> = [];
    if (message.content) content.push({ type: 'input_text', text: message.content });
    for (const image of message.images) content.push({ type: 'input_image', image_url: imageDataUrl(image) });
    items.push({ role: 'user', content });
  } else if (message.content !== null) {
    items.push({ role: message.role, content: message.content });
  }
  if (message.role === 'assistant') {
    for (const call of message.tool_calls ?? []) {
      items.push({
        type: 'function_call',
        call_id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
      });
    }
  }
  return items;
}

async function consumeStream(
  response: Response,
  state: ResponseEventState,
  handlers: StreamHandlers,
  onEmitted: () => void,
): Promise<void> {
  if (!response.body) throw new ForgeError('PROVIDER_ERROR', 'OpenAI Responses API returned an empty stream', { retryable: false });
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let dataLines: string[] = [];
  const emitData = (): void => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join('\n');
    dataLines = [];
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = typeof event.type === 'string' ? event.type : '';
    if (type === 'response.output_text.delta' && typeof event.delta === 'string') {
      markEmitted();
      state.content += event.delta;
      handlers.onDelta?.(event.delta);
    } else if (type === 'response.output_item.added') {
      const index = event.output_index;
      const item = isRecord(event.item) ? event.item : {};
      if (typeof index === 'number' && item.type === 'function_call') {
        state.calls.set(index, normalizeResponseCall(item));
        markEmitted();
      }
    } else if (type === 'response.function_call_arguments.delta') {
      const call = typeof event.output_index === 'number' ? state.calls.get(event.output_index) : undefined;
      if (call && typeof event.delta === 'string') call.arguments += event.delta;
    } else if (type === 'response.output_item.done') {
      const index = event.output_index;
      const item = isRecord(event.item) ? event.item : {};
      if (typeof index === 'number' && item.type === 'function_call') {
        state.calls.set(index, normalizeResponseCall(item));
      }
    } else if (type === 'response.completed') {
      state.completed = true;
      const result = isRecord(event.response) ? event.response : {};
      state.usage = normalizeUsage(result.usage);
      if (Array.isArray(result.output)) {
        result.output.forEach((item, index) => {
          if (isRecord(item) && item.type === 'function_call') state.calls.set(index, normalizeResponseCall(item));
        });
      }
    } else if (type === 'response.failed' || type === 'response.incomplete' || type === 'error') {
      const source = isRecord(event.response) ? event.response : event;
      const error = isRecord(source.error) ? source.error : {};
      const code = typeof error.code === 'string' ? error.code : type;
      const message = typeof error.message === 'string' ? error.message : `OpenAI Responses stream ended with ${type}`;
      throw new ForgeError('PROVIDER_ERROR', `${message} (${code})${usageLimitHint(code)}`, {
        retryable: false,
        details: { errorCode: code },
      });
    }
  };
  let emitted = false;
  const markEmitted = (): void => {
    onEmitted();
    if (!emitted) {
      emitted = true;
      handlers.onFirstToken?.();
    }
  };
  const processLine = (line: string): void => {
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
        buffer = buffer.slice(newlineIndex + 1);
        if (line === '') emitData();
        else processLine(line);
        newlineIndex = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      for (const line of buffer.split('\n')) {
        const normalized = line.replace(/\r$/, '');
        if (normalized === '') emitData();
        else processLine(normalized);
      }
    }
    emitData();
  } finally {
    reader.releaseLock();
  }
}

function normalizeResponseCall(item: Record<string, unknown>): ResponseToolCall {
  if (typeof item.call_id !== 'string' || typeof item.name !== 'string') {
    throw new ForgeError('PROVIDER_ERROR', 'OpenAI Responses returned an incomplete function call', { retryable: false });
  }
  const args = typeof item.arguments === 'string' ? item.arguments : '';
  return { id: item.call_id || toolCallId(), name: item.name, arguments: args };
}

async function httpError(response: Response): Promise<ForgeError> {
  const text = (await response.text().catch(() => '')).slice(0, MAX_ERROR_BODY);
  let code: string | undefined;
  let message = text;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const error = isRecord(parsed.error) ? parsed.error : parsed;
    if (typeof error.code === 'string') code = error.code;
    if (typeof error.message === 'string') message = error.message;
    else if (typeof parsed.detail === 'string') message = parsed.detail;
  } catch {
    // Preserve a bounded plain-text diagnostic for direct-route admission errors.
  }
  const requestId = response.headers.get('x-request-id');
  return new ForgeError(
    response.status === 429 ? 'PROVIDER_RATE_LIMIT' : 'PROVIDER_ERROR',
    `OpenAI Responses API returned HTTP ${response.status}${code ? ` (${code})` : ''}: ${message}${code ? usageLimitHint(code) : ''}`,
    { retryable: false, details: { status: response.status, ...(code ? { errorCode: code } : {}), ...(requestId ? { requestId } : {}) } },
  );
}

function usageLimitHint(code: string): string {
  return code === 'subscription_sharing_usage_limit_exceeded'
    ? ' Check ChatGPT settings to review plan usage before retrying.'
    : '';
}

function normalizeUsage(input: unknown): TokenUsage | undefined {
  if (!isRecord(input)) return undefined;
  const promptTokens = numberValue(input.input_tokens);
  const completionTokens = numberValue(input.output_tokens);
  if (promptTokens === undefined && completionTokens === undefined) return undefined;
  const inputDetails = isRecord(input.input_tokens_details) ? input.input_tokens_details : {};
  const cachedPromptTokens = numberValue(inputDetails.cached_tokens);
  const normalizedPrompt = promptTokens ?? 0;
  const normalizedCompletion = completionTokens ?? 0;
  return {
    promptTokens: normalizedPrompt,
    completionTokens: normalizedCompletion,
    totalTokens: numberValue(input.total_tokens) ?? normalizedPrompt + normalizedCompletion,
    ...(cachedPromptTokens !== undefined ? { cachedPromptTokens } : {}),
  };
}

function fallbackUsage(messages: ChatMessage[], content: string, calls: ToolCall[]): TokenUsage {
  const promptTokens = messages.reduce((sum, message) => sum + estimateTokens(message.content ?? ''), 0);
  const completionTokens = estimateTokens(content) + calls.reduce((sum, call) => sum + estimateTokens(call.function.arguments), 0);
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
