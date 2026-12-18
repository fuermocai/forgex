/**
 * Native Anthropic Messages API provider.
 *
 * This adapter translates ForgeX's normalized chat/tool contract to the
 * Messages API and back. It deliberately uses fetch so it shares the existing
 * ModelProvider and routing lifecycle without introducing another execution
 * path or SDK dependency.
 */
import {
  ForgeError,
  estimateTokens,
  toolCallId,
  type ChatImageAttachment,
  type ChatMessage,
  type Logger,
  type ToolCall,
} from '@forgex/shared';
import type {
  ChatRequest,
  ChatResponse,
  ModelConfig,
  ModelProvider,
  StreamHandlers,
  TokenUsage,
} from './types.js';

export interface AnthropicMessagesOptions {
  config: ModelConfig;
  logger?: Logger;
  /** Test injection point; production uses the global fetch implementation. */
  fetchImpl?: typeof fetch;
}

interface AnthropicToolAccumulator {
  id: string;
  name: string;
  arguments: string;
}

interface AnthropicInputMessages {
  system: string[];
  messages: Array<Record<string, unknown>>;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_ERROR_BODY = 2000;
const MAX_RETRY_AFTER_MS = 60_000;
const ANTHROPIC_API_VERSION = '2026-10-21';

export class AnthropicMessagesProvider implements ModelProvider {
  readonly name: string;
  readonly config: Readonly<ModelConfig>;
  private readonly fetchImpl: typeof fetch;
  private readonly logger: Logger | undefined;

  constructor(options: AnthropicMessagesOptions) {
    const cfg = options.config;
    if (!cfg.baseUrl || !/^https?:\/\//i.test(cfg.baseUrl)) {
      throw new ForgeError('CONFIG_INVALID', `Model baseUrl must use HTTP or HTTPS: ${cfg.baseUrl || '(empty)'}`);
    }
    if (!cfg.model) throw new ForgeError('CONFIG_INVALID', 'Model name cannot be empty');
    if (!Number.isFinite(cfg.contextWindow) || cfg.contextWindow < 512) {
      throw new ForgeError('CONFIG_INVALID', 'contextWindow must be >= 512');
    }
    this.config = {
      ...cfg,
      protocol: 'anthropic-messages',
      temperature: cfg.temperature ?? 0.2,
      timeoutMs: cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxRetries: Math.max(0, cfg.maxRetries ?? 1),
      stream: cfg.stream ?? true,
      maxOutputTokens: cfg.maxOutputTokens ?? 2048,
      name: cfg.name ?? 'anthropic-messages',
    };
    this.name = this.config.name ?? 'anthropic-messages';
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.logger = options.logger;
  }

  async chat(request: ChatRequest, handlers: StreamHandlers = {}): Promise<ChatResponse> {
    if (!Array.isArray(request.messages) || request.messages.length === 0) {
      throw new ForgeError('CONFIG_INVALID', 'Request messages cannot be empty');
    }
    let attempt = 0;
    let lastError: unknown;
    while (attempt <= this.config.maxRetries) {
      try {
        return await this.requestOnce(request, handlers);
      } catch (error) {
        lastError = error;
        const retryable = error instanceof ForgeError && error.retryable;
        if (!retryable || request.signal?.aborted || attempt >= this.config.maxRetries) throw error;
        attempt += 1;
        const serverDelay = error instanceof ForgeError ? error.details?.retryAfterMs : undefined;
        const delay = typeof serverDelay === 'number'
          ? serverDelay
          : Math.min(4000, 300 * 2 ** attempt) + Math.floor(Math.random() * 200);
        this.logger?.warn('Anthropic Messages request failed; retrying', {
          attempt,
          delayMs: delay,
          error: error instanceof ForgeError ? error.code : String(error),
        });
        await sleep(delay, request.signal);
      }
    }
    throw lastError;
  }

  private async requestOnce(request: ChatRequest, handlers: StreamHandlers): Promise<ChatResponse> {
    const stream = this.config.stream;
    const timeoutController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, this.config.timeoutMs);
    const signal = request.signal
      ? AbortSignal.any([request.signal, timeoutController.signal])
      : timeoutController.signal;
    let emittedAny = false;
    let notifiedFirstToken = false;
    const markEmitted = (): void => {
      emittedAny = true;
      if (!notifiedFirstToken) {
        notifiedFirstToken = true;
        handlers.onFirstToken?.();
      }
    };

    try {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: stream ? 'text/event-stream' : 'application/json',
        'anthropic-version': ANTHROPIC_API_VERSION,
        ...(this.config.headers ?? {}),
      };
      if (this.config.apiKey) headers['x-api-key'] = this.config.apiKey;

      const response = await this.fetchImpl(messagesEndpoint(this.config.baseUrl), {
        method: 'POST',
        headers,
        body: JSON.stringify(this.buildBody(request, stream)),
        signal,
      }).catch((cause: unknown) => {
        if (request.signal?.aborted) {
          throw new ForgeError('PROVIDER_ABORTED', 'Request was canceled by the user', { cause });
        }
        if (timedOut) {
          throw new ForgeError('PROVIDER_TIMEOUT', `Model request timed out after ${this.config.timeoutMs}ms`, {
            retryable: true,
            cause,
          });
        }
        throw new ForgeError('PROVIDER_ERROR', `Could not connect to the model service: ${errorMessage(cause)}`, {
          retryable: true,
          cause,
        });
      });

      if (!response.ok) throw await this.httpError(response);
      if (!stream || !(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
        const json = (await response.json()) as Record<string, unknown>;
        return this.parseMessage(json, request.messages, false);
      }

      const result = await this.consumeStream(response, markEmitted, handlers);
      return {
        message: {
          role: 'assistant',
          content: result.content.length > 0 ? result.content : null,
          ...(result.toolCalls.length > 0 ? { tool_calls: result.toolCalls } : {}),
        },
        finishReason: mapStopReason(result.stopReason, result.toolCalls.length > 0),
        usage: result.usage ?? fallbackUsage(request.messages, result.content, result.toolCalls),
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
      if (request.signal?.aborted) {
        throw new ForgeError('PROVIDER_ABORTED', 'Request was canceled by the user', { cause: error });
      }
      if (timedOut) {
        throw new ForgeError('PROVIDER_TIMEOUT', `Model request timed out after ${this.config.timeoutMs}ms`, {
          retryable: !emittedAny,
          cause: error,
        });
      }
      throw new ForgeError('PROVIDER_ERROR', `Anthropic Messages request failed: ${errorMessage(error)}`, {
        retryable: !emittedAny,
        cause: error,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private buildBody(request: ChatRequest, stream: boolean): Record<string, unknown> {
    const input = toAnthropicMessages(request.messages);
    const body: Record<string, unknown> = {
      model: this.config.model,
      max_tokens: request.maxOutputTokens ?? this.config.maxOutputTokens,
      messages: input.messages,
      stream,
    };
    if (input.system.length > 0) body.system = input.system.join('\n\n');
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        name: tool.function.name,
        description: tool.function.description,
        input_schema: tool.function.parameters,
      }));
    }
    if (this.config.anthropicPromptCaching) body.cache_control = { type: 'ephemeral' };
    // The current Messages API version rejects temperature, so the common
    // ModelConfig temperature is intentionally not sent by this provider.
    return body;
  }

  private async httpError(response: Response): Promise<ForgeError> {
    const body = (await response.text().catch(() => '')).slice(0, MAX_ERROR_BODY);
    const status = response.status;
    const retryable = status === 408 || status === 429 || status >= 500;
    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
    const hint = status === 401 || status === 403
      ? ' (check the API key and gateway authorization)'
      : status === 404
        ? ' (check baseUrl; it may include /v1 already)'
        : '';
    return new ForgeError(
      status === 429 ? 'PROVIDER_RATE_LIMIT' : 'PROVIDER_ERROR',
      `Anthropic Messages API returned HTTP ${status}${hint}: ${body}`,
      { retryable, details: { status, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) } },
    );
  }

  private parseMessage(
    json: Record<string, unknown>,
    messages: ChatMessage[],
    streamed: boolean,
  ): ChatResponse {
    if (!Array.isArray(json.content)) {
      throw new ForgeError('PROVIDER_ERROR', 'Anthropic response is missing a content array', { retryable: true });
    }
    const content: string[] = [];
    const toolCalls: ToolCall[] = [];
    for (const rawBlock of json.content) {
      if (!rawBlock || typeof rawBlock !== 'object') continue;
      const block = rawBlock as Record<string, unknown>;
      if (block.type === 'text' && typeof block.text === 'string') content.push(block.text);
      if (block.type === 'tool_use') toolCalls.push(normalizeToolUse(block));
    }
    const text = content.join('');
    const usage = normalizeUsage(json.usage);
    return {
      message: {
        role: 'assistant',
        content: text.length > 0 ? text : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
      finishReason: mapStopReason(json.stop_reason, toolCalls.length > 0),
      usage: usage ?? fallbackUsage(messages, text, toolCalls),
      streamed,
    };
  }

  private async consumeStream(
    response: Response,
    onEmitted: () => void,
    handlers: StreamHandlers,
  ): Promise<{ content: string; toolCalls: ToolCall[]; stopReason?: unknown; usage?: TokenUsage }> {
    if (!response.body) {
      throw new ForgeError('PROVIDER_ERROR', 'Anthropic returned an empty streaming response', { retryable: true });
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let eventName = '';
    let dataLines: string[] = [];
    let content = '';
    let stopReason: unknown;
    let messageStopped = false;
    const usageFields: Record<string, unknown> = {};
    const toolCalls = new Map<number, AnthropicToolAccumulator>();

    const mergeUsageFields = (input: unknown): void => {
      if (!input || typeof input !== 'object') return;
      Object.assign(usageFields, input);
    };
    const emitEvent = (): void => {
      if (dataLines.length === 0) {
        eventName = '';
        return;
      }
      const payload = dataLines.join('\n');
      dataLines = [];
      const currentEventName = eventName;
      eventName = '';
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        return;
      }
      const type = typeof event.type === 'string' ? event.type : currentEventName;
      if (type === 'message_start') {
        const message = isRecord(event.message) ? event.message : {};
        mergeUsageFields(message.usage);
      } else if (type === 'content_block_start') {
        const index = typeof event.index === 'number' ? event.index : -1;
        const block = isRecord(event.content_block) ? event.content_block : {};
        if (index >= 0 && block.type === 'tool_use') {
          toolCalls.set(index, {
            id: typeof block.id === 'string' && block.id ? block.id : toolCallId(),
            name: typeof block.name === 'string' ? block.name : '',
            arguments: '',
          });
          onEmitted();
        }
      } else if (type === 'content_block_delta') {
        const index = typeof event.index === 'number' ? event.index : -1;
        const delta = isRecord(event.delta) ? event.delta : {};
        if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
          onEmitted();
          content += delta.text;
          handlers.onDelta?.(delta.text);
        } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          const accumulator = toolCalls.get(index);
          if (accumulator) accumulator.arguments += delta.partial_json;
        }
      } else if (type === 'message_delta') {
        const delta = isRecord(event.delta) ? event.delta : {};
        if (delta.stop_reason !== undefined) stopReason = delta.stop_reason;
        mergeUsageFields(event.usage);
      } else if (type === 'message_stop') {
        messageStopped = true;
      } else if (type === 'error') {
        const error = isRecord(event.error) ? event.error : {};
        const errorType = typeof error.type === 'string' ? error.type : 'api_error';
        const message = typeof error.message === 'string' ? error.message : 'Anthropic stream returned an error';
        const retryable = errorType === 'overloaded_error' || errorType === 'rate_limit_error' || errorType === 'api_error';
        throw new ForgeError(
          errorType === 'rate_limit_error' ? 'PROVIDER_RATE_LIMIT' : 'PROVIDER_ERROR',
          `Anthropic stream error (${errorType}): ${message}`,
          { retryable },
        );
      }
      // Ping events and event types added by Anthropic are intentionally ignored.
    };
    const processLine = (rawLine: string): void => {
      if (rawLine === '') {
        emitEvent();
        return;
      }
      if (rawLine.startsWith(':')) return;
      if (rawLine.startsWith('event:')) {
        eventName = rawLine.slice(6).trim();
      } else if (rawLine.startsWith('data:')) {
        dataLines.push(rawLine.slice(5).replace(/^ /, ''));
      }
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIndex = buffer.indexOf('\n');
        while (newlineIndex !== -1) {
          processLine(buffer.slice(0, newlineIndex).replace(/\r$/, ''));
          buffer = buffer.slice(newlineIndex + 1);
          newlineIndex = buffer.indexOf('\n');
        }
      }
      buffer += decoder.decode();
      if (buffer.length > 0) processLine(buffer.replace(/\r$/, ''));
      emitEvent();
      if (!messageStopped) {
        throw new ForgeError('PROVIDER_ERROR', 'Anthropic stream closed before message_stop', { retryable: true });
      }
    } finally {
      reader.releaseLock();
    }

    const normalizedCalls = [...toolCalls.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, tool]) => normalizeToolUse({
        type: 'tool_use',
        id: tool.id,
        name: tool.name,
        input: parseToolInput(tool.arguments || '{}'),
      }));
    return {
      content,
      toolCalls: normalizedCalls,
      stopReason,
      ...(normalizeUsage(usageFields) ? { usage: normalizeUsage(usageFields) } : {}),
    };
  }
}

function messagesEndpoint(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  if (/\/v1\/messages$/i.test(base)) return base;
  if (/\/v1$/i.test(base)) return `${base}/messages`;
  return `${base}/v1/messages`;
}

function toAnthropicMessages(input: ChatMessage[]): AnthropicInputMessages {
  const system: string[] = [];
  const messages: Array<Record<string, unknown>> = [];
  const toolIdMap = new Map<string, string>();
  let pendingToolResults: Array<Record<string, unknown>> = [];
  const toAnthropicToolId = (id: string): string => {
    if (/^toolu_[a-zA-Z0-9_]+$/.test(id)) return id;
    let mapped = toolIdMap.get(id);
    if (!mapped) {
      mapped = `toolu_${toolCallId().replace(/^call_/, '')}`;
      toolIdMap.set(id, mapped);
    }
    return mapped;
  };
  const flushToolResults = (): void => {
    if (pendingToolResults.length === 0) return;
    messages.push({ role: 'user', content: pendingToolResults });
    pendingToolResults = [];
  };

  for (const message of input) {
    if (message.role === 'tool') {
      if (!message.tool_call_id) {
        throw new ForgeError('CONFIG_INVALID', 'Tool result is missing tool_call_id');
      }
      pendingToolResults.push({
        type: 'tool_result',
        tool_use_id: toAnthropicToolId(message.tool_call_id),
        content: message.content ?? '',
      });
      continue;
    }
    flushToolResults();
    if (message.role === 'system') {
      if (message.content) system.push(message.content);
      continue;
    }
    if (message.role === 'assistant') {
      const content: Array<Record<string, unknown>> = [];
      if (message.content) content.push({ type: 'text', text: message.content });
      for (const call of message.tool_calls ?? []) {
        content.push({
          type: 'tool_use',
          id: toAnthropicToolId(call.id),
          name: call.function.name,
          input: parseToolInput(call.function.arguments),
        });
      }
      messages.push({ role: 'assistant', content: content.length > 0 ? content : '' });
    } else if (message.role === 'user' && message.images && message.images.length > 0) {
      messages.push({ role: 'user', content: userContentWithImages(message.content ?? '', message.images) });
    } else {
      messages.push({ role: 'user', content: message.content ?? '' });
    }
  }
  flushToolResults();
  if (messages.length === 0) {
    throw new ForgeError('CONFIG_INVALID', 'Anthropic Messages API requires at least one user or assistant message');
  }
  return { system, messages };
}

/** user 消息带图时，Anthropic 要求 content 为 block 数组（image.source 为 base64） */
function userContentWithImages(text: string, images: ReadonlyArray<ChatImageAttachment>): Array<Record<string, unknown>> {
  const content: Array<Record<string, unknown>> = [];
  if (text) content.push({ type: 'text', text });
  for (const image of images) {
    content.push({ type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.data } });
  }
  return content;
}

function parseToolInput(serialized: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized || '{}');
  } catch (cause) {
    throw new ForgeError('PROVIDER_ERROR', 'Tool arguments are not valid JSON', { retryable: false, cause });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ForgeError('PROVIDER_ERROR', 'Tool arguments must be a JSON object', { retryable: false });
  }
  return parsed as Record<string, unknown>;
}

function normalizeToolUse(block: Record<string, unknown>): ToolCall {
  const name = typeof block.name === 'string' ? block.name : '';
  if (!name) throw new ForgeError('PROVIDER_ERROR', 'Anthropic tool_use block is missing a name', { retryable: false });
  const input = isRecord(block.input) ? block.input : {};
  return {
    id: typeof block.id === 'string' && block.id ? block.id : toolCallId(),
    type: 'function',
    function: { name, arguments: JSON.stringify(input) },
  };
}

function mapStopReason(reason: unknown, hasToolCalls: boolean): string {
  if (reason === 'max_tokens' || reason === 'model_context_window_exceeded') return 'length';
  if (reason === 'refusal') return 'content_filter';
  if (reason === 'tool_use' || hasToolCalls) return 'tool_calls';
  if (reason === 'end_turn' || reason === 'stop_sequence' || reason === 'pause_turn' || reason == null) return 'stop';
  return typeof reason === 'string' ? reason : 'unknown';
}

function normalizeUsage(input: unknown): TokenUsage | undefined {
  if (!isRecord(input)) return undefined;
  const inputTokens = num(input.input_tokens);
  const cachedPromptTokens = num(input.cache_read_input_tokens);
  const cacheCreationPromptTokens = num(input.cache_creation_input_tokens);
  const promptTokens = inputTokens !== undefined || cachedPromptTokens !== undefined || cacheCreationPromptTokens !== undefined
    ? (inputTokens ?? 0) + (cachedPromptTokens ?? 0) + (cacheCreationPromptTokens ?? 0)
    : undefined;
  const completionTokens = num(input.output_tokens);
  if (promptTokens === undefined && completionTokens === undefined) return undefined;
  return {
    promptTokens: promptTokens ?? 0,
    completionTokens: completionTokens ?? 0,
    totalTokens: promptTokens === undefined && completionTokens !== undefined
      ? completionTokens
      : (promptTokens ?? 0) + (completionTokens ?? 0),
    ...(cachedPromptTokens !== undefined ? { cachedPromptTokens } : {}),
    ...(cacheCreationPromptTokens !== undefined ? { cacheCreationPromptTokens } : {}),
  };
}

function fallbackUsage(messages: ChatMessage[], content: string, toolCalls: ToolCall[]): TokenUsage {
  const promptTokens = messages.reduce((sum, message) => sum + estimateTokens(message.content ?? ''), 0);
  const completionTokens = estimateTokens(content)
    + toolCalls.reduce((sum, call) => sum + estimateTokens(call.function.arguments), 0);
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  const header = value?.trim();
  if (!header) return undefined;
  if (/^\d+$/.test(header)) {
    const seconds = Number(header);
    return Number.isFinite(seconds) ? Math.min(MAX_RETRY_AFTER_MS, seconds * 1000) : undefined;
  }
  const retryAt = Date.parse(header);
  if (!Number.isFinite(retryAt)) return undefined;
  const delay = retryAt - now;
  return delay > 0 ? Math.min(MAX_RETRY_AFTER_MS, delay) : undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
  }
  return String(error);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ForgeError('ABORTED', 'Request canceled'));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(new ForgeError('ABORTED', 'Request canceled'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
