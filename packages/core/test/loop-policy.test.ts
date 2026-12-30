import { describe, expect, it, vi } from 'vitest';
import type { ChatRequest, ChatResponse, ModelProvider, ModelToolSpec } from '@forgex/models';
import type { ToolCall, ToolResult } from '@forgex/shared';
import { AgentLoop } from '../src/agent/agent-loop.js';
import {
  createBudgetPolicy,
  createProgressGuardPolicy,
  createScopedCodingPolicy,
  type LoopPolicy,
} from '../src/agent/policies/index.js';
import { BudgetLedger } from '../src/runtime/budget-ledger.js';
import { ContextManager } from '../src/context/context-manager.js';
import { EventBus } from '../src/events/event-bus.js';
import { MetricsCollector } from '../src/runtime/metrics.js';
import type { ToolDispatcher } from '../src/runtime/tool-dispatcher.js';

const USAGE = { promptTokens: 20, completionTokens: 10, totalTokens: 30 };

function createToolSpec(name: string): ModelToolSpec {
  return {
    type: 'function',
    function: { name, description: name, parameters: {} },
  };
}

function createFakeRegistry(names: readonly string[]) {
  return {
    has: (name: string) => names.includes(name),
    specs: () => names.map((name) => ({ function: { name, description: name, parameters: {} } })),
  } as never;
}

function createProvider(
  handler: (
    request: ChatRequest,
    callbacks?: { onDelta?: (text: string) => void; onFirstToken?: () => void },
  ) => Promise<ChatResponse>,
): ModelProvider {
  return {
    name: 'test',
    config: {
      baseUrl: 'http://127.0.0.1/v1',
      model: 'test-model',
      contextWindow: 16_000,
      maxOutputTokens: 1_024,
      temperature: 0,
      timeoutMs: 1_000,
      maxRetries: 0,
      stream: false,
    },
    chat: vi.fn(handler),
  };
}

describe('LoopPolicy pipeline invariants', () => {
  it('invokes hooks in deterministic lifecycle order across a tool turn', async () => {
    const order: string[] = [];
    const toolCall: ToolCall = {
      id: 'call-1',
      type: 'function',
      function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
    };
    const replies: ChatResponse[] = [
      {
        message: { role: 'assistant', content: 'reading', tool_calls: [toolCall] },
        finishReason: 'tool_calls',
        usage: USAGE,
        streamed: false,
      },
      {
        message: { role: 'assistant', content: 'done' },
        finishReason: 'stop',
        usage: USAGE,
        streamed: false,
      },
    ];
    const provider = createProvider(async () => replies.shift()!);
    const toolResult: ToolResult = {
      ok: true,
      summary: 'read ok',
      data: { content: 'hello' },
      truncated: false,
      durationMs: 1,
      bytes: 5,
      auditId: 'a1',
      executionState: 'completed',
    };
    const dispatcher = {
      executeMany: vi.fn(async () => [toolResult]),
      execute: vi.fn(async () => toolResult),
    } as unknown as ToolDispatcher;
    const policy: LoopPolicy = {
      id: 'trace',
      beforeRun: () => {
        order.push('beforeRun');
      },
      beforeIteration: ({ iteration }) => {
        order.push(`beforeIteration:${iteration}`);
      },
      prepareRequest: ({ iteration }) => {
        order.push(`prepareRequest:${iteration}`);
      },
      beforeModelRequest: ({ iteration }) => {
        order.push(`beforeModelRequest:${iteration}`);
        return {
          settle: () => {
            order.push(`settle:${iteration}`);
          },
          release: () => {
            order.push(`release:${iteration}`);
          },
        };
      },
      afterModelResponse: ({ iteration }) => {
        order.push(`afterModelResponse:${iteration}`);
      },
      afterAssistantMessage: ({ iteration, stage }) => {
        order.push(`afterAssistantMessage:${stage}:${iteration}`);
      },
      beforeToolCalls: ({ iteration }) => {
        order.push(`beforeToolCalls:${iteration}`);
      },
      afterToolResults: ({ iteration }) => {
        order.push(`afterToolResults:${iteration}`);
      },
      afterSteering: ({ iteration }) => {
        order.push(`afterSteering:${iteration}`);
      },
    };

    const loop = new AgentLoop({
      provider,
      registry: createFakeRegistry(['read_file']),
      dispatcher,
      context: new ContextManager({ systemPrompt: 'sys', contextWindow: 16_000, maxOutputTokens: 1_024 }),
      events: new EventBus(),
      sessionId: 'sess-order',
      policies: [policy],
    });

    const result = await loop.run('check file', {
      signal: new AbortController().signal,
      metrics: new MetricsCollector('sess-order'),
    });

    expect(result.reason).toBe('completed');
    expect(result.text).toBe('done');
    expect(order).toEqual([
      'beforeRun',
      'beforeIteration:1',
      'prepareRequest:1',
      'beforeModelRequest:1',
      'settle:1',
      'afterModelResponse:1',
      'afterAssistantMessage:pre_protocol:1',
      'afterAssistantMessage:post_protocol:1',
      'beforeToolCalls:1',
      'afterToolResults:1',
      'afterSteering:1',
      'beforeIteration:2',
      'prepareRequest:2',
      'beforeModelRequest:2',
      'settle:2',
      'afterModelResponse:2',
      'afterAssistantMessage:pre_protocol:2',
      'afterAssistantMessage:post_protocol:2',
    ]);
  });

  it('enforces strict downward-only tool narrowing and blocks tool escalation', async () => {
    const requests: ChatRequest[] = [];
    const provider = createProvider(async (request) => {
      requests.push(request);
      return {
        message: { role: 'assistant', content: 'ok' },
        finishReason: 'stop',
        usage: USAGE,
        streamed: false,
      };
    });
    const escalatingPolicy: LoopPolicy = {
      id: 'escalate-attempt',
      prepareRequest: () => ({
        narrowTools: (tools) => [...tools, createToolSpec('run_command')],
      }),
    };
    const narrowingPolicy: LoopPolicy = {
      id: 'narrow-only-read',
      prepareRequest: () => ({
        narrowTools: (tools) => tools.filter((spec) => spec.function.name === 'read_file'),
      }),
    };

    const loop = new AgentLoop({
      provider,
      registry: createFakeRegistry(['read_file', 'edit_file', 'run_command']),
      dispatcher: { executeMany: vi.fn(async () => []) } as unknown as ToolDispatcher,
      context: new ContextManager({ systemPrompt: 'sys', contextWindow: 16_000, maxOutputTokens: 1_024 }),
      events: new EventBus(),
      sessionId: 'sess-narrow',
    });

    await loop.run('read only', {
      signal: new AbortController().signal,
      metrics: new MetricsCollector('sess-narrow'),
      allowedTools: new Set(['read_file', 'edit_file']),
      policies: [escalatingPolicy, narrowingPolicy],
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.tools?.map((tool) => tool.function.name)).toEqual(['read_file']);
  });

  it('releases earlier admissions when a later policy rejects or provider throws', async () => {
    const releaseA = vi.fn();
    const policyA: LoopPolicy = {
      id: 'reserve-a',
      beforeModelRequest: () => ({ maxOutputTokens: 512, release: releaseA }),
    };
    const policyReject: LoopPolicy = {
      id: 'reject-b',
      beforeModelRequest: () => ({
        action: 'stop',
        reason: 'error',
        stopCause: 'token_admission',
        error: { code: 'BUDGET_EXCEEDED', message: 'no budget' },
      }),
    };

    const provider = createProvider(async () => {
      throw new Error('network down');
    });
    const loop = new AgentLoop({
      provider,
      registry: createFakeRegistry([]),
      dispatcher: { executeMany: vi.fn(async () => []) } as unknown as ToolDispatcher,
      context: new ContextManager({ systemPrompt: 'sys', contextWindow: 16_000, maxOutputTokens: 1_024 }),
      events: new EventBus(),
      sessionId: 'sess-release',
    });

    const rejected = await loop.run('first', {
      signal: new AbortController().signal,
      metrics: new MetricsCollector('sess-release'),
      policies: [policyA, policyReject],
    });
    expect(rejected.reason).toBe('error');
    expect(rejected.stopCause).toBe('token_admission');
    expect(releaseA).toHaveBeenCalledTimes(1);
    expect(provider.chat).not.toHaveBeenCalled();

    const failed = await loop.run('second', {
      signal: new AbortController().signal,
      metrics: new MetricsCollector('sess-release'),
      policies: [policyA],
    });
    expect(failed.reason).toBe('error');
    expect(releaseA).toHaveBeenCalledTimes(2);
  });

  it('suppresses buffered deltas and assistant message when afterModelResponse stops', async () => {
    const provider = createProvider(async (_request, callbacks) => {
      callbacks?.onDelta?.('secret draft');
      return {
        message: { role: 'assistant', content: 'secret draft' },
        finishReason: 'stop',
        usage: USAGE,
        streamed: true,
      };
    });
    const events = new EventBus();
    const emitted: string[] = [];
    events.on((event) => {
      if (event.type === 'assistant:delta' || event.type === 'assistant:message') {
        emitted.push(event.type);
      }
    });
    const gatePolicy: LoopPolicy = {
      id: 'buffer-and-block',
      prepareRequest: () => ({ bufferDeltas: true }),
      afterModelResponse: () => ({
        action: 'stop',
        reason: 'error',
        textOverride: '',
        error: { code: 'POLICY_BLOCKED', message: 'blocked draft' },
      }),
    };
    const context = new ContextManager({ systemPrompt: 'sys', contextWindow: 16_000, maxOutputTokens: 1_024 });
    const loop = new AgentLoop({
      provider,
      registry: createFakeRegistry([]),
      dispatcher: { executeMany: vi.fn(async () => []) } as unknown as ToolDispatcher,
      context,
      events,
      sessionId: 'sess-buffer',
    });

    const result = await loop.run('hello', {
      signal: new AbortController().signal,
      metrics: new MetricsCollector('sess-buffer'),
      policies: [gatePolicy],
    });

    expect(result.reason).toBe('error');
    expect(result.text).toBe('');
    expect(emitted).toEqual([]);
    expect(context.raw.some((message) => message.role === 'assistant')).toBe(false);
  });

  it('synthesizes paired tool messages when beforeToolCalls blocks execution', async () => {
    const toolCall: ToolCall = {
      id: 'call-blocked',
      type: 'function',
      function: { name: 'edit_file', arguments: '{"path":"a.ts"}' },
    };
    const provider = createProvider(async () => ({
      message: { role: 'assistant', content: null, tool_calls: [toolCall] },
      finishReason: 'tool_calls',
      usage: USAGE,
      streamed: false,
    }));
    const dispatcher = { executeMany: vi.fn(async () => []) } as unknown as ToolDispatcher;
    const context = new ContextManager({ systemPrompt: 'sys', contextWindow: 16_000, maxOutputTokens: 1_024 });
    const blockToolsPolicy: LoopPolicy = {
      id: 'block-writes',
      beforeToolCalls: () => ({
        action: 'stop',
        reason: 'error',
        error: { code: 'WRITE_BLOCKED', message: 'writes disabled' },
        syntheticToolError: { code: 'WRITE_BLOCKED', message: 'writes disabled', countAsToolCalls: true },
      }),
    };

    const loop = new AgentLoop({
      provider,
      registry: createFakeRegistry(['edit_file']),
      dispatcher,
      context,
      events: new EventBus(),
      sessionId: 'sess-synth',
    });

    const result = await loop.run('edit it', {
      signal: new AbortController().signal,
      metrics: new MetricsCollector('sess-synth'),
      policies: [blockToolsPolicy],
    });

    expect(dispatcher.executeMany).not.toHaveBeenCalled();
    expect(result.reason).toBe('error');
    expect(result.toolCalls).toBe(1);
    const pairedToolMessage = context.raw.find(
      (message) => message.role === 'tool' && message.tool_call_id === 'call-blocked',
    );
    expect(pairedToolMessage).toBeDefined();
    expect(pairedToolMessage?.content).toContain('WRITE_BLOCKED');
  });

  it('routes dispatchInternalTool through ToolDispatcher and records metrics and evidence', async () => {
    const internalResult: ToolResult = {
      ok: true,
      summary: 'handoff read ok',
      data: { path: 'a.ts', content: 'const x = 1;' },
      truncated: false,
      durationMs: 2,
      bytes: 12,
      auditId: 'internal-1',
      executionState: 'completed',
    };
    const executeMock = vi.fn(async () => internalResult);
    const provider = createProvider(async (request) => {
      expect(request.messages.at(-1)?.content).toContain('const x = 1;');
      return {
        message: { role: 'assistant', content: 'all good' },
        finishReason: 'stop',
        usage: USAGE,
        streamed: false,
      };
    });
    const handoffPolicy: LoopPolicy = {
      id: 'handoff',
      beforeRun: async (ctx) => {
        const { result, entry } = await ctx.dispatchInternalTool({
          id: 'internal-read',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
        });
        entry.sourceHandoffUsed = true;
        return { userText: `${ctx.userText}\n${JSON.stringify(result.data)}` };
      },
    };
    const loop = new AgentLoop({
      provider,
      registry: createFakeRegistry(['read_file']),
      dispatcher: { execute: executeMock, executeMany: vi.fn(async () => []) } as unknown as ToolDispatcher,
      context: new ContextManager({ systemPrompt: 'sys', contextWindow: 16_000, maxOutputTokens: 1_024 }),
      events: new EventBus(),
      sessionId: 'sess-internal',
    });

    const result = await loop.run('update a.ts', {
      signal: new AbortController().signal,
      metrics: new MetricsCollector('sess-internal'),
      allowedTools: new Set(['read_file']),
      policies: [handoffPolicy],
    });

    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(result.reason).toBe('completed');
    expect(result.toolCalls).toBe(1);
    expect(result.toolResults?.[0]?.sourceHandoffUsed).toBe(true);
  });

  it('distinguishes minimal vs standard ProgressGuardPolicy profiles on exploratory file rereads', async () => {
    const makeReads = (count: number): ChatResponse[] => {
      const replies: ChatResponse[] = [];
      for (let index = 0; index < count; index += 1) {
        replies.push({
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: `read-${index}`,
              type: 'function',
              function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/a.ts', offset: index + 1, limit: 1 }) },
            }],
          },
          finishReason: 'tool_calls',
          usage: USAGE,
          streamed: false,
        });
      }
      replies.push({
        message: { role: 'assistant', content: 'finished reading' },
        finishReason: 'stop',
        usage: USAGE,
        streamed: false,
      });
      return replies;
    };

    const runWithProfile = async (profile: 'standard' | 'minimal') => {
      const replies = makeReads(5);
      const provider = createProvider(async () => replies.shift()!);
      const dispatcher = {
        executeMany: vi.fn(async () => [{
          ok: true,
          summary: 'ok',
          data: { path: 'src/a.ts', content: 'line' },
          truncated: false,
          durationMs: 1,
          bytes: 4,
          auditId: 'a',
          executionState: 'completed',
        }]),
      } as unknown as ToolDispatcher;
      const loop = new AgentLoop({
        provider,
        registry: createFakeRegistry(['read_file']),
        dispatcher,
        context: new ContextManager({ systemPrompt: 'sys', contextWindow: 16_000, maxOutputTokens: 1_024 }),
        events: new EventBus(),
        sessionId: `sess-${profile}`,
        policies: [createProgressGuardPolicy({ profile })],
      });
      return await loop.run('inspect src/a.ts', {
        signal: new AbortController().signal,
        metrics: new MetricsCollector(`sess-${profile}`),
      });
    };

    const standardResult = await runWithProfile('standard');
    const minimalResult = await runWithProfile('minimal');

    expect(standardResult.reason).toBe('loop_detected');
    expect(minimalResult.reason).toBe('completed');
    expect(minimalResult.text).toBe('finished reading');
  });

  it('still stops exact repeated tool calls under minimal ProgressGuardPolicy', async () => {
    const identicalCall: ToolCall = {
      id: 'same',
      type: 'function',
      function: { name: 'read_file', arguments: '{"path":"src/a.ts"}' },
    };
    let turn = 0;
    const provider = createProvider(async () => {
      turn += 1;
      return {
        message: { role: 'assistant', content: null, tool_calls: [{ ...identicalCall, id: `same-${turn}` }] },
        finishReason: 'tool_calls',
        usage: USAGE,
        streamed: false,
      };
    });
    const loop = new AgentLoop({
      provider,
      registry: createFakeRegistry(['read_file']),
      dispatcher: {
        executeMany: vi.fn(async () => [{
          ok: true,
          summary: 'ok',
          data: { path: 'src/a.ts' },
          truncated: false,
          durationMs: 1,
          bytes: 2,
          auditId: 'a',
          executionState: 'completed',
        }]),
      } as unknown as ToolDispatcher,
      context: new ContextManager({ systemPrompt: 'sys', contextWindow: 16_000, maxOutputTokens: 1_024 }),
      events: new EventBus(),
      sessionId: 'sess-minimal-repeat',
      policies: [createProgressGuardPolicy({ profile: 'minimal', repeatThreshold: 3 })],
    });

    const result = await loop.run('read again', {
      signal: new AbortController().signal,
      metrics: new MetricsCollector('sess-minimal-repeat'),
    });

    expect(result.reason).toBe('loop_detected');
  });

  it('keeps ScopedCodingPolicy ordered ahead of BudgetPolicy even when passed explicitly', async () => {
    const ledger = new BudgetLedger({
      maxTokens: 1_500,
      maxIterations: 10,
      maxToolCalls: 10,
      maxDurationMs: 30_000,
      maxConcurrentWorkers: 1,
      maxTotalWorkers: 1,
    });
    const editCall: ToolCall = {
      id: 'edit-1',
      type: 'function',
      function: { name: 'edit_file', arguments: '{"path":"src/a.ts","oldText":"a","newText":"b"}' },
    };
    const provider = createProvider(async () => ({
      message: { role: 'assistant', content: null, tool_calls: [editCall] },
      finishReason: 'tool_calls',
      usage: { promptTokens: 450, completionTokens: 100, totalTokens: 550 },
      streamed: false,
    }));
    const dispatcher = { executeMany: vi.fn(async () => []) } as unknown as ToolDispatcher;
    const loop = new AgentLoop({
      provider,
      registry: createFakeRegistry(['edit_file']),
      dispatcher,
      context: new ContextManager({ systemPrompt: 'sys', contextWindow: 16_000, maxOutputTokens: 1_024 }),
      events: new EventBus(),
      sessionId: 'sess-slot-order',
    });

    const result = await loop.run('edit src/a.ts', {
      signal: new AbortController().signal,
      metrics: new MetricsCollector('sess-slot-order'),
      allowedTools: new Set(['edit_file']),
      budgetLedger: ledger,
      policies: [
        createBudgetPolicy({ budgetLedger: ledger }),
        createScopedCodingPolicy({
          compact: true,
          verificationCommands: [{ program: 'node', args: ['test.js'] }],
        }),
      ],
    });

    expect(dispatcher.executeMany).not.toHaveBeenCalled();
    expect(result.reason).toBe('error');
    expect(result.stopCause).toBe('token_admission');
    // Blocked by ScopedCodingPolicy before BudgetPolicy consumes a tool call quota.
    expect(ledger.snapshot().toolCallsUsed).toBe(0);
  });
});
