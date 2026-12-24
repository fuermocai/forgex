/**
 * Provider 错误归一契约测试（审计项 03·M4）。
 *
 * 目标：同一种故障在三个协议适配器下必须得到同一组 (code, retryable)，
 * 否则上层按 code 分支的重试/回退逻辑会在某个协议上静默失效。
 */
import { describe, expect, it } from 'vitest';
import { ForgeError, type ChatMessage } from '@forgex/shared';
import { AnthropicMessagesProvider } from '../src/anthropic-messages.js';
import { OpenAICompatibleProvider } from '../src/openai-compatible.js';
import { OpenAIResponsesProvider } from '../src/openai-responses.js';
import { providerHttpFacts } from '../src/provider-errors.js';
import type { ModelConfig, ModelProvider } from '../src/types.js';

const baseConfig: ModelConfig = {
  baseUrl: 'http://127.0.0.1:9/v1',
  apiKey: 'sk-test',
  model: 'test-model',
  contextWindow: 8192,
  maxOutputTokens: 128,
  temperature: 0,
  timeoutMs: 5000,
  maxRetries: 0,
  stream: true,
};

const messages: ChatMessage[] = [{ role: 'user', content: 'hello' }];

function makeProviders(fetchImpl: typeof fetch): Array<{ name: string; provider: ModelProvider }> {
  return [
    { name: 'openai-compatible', provider: new OpenAICompatibleProvider({ config: baseConfig, fetchImpl }) },
    { name: 'anthropic-messages', provider: new AnthropicMessagesProvider({ config: baseConfig, fetchImpl }) },
    {
      name: 'openai-responses',
      provider: new OpenAIResponsesProvider({
        config: { ...baseConfig, baseUrl: 'https://api.openai.com/v1' },
        getAccessToken: async () => 'token',
        fetchImpl,
      }),
    },
  ];
}

async function capture(provider: ModelProvider): Promise<ForgeError> {
  try {
    await provider.chat({ messages }, {});
  } catch (err) {
    if (err instanceof ForgeError) return err;
    throw err;
  }
  throw new Error('预期抛出 ForgeError');
}

describe('Provider 错误归一', () => {
  it('HTTP 429 在三个协议下都是 PROVIDER_RATE_LIMIT 且可重试', async () => {
    const fetchImpl = (async () =>
      new Response('{"error":{"message":"rate limited"}}', { status: 429 })) as unknown as typeof fetch;
    for (const { name, provider } of makeProviders(fetchImpl)) {
      const error = await capture(provider);
      expect(error.code, name).toBe('PROVIDER_RATE_LIMIT');
      expect(error.retryable, name).toBe(true);
    }
  });

  it('HTTP 500 在三个协议下都是可重试 PROVIDER_ERROR', async () => {
    const fetchImpl = (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch;
    for (const { name, provider } of makeProviders(fetchImpl)) {
      const error = await capture(provider);
      expect(error.code, name).toBe('PROVIDER_ERROR');
      expect(error.retryable, name).toBe(true);
    }
  });

  it('HTTP 401 在三个协议下都是不可重试 PROVIDER_ERROR', async () => {
    const fetchImpl = (async () => new Response('no key', { status: 401 })) as unknown as typeof fetch;
    for (const { name, provider } of makeProviders(fetchImpl)) {
      const error = await capture(provider);
      expect(error.code, name).toBe('PROVIDER_ERROR');
      expect(error.retryable, name).toBe(false);
    }
  });

  it('HTTP 400 不可重试，且错误 details 保留状态码', async () => {
    const fetchImpl = (async () => new Response('bad request', { status: 400 })) as unknown as typeof fetch;
    for (const { name, provider } of makeProviders(fetchImpl)) {
      const error = await capture(provider);
      expect(error.code, name).toBe('PROVIDER_ERROR');
      expect(error.retryable, name).toBe(false);
      expect((error.details as { status?: number }).status, name).toBe(400);
    }
  });

  it('网络失败在三个协议下都是可重试 PROVIDER_ERROR', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    for (const { name, provider } of makeProviders(fetchImpl)) {
      const error = await capture(provider);
      expect(error.code, name).toBe('PROVIDER_ERROR');
      expect(error.retryable, name).toBe(true);
    }
  });

  it('用户取消在三个协议下都是 PROVIDER_ABORTED', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = (async () => {
      throw new TypeError('aborted');
    }) as unknown as typeof fetch;
    for (const { name, provider } of makeProviders(fetchImpl)) {
      try {
        await provider.chat({ messages, signal: controller.signal }, {});
        throw new Error('预期抛出');
      } catch (err) {
        expect(err).toBeInstanceOf(ForgeError);
        expect((err as ForgeError).code, name).toBe('PROVIDER_ABORTED');
      }
    }
  });

  it('providerHttpFacts 只把 429 归为速率限制', () => {
    expect(providerHttpFacts(429).code).toBe('PROVIDER_RATE_LIMIT');
    expect(providerHttpFacts(429).retryable).toBe(true);
    expect(providerHttpFacts(503)).toEqual({ code: 'PROVIDER_ERROR', retryable: true, hint: '' });
    expect(providerHttpFacts(403).hint).toContain('认证');
    expect(providerHttpFacts(404).hint).toContain('baseUrl');
    expect(providerHttpFacts(422).retryable).toBe(false);
  });
});
