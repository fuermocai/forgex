import { describe, expect, it, vi } from 'vitest';
import type { ChatRequest, ChatResponse, ModelProvider } from '@forgex/models';
import type { ToolCall, ToolResult } from '@forgex/shared';
import { AgentLoop } from '../src/agent/agent-loop.js';
import { Advisor } from '../src/agent/advisor.js';
import { ProgressDetector, extractReadPaths, resultErrorSignature } from '../src/agent/progress-detector.js';
import { ContextManager } from '../src/context/context-manager.js';
import { EventBus } from '../src/events/event-bus.js';
import { MetricsCollector } from '../src/runtime/metrics.js';
import type { ToolDispatcher } from '../src/runtime/tool-dispatcher.js';

/* ------------------------------------------------------------------ */
/* 辅助                                                                */
/* ------------------------------------------------------------------ */

function callSample(options: {
  signatures?: string[];
  shapeSignatures?: string[];
  toolNames?: string[];
  readFiles?: string[];
} = {}) {
  return {
    signatures: options.signatures ?? [],
    shapeSignatures: options.shapeSignatures ?? [],
    toolNames: options.toolNames ?? [],
    readFiles: options.readFiles ?? [],
  };
}

function testProvider(replies: ChatResponse[]): ModelProvider {
  let index = 0;
  return {
    name: 'test',
    config: {
      baseUrl: 'http://127.0.0.1/v1', model: 'test', contextWindow: 8192,
      maxOutputTokens: 256, temperature: 0, timeoutMs: 1000, maxRetries: 0, stream: false,
    },
    chat: vi.fn(async (_request: ChatRequest) => replies[index++ % replies.length]!),
  };
}

function advisorResponse(verdict: 'allow' | 'warn' | 'block', reason: string): ChatResponse {
  return {
    message: { role: 'assistant', content: JSON.stringify({ verdict, reason }) },
    finishReason: 'stop',
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    streamed: false,
  };
}

function toolResponse(id: string, name: string, args: object): ChatResponse {
  const toolCall: ToolCall = {
    id, type: 'function', function: { name, arguments: JSON.stringify(args) },
  };
  return {
    message: { role: 'assistant', content: null, tool_calls: [toolCall] },
    finishReason: 'tool_calls',
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    streamed: false,
  };
}

function finalResponse(text: string): ChatResponse {
  return {
    message: { role: 'assistant', content: text },
    finishReason: 'stop',
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    streamed: false,
  };
}

function okResult(): ToolResult {
  return { ok: true, summary: 'done', truncated: false, durationMs: 0, bytes: 0, auditId: '' };
}

function createLoop(options: {
  provider: ModelProvider;
  advisor?: Advisor;
  dispatcher?: ToolDispatcher;
  maxAdvisorFeedback?: number;
}): { loop: AgentLoop; emitted: Array<{ type: string; [key: string]: unknown }> } {
  const events = new EventBus();
  const emitted: Array<{ type: string; [key: string]: unknown }> = [];
  events.on((event) => emitted.push(event as { type: string; [key: string]: unknown }));
  const loop = new AgentLoop({
    provider: options.provider,
    registry: { specs: () => [] } as never,
    dispatcher: options.dispatcher ?? ({ executeMany: vi.fn(async () => [okResult()]) } as unknown as ToolDispatcher),
    context: new ContextManager({ systemPrompt: 'test', contextWindow: 8192, maxOutputTokens: 256 }),
    events,
    sessionId: 'session-test',
    ...(options.advisor ? { advisor: options.advisor } : {}),
    ...(options.maxAdvisorFeedback !== undefined ? { maxAdvisorFeedback: options.maxAdvisorFeedback } : {}),
  });
  return { loop, emitted };
}

function run(loop: AgentLoop) {
  return loop.run('test task', {
    signal: new AbortController().signal,
    metrics: new MetricsCollector('session-test'),
  });
}

/* ------------------------------------------------------------------ */
/* ProgressDetector 单测                                               */
/* ------------------------------------------------------------------ */

describe('ProgressDetector', () => {
  it('连续 N 次完全相同的调用触发 exact_repeat', () => {
    const detector = new ProgressDetector({ repeatThreshold: 3 });
    expect(detector.observeCalls(callSample({ signatures: ['A'] }))).toBeNull();
    expect(detector.observeCalls(callSample({ signatures: ['A'] }))).toBeNull();
    expect(detector.observeCalls(callSample({ signatures: ['A'] }))?.dimension).toBe('exact_repeat');
  });

  it('A→B→A→B→A→B 触发 cycle，且签名顺序不影响判定', () => {
    const detector = new ProgressDetector({ cycleThreshold: 3 });
    const pattern = ['A', 'B', 'A', 'B', 'A', 'B'];
    let stall = null;
    for (const signature of pattern) stall = detector.observeCalls(callSample({ signatures: [signature] }));
    expect(stall?.dimension).toBe('cycle');
  });

  it('仅参数值变化的循环（形状签名相同）也能触发 cycle', () => {
    const detector = new ProgressDetector({ cycleThreshold: 3 });
    const pattern = ['search:{q}', 'read:{path}', 'search:{q}', 'read:{path}', 'search:{q}', 'read:{path}'];
    let stall = null;
    let index = 0;
    for (const shape of pattern) {
      // 严格签名各不相同，避免被 exact_repeat 抢先判定
      stall = detector.observeCalls(callSample({ shapeSignatures: [shape], signatures: [`strict-${index++}`] }));
    }
    expect(stall?.dimension).toBe('cycle');
  });

  it('反复读取同一批文件触发 file_reread，读取新文件会重置', () => {
    const detector = new ProgressDetector({ fileRereadThreshold: 3 });
    let index = 0;
    const observe = (files: string[]) => {
      const tag = `unique-${index++}`;
      return detector.observeCalls(callSample({
        readFiles: files,
        signatures: [tag],
        shapeSignatures: [`shape-${tag}`],
      }));
    };
    expect(observe(['a.ts'])).toBeNull();
    expect(observe(['a.ts'])).toBeNull();
    expect(observe(['b.ts'])).toBeNull(); // 新文件，重置
    expect(observe(['a.ts'])).toBeNull();
    expect(observe(['a.ts'])).toBeNull();
    expect(observe(['a.ts'])?.dimension).toBe('file_reread');
  });

  it('连续多轮相同错误触发 repeated_error，成功结果会重置', () => {
    const detector = new ProgressDetector({ errorRepeatThreshold: 3 });
    const failure = [{ ok: false, summary: 'failed', error: { code: 'TEST_FAILED', message: 'exit 1' } }];
    expect(detector.observeResults(failure)).toBeNull();
    expect(detector.observeResults(failure)).toBeNull();
    expect(detector.observeResults([{ ok: true, summary: 'ok' }])).toBeNull();
    expect(detector.observeResults(failure)).toBeNull();
    expect(detector.observeResults(failure)).toBeNull();
    expect(detector.observeResults(failure)?.dimension).toBe('repeated_error');
  });

  it('novel confirmed ranges/versions reset cycles, repeated versions do not',()=>{
    const detector=new ProgressDetector();
    const evidence=(data:ToolResult['data']):ToolResult=>({...okResult(),executionState:'completed',data});
    const read=(line:number,content:string)=>evidence({path:'a.ts',startLine:line,endLine:line,content});
    expect(detector.observeFileEvidence('read_file',read(1,'one'))).toBe(true);
    expect(detector.observeFileEvidence('read_file',read(2,'two'))).toBe(true);
    expect(detector.observeFileEvidence('read_file',read(1,'one'))).toBe(false);
    const edit=(hash:string)=>evidence({path:'a.ts',changed:true,contentHash:hash.repeat(64)});
    for(const hash of ['a','b','c']){
      expect(detector.observeCalls(callSample({signatures:['edit'],shapeSignatures:['edit']}))).toBeNull();
      expect(detector.observeFileEvidence('edit_file',edit(hash))).toBe(true);
    }
    expect(detector.observeFileEvidence('edit_file',edit('a'))).toBe(false);
    expect(detector.observeCalls(callSample({signatures:['edit'],shapeSignatures:['edit']}))).toBeNull();
    expect(detector.observeCalls(callSample({signatures:['edit'],shapeSignatures:['edit']}))).toBeNull();
    expect(detector.observeCalls(callSample({signatures:['edit'],shapeSignatures:['edit']}))?.dimension).toBe('exact_repeat');
  });
  it('Token 与时间预算超限时在下一次检查返回停滞', () => {
    const detector = new ProgressDetector({ maxTokens: 10, maxDurationMs: 1000 }, 1000);
    expect(detector.checkBudget(1000)).toBeNull();
    detector.addTokens(11);
    expect(detector.checkBudget(1000)?.dimension).toBe('token_budget');

    const timed = new ProgressDetector({ maxDurationMs: 1000 }, 1000);
    expect(timed.checkBudget(1999)).toBeNull();
    expect(timed.checkBudget(2000)?.dimension).toBe('time_budget');
  });

  it('extractReadPaths 只识别读取类工具，resultErrorSignature 取错误码与消息', () => {
    expect(extractReadPaths('read_file', { path: 'a.ts' })).toEqual(['a.ts']);
    expect(extractReadPaths('write_file', { path: 'a.ts' })).toEqual([]);
    expect(resultErrorSignature({ ok: false, summary: 'x', error: { code: 'E', message: 'm' } })).toBe('E:m');
    expect(resultErrorSignature({ ok: true, summary: 'x' })).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* AgentLoop 集成                                                      */
/* ------------------------------------------------------------------ */

describe('AgentLoop 多维进度检测', () => {
  it('A→B 循环在第 6 轮被终止，reason 为 loop_detected', async () => {
    const provider = testProvider([
      toolResponse('c1', 'read_file', { path: 'a.ts' }),
      toolResponse('c2', 'read_file', { path: 'b.ts' }),
    ]);
    const { loop, emitted } = createLoop({ provider });
    const result = await run(loop);

    expect(result.reason).toBe('loop_detected');
    expect(provider.chat).toHaveBeenCalledTimes(6);
    expect(emitted.some((event) => String(event.message ?? '').includes('cycle'))).toBe(true);
  });
});

describe('AgentLoop Advisor 结构化反馈', () => {
  it('block 反馈回灌主模型后模型重新规划并完成任务', async () => {
    const provider = testProvider([
      toolResponse('c1', 'run_command', { command: 'rm -rf /' }),
      finalResponse('已改用安全方案'),
    ]);
    const advisor = new Advisor({
      provider: testProvider([advisorResponse('block', 'destructive command')]),
      enabled: true, stages: ['tools'], timeoutMs: 100,
      maxChecksPerTurn: 4, maxInterventionsPerTurn: 1,
    });
    const dispatcher = { executeMany: vi.fn(async () => [okResult()]) } as unknown as ToolDispatcher;
    const { loop, emitted } = createLoop({ provider, advisor, dispatcher });
    const result = await run(loop);

    expect(result.reason).toBe('completed');
    expect(result.text).toBe('已改用安全方案');
    expect(dispatcher.executeMany).not.toHaveBeenCalled();
    expect(emitted).toContainEqual(expect.objectContaining({
      type: 'advisor:review', stage: 'tools', verdict: 'block',
    }));
    expect(emitted.some((event) => String(event.message ?? '').includes('反馈回灌'))).toBe(true);
    const secondRequest = vi.mocked(provider.chat).mock.calls[1]![0];
    expect(secondRequest.messages.some((message) => message.role === 'user' && String(message.content ?? '').includes('destructive command'))).toBe(true);
  });

  it('持续 block 时回灌次数用尽后仍以 ADVISOR_BLOCKED 结束', async () => {
    const provider = testProvider([toolResponse('c1', 'run_command', { command: 'rm -rf /' })]);
    const advisor = new Advisor({
      provider: testProvider([advisorResponse('block', 'destructive command')]),
      enabled: true, stages: ['tools'], timeoutMs: 100,
      maxChecksPerTurn: 10, maxInterventionsPerTurn: 10,
    });
    const dispatcher = { executeMany: vi.fn(async () => [okResult()]) } as unknown as ToolDispatcher;
    const { loop } = createLoop({ provider, advisor, dispatcher, maxAdvisorFeedback: 2 });
    const result = await run(loop);

    expect(result.reason).toBe('error');
    expect(result.error?.code).toBe('ADVISOR_BLOCKED');
    expect(provider.chat).toHaveBeenCalledTimes(3);
    expect(dispatcher.executeMany).not.toHaveBeenCalled();
  });

  it('warn 回灌但不阻断工具执行，模型在下一轮看到反馈', async () => {
    const provider = testProvider([
      toolResponse('c1', 'read_file', { path: 'a.ts' }),
      finalResponse('done'),
    ]);
    const advisor = new Advisor({
      provider: testProvider([advisorResponse('warn', 'consider checking tests')]),
      enabled: true, stages: ['tools'], timeoutMs: 100,
      maxChecksPerTurn: 4, maxInterventionsPerTurn: 1,
    });
    const dispatcher = { executeMany: vi.fn(async () => [okResult()]) } as unknown as ToolDispatcher;
    const { loop } = createLoop({ provider, advisor, dispatcher });
    const result = await run(loop);

    expect(result.reason).toBe('completed');
    expect(dispatcher.executeMany).toHaveBeenCalledTimes(1);
    const secondRequest = vi.mocked(provider.chat).mock.calls[1]![0];
    expect(secondRequest.messages.some((message) => message.role === 'user' && String(message.content ?? '').includes('consider checking tests'))).toBe(true);
  });
});
