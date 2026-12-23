import { describe, expect, it } from 'vitest';
import { OpenAIResponsesProvider } from '../src/openai-responses.js';
import type { ModelConfig } from '../src/types.js';

const base: ModelConfig = {
  protocol: 'openai-responses', baseUrl: 'https://api.openai.com/v1', model: 'test-model',
  contextWindow: 8192, maxOutputTokens: 1024, temperature: 0,
  timeoutMs: 1000, maxRetries: 0, stream: true,
};

describe('Responses prompt cache configuration', () => {
  it.each([undefined, 'test-prefix-v1'])('forwards only explicitly configured keys (%s)', async (key) => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      const events = [
        { type: 'response.output_text.delta', delta: 'ok' },
        { type: 'response.completed', response: {
          output: [],
          usage: { input_tokens: 2048, output_tokens: 2, total_tokens: 2050, input_tokens_details: { cached_tokens: 1024 } },
        } },
      ];
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    };
    const provider = new OpenAIResponsesProvider({
      config: { ...base, ...(key ? { promptCacheKey: key } : {}) },
      getAccessToken: async () => 'mock-token',
      fetchImpl,
    });
    const response = await provider.chat({ messages: [{ role: 'user', content: 'test' }] });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ store: false, stream: true });
    if (key) expect(bodies[0]?.prompt_cache_key).toBe(key);
    else expect(bodies[0]).not.toHaveProperty('prompt_cache_key');
    expect(response.usage.cachedPromptTokens).toBe(1024);
  });
});
