import { describe, expect, it, vi } from 'vitest';
import { PlanManager } from '@forgex/core';
import type { ChatRequest, ChatResponse, ModelProvider } from '@forgex/models';
import { TaskPlanGenerator } from '../src/task-run/task-plan-generator.js';

function fixture(verificationType: string) {
  const response: ChatResponse = {
    message: {
      role: 'assistant',
      content: JSON.stringify({
        steps: [{
          step_id: 'step_001',
          description: 'Read source file',
          dependencies: [],
          required_tools: ['read_file'],
          risk_level: 'read',
          verification: { type: verificationType },
        }],
      }),
    },
    finishReason: 'stop',
    usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
    streamed: false,
  };
  const chat = vi.fn(async (_request: ChatRequest) => response);
  const provider: ModelProvider = {
    name: 'test',
    config: {
      baseUrl: 'https://example.invalid',
      model: 'test-model',
      contextWindow: 8192,
      maxOutputTokens: 4096,
      temperature: 0,
      timeoutMs: 1000,
      maxRetries: 0,
      stream: false,
    },
    chat,
  };
  const planManager = new PlanManager();
  return { chat, planManager, generator: new TaskPlanGenerator(provider, planManager) };
}

describe('TaskPlanGenerator verification admission', () => {
  it('rejects unsupported custom verification before persisting the plan', async () => {
    const { chat, planManager, generator } = fixture('custom');
    await expect(generator.generate('Read a source file', { minSteps: 1 }))
      .rejects.toThrow(/verification\.type 非法: custom/);
    expect(planManager.listPlans()).toHaveLength(0);
    const request = chat.mock.calls[0]?.[0];
    expect(request?.messages[1]?.content).not.toContain('| custom |');
    expect(request?.tools).toBeUndefined();
  });

  it('continues to admit a supported verification type', async () => {
    const { generator, planManager } = fixture('tool_return_ok');
    await expect(generator.generate('Read a source file', { minSteps: 1 }))
      .resolves.toMatchObject({ toolIsolation: true, modelCallCount: 1 });
    expect(planManager.listPlans()).toHaveLength(1);
  });
});
