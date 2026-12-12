/**
 * AgentLoop 与后台任务的集成：通知注入与"等待事件而不是轮询模型"。
 */
import { describe, expect, it, vi } from 'vitest';
import type { ChatRequest, ChatResponse, ModelProvider } from '@forgex/models';
import type { BackgroundNotification, ToolCall, ToolResult } from '@forgex/shared';
import { AgentLoop, type BackgroundLoopBridge } from '../src/agent/agent-loop.js';
import { ContextManager } from '../src/context/context-manager.js';
import { EventBus } from '../src/events/event-bus.js';
import { MetricsCollector } from '../src/runtime/metrics.js';
import type { ToolDispatcher } from '../src/runtime/tool-dispatcher.js';

function providerWith(responses: ChatResponse[]): ModelProvider & { chat: ReturnType<typeof vi.fn> } {
  let index = 0;
  return {
    name: 'test',
    config: {
      baseUrl: 'http://127.0.0.1/v1', model: 'test', contextWindow: 8192,
      maxOutputTokens: 256, temperature: 0, timeoutMs: 1000, maxRetries: 0, stream: false,
    },
    chat: vi.fn(async (_request: ChatRequest) => responses[Math.min(index++, responses.length - 1)]!),
  } as unknown as ModelProvider & { chat: ReturnType<typeof vi.fn> };
}

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };

describe('AgentLoop background tasks', () => {
  it('无工具调用但仍有后台任务时等待事件，随后把通知作为运行时事件注入', async () => {
    const toolCall: ToolCall = {
      id: 'call-bg', type: 'function', function: { name: 'run_command', arguments: '{"program":"cargo","args":["build"],"runInBackground":true}' },
    };
    const provider = providerWith([
      { message: { role: 'assistant', content: null, tool_calls: [toolCall] }, finishReason: 'tool_calls', usage, streamed: false },
      { message: { role: 'assistant', content: '已把构建放到后台，等它结束' }, finishReason: 'stop', usage, streamed: false },
      { message: { role: 'assistant', content: '构建失败，开始修复' }, finishReason: 'stop', usage, streamed: false },
    ]);
    const backgroundResult: ToolResult = {
      ok: true,
      summary: '已转入后台执行：cargo',
      data: { taskId: 'bg_1', status: 'running' },
      truncated: false,
      durationMs: 1,
      bytes: 10,
      auditId: 'audit-1',
      backgroundTaskId: 'bg_1',
    };
    const dispatcher = { executeMany: vi.fn(async () => [backgroundResult]) } as unknown as ToolDispatcher;

    const notification: BackgroundNotification = {
      eventId: 'bg_1:failed:1',
      taskId: 'bg_1',
      sessionId: 'session-test',
      toolName: 'run_command',
      status: 'failed',
      summary: 'cargo build 退出码 1',
      exitCode: 1,
      ts: Date.now(),
    };
    let waiting = false;
    let delivered = false;
    const bridge: BackgroundLoopBridge = {
      drainNotifications: () => {
        if (!waiting) return [];
        waiting = false;
        delivered = true;
        return [notification];
      },
      hasPendingBlockingTasks: () => !delivered,
      waitForNotification: async () => {
        waiting = true;
        return 'notified';
      },
    };

    const events = new EventBus();
    const emitted: string[] = [];
    events.on((event) => emitted.push(event.type));
    const context = new ContextManager({ systemPrompt: 'test', contextWindow: 8192, maxOutputTokens: 256 });
    const loop = new AgentLoop({
      provider,
      registry: { specs: () => [], has: () => false } as never,
      dispatcher,
      context,
      events,
      sessionId: 'session-test',
      background: bridge,
    });

    const result = await loop.run('构建项目', { signal: new AbortController().signal, metrics: new MetricsCollector('session-test') });

    expect(result.reason).toBe('completed');
    expect(result.text).toBe('构建失败，开始修复');
    // 三次模型请求：发起工具 → 模型想结束（被拦下等待）→ 收到通知后继续
    expect(provider.chat).toHaveBeenCalledTimes(3);
    expect(emitted).toContain('notice');

    const injected = context.raw.filter((message) => message.role === 'user' && message.content?.includes('后台任务事件'));
    expect(injected).toHaveLength(1);
    expect(injected[0]!.content).toContain('非用户输入');
    expect(injected[0]!.content).toContain('bg_1');
    // 通知必须在 tool 消息之后注入，绝不能打断 tool_call 配对
    const lastToolIndex = context.raw.map((message) => message.role).lastIndexOf('tool');
    const injectedIndex = context.raw.indexOf(injected[0]!);
    expect(injectedIndex).toBeGreaterThan(lastToolIndex);
  });
});
