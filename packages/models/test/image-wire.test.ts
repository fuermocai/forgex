import { describe, expect, it } from 'vitest';
import type { ChatImageAttachment, ChatMessage } from '@forgex/shared';
import { AnthropicMessagesProvider } from '../src/anthropic-messages.js';
import { OpenAICompatibleProvider } from '../src/openai-compatible.js';
import { OpenAIResponsesProvider } from '../src/openai-responses.js';
import type { ModelConfig } from '../src/types.js';

const image: ChatImageAttachment = {
  type: 'image',
  mimeType: 'image/png',
  data: 'iVBORw0KGgo=',
};

const userWithImage: ChatMessage = { role: 'user', content: '看图', images: [image] };
const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';

function baseConfig(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'sk-test',
    model: 'test-model',
    contextWindow: 8192,
    maxOutputTokens: 256,
    temperature: 0,
    timeoutMs: 1000,
    maxRetries: 0,
    stream: false,
    ...overrides,
  };
}

function captureFetch(sink: { body?: Record<string, any> }): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    sink.body = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
    return new Response(JSON.stringify({ error: { message: 'stop after capture' } }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

describe('provider 图片消息适配', () => {
  it('OpenAI-compatible 组装 image_url 分片，纯文本消息保持字符串', async () => {
    const sink: { body?: Record<string, any> } = {};
    const provider = new OpenAICompatibleProvider({ config: baseConfig(), fetchImpl: captureFetch(sink) });

    await expect(provider.chat({ messages: [userWithImage] })).rejects.toBeTruthy();
    expect(sink.body?.messages?.[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: dataUrl } },
      ],
    });

    const plain = new OpenAICompatibleProvider({ config: baseConfig(), fetchImpl: captureFetch(sink) });
    await expect(plain.chat({ messages: [{ role: 'user', content: 'hello' }] })).rejects.toBeTruthy();
    expect(sink.body?.messages?.[0]).toEqual({ role: 'user', content: 'hello' });
  });

  it('OpenAI Responses 组装 input_image 分片', async () => {
    const sink: { body?: Record<string, any> } = {};
    const provider = new OpenAIResponsesProvider({
      config: baseConfig({ baseUrl: 'https://api.openai.com/v1' }),
      getAccessToken: async () => 'token',
      fetchImpl: captureFetch(sink),
    });

    await expect(provider.chat({ messages: [userWithImage] })).rejects.toBeTruthy();
    expect(sink.body?.input?.[0]).toEqual({
      role: 'user',
      content: [
        { type: 'input_text', text: '看图' },
        { type: 'input_image', image_url: dataUrl },
      ],
    });
  });

  it('Anthropic Messages 组装 base64 image block', async () => {
    const sink: { body?: Record<string, any> } = {};
    const provider = new AnthropicMessagesProvider({
      config: baseConfig({ protocol: 'anthropic-messages' }),
      fetchImpl: captureFetch(sink),
    });

    await expect(provider.chat({ messages: [userWithImage] })).rejects.toBeTruthy();
    expect(sink.body?.messages?.[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      ],
    });
  });
});
