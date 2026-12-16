import { describe, expect, it } from 'vitest';
import type { ChatRequest, ChatResponse, ModelProvider } from '@forgex/models';
import type { ToolResult } from '@forgex/shared';
import { AgentLoop } from '../src/agent/agent-loop.js';
import { ContextManager } from '../src/context/context-manager.js';
import { EventBus } from '../src/events/event-bus.js';
import { BudgetLedger } from '../src/runtime/budget-ledger.js';
import { MetricsCollector } from '../src/runtime/metrics.js';
import type { ToolDispatcher } from '../src/runtime/tool-dispatcher.js';

const path = 'src/item.ts';
const tools = ['read_file','edit_file'];
const usage = {promptTokens: 100, completionTokens: 20, totalTokens: 120};
function call(name: string, id: string): ChatResponse {
  const args = name === 'read_file' ? {path} : {path,oldText:id,newText:id+'!'};
  return {
    message:{role:'assistant',content:null,tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]},
    finishReason:'tool_calls',usage,streamed:false,
  };
}
function answer(content: string, finishReason: ChatResponse['finishReason'] = 'stop'): ChatResponse {
  return {message:{role:'assistant',content},finishReason,usage,streamed:false};
}
function result(data: ToolResult['data']): ToolResult {
  return {ok:true,data,summary:'ok',executionState:'completed',bytes:1,durationMs:1,auditId:'audit',truncated:false};
}
const edit = call('edit_file','a');
const written = result({path,changed:true,contentHash:'a'.repeat(64)});
const ready = answer('STEP_READY Handles missing and empty inputs. Final tests pending.');
const mismatch: ToolResult = {
  ...result(null),ok:false,error:{code:'TOOL_FAILED',message:'missing',details:{path,mismatch:'old_text_missing'}},
};

async function run(replies: ChatResponse[], results: ToolResult[], exitCode?: number) {
  const requests: ChatRequest[] = [];
  const provider: ModelProvider = {
    name:'test',
    config:{baseUrl:'http://localhost',model:'test',contextWindow:32000,maxOutputTokens:1024,
      temperature:0,timeoutMs:1000,maxRetries:0,stream:false},
    chat:async request => {
      requests.push(request);
      const reply = replies.shift();
      if (!reply) throw new Error('unexpected request');
      return reply;
    },
  };
  const ledger = new BudgetLedger({maxTokens:100000,maxIterations:20,maxToolCalls:20,maxDurationMs:30000,
    maxConcurrentWorkers:1,maxTotalWorkers:1});
  const events = new EventBus();
  const kinds: string[] = [];
  events.on(event => { if (event.type === 'convergence') kinds.push(event.record.kind); });
  const loop = new AgentLoop({
    provider,sessionId:'test',events,
    registry:{has:()=>false,specs:()=>tools.map(name=>({function:{name,description:name,parameters:{}}}))} as never,
    context:new ContextManager({systemPrompt:'test',contextWindow:32000,maxOutputTokens:1024}),
    dispatcher:{
      executeMany:async () => [results.shift()!],
      execute:async () => result({exitCode:exitCode ?? 0}),
    } as unknown as ToolDispatcher,
  });
  const output = await loop.run('Update item', {
    signal:new AbortController().signal,metrics:new MetricsCollector('test'),budgetLedger:ledger.reserveAdmissionTokens(12000),
    allowedTools:new Set(tools),contextProfile:'compact',runtimeOwnsVerification:'plan',
    projectSourceHistory:true,stepReviewTarget:path,
    ...(exitCode === undefined ? {} : {runtimeCheckpoint:{target:path,program:'node',args:['test.js']}}),
  });
  return {output,requests,kinds,usage:ledger.snapshot(),offered:requests.map(r=>r.tools?.map(t=>t.function.name))};
}

describe('compact source step review', () => {
  it.each([undefined,0])('uses the normal closing turn after an observed write (checkpoint %s)', async code => {
    const trace = await run([edit,ready],[written],code);
    expect(trace.output.reason).toBe('completed');
    expect(trace.offered).toEqual([tools,[]]);
    expect(trace.requests[1]?.messages[0]?.content).toContain('STEP_CONTINUE');
    expect(trace.requests[1]?.messages.at(-1)?.tool_call_id).toBe('a');
    expect(trace.usage.tokensUsed).toBe(240);
    expect(trace.usage.toolCallsUsed).toBe(code === undefined ? 1 : 2);
  });

  it('restores the allowlist for a concrete defect and requires another review after the fix', async () => {
    const trace = await run([edit,answer('STEP_CONTINUE Empty input still throws'),call('edit_file','b'),ready],
      [written,result({path,changed:true,contentHash:'b'.repeat(64)})],0);
    expect(trace.offered).toEqual([tools,[],tools,[]]);
    expect(trace.output.reason).toBe('completed');
    expect(trace.kinds).toEqual(['checkpoint','review_continue','invalidated','checkpoint','review_ready']);
    expect(trace.usage.tokensUsed).toBe(480);
    expect(trace.usage.toolCallsUsed).toBe(4);
  });

  it.each([answer('done'),answer('STEP_BLOCKED uncertain'),answer('STEP_READY'),answer('STEP_READY ok STEP_CONTINUE gap'),
    answer('STEP_READY ok','length'),call('read_file','r')])('rejects incomplete or invalid review %#', async response => {
    const trace = await run([edit,response],[written]);
    expect(trace.output.reason).not.toBe('completed');
    expect(trace.usage.toolCallsUsed).toBe(1);
  });

  it('does not accept an unsupported stop after a concrete gap', async () => {
    const trace = await run([edit,answer('STEP_CONTINUE Missing empty input'),answer('done')],[written]);
    expect(trace.output.reason).toBe('error');
    expect(trace.kinds).toEqual(['review_continue']);
  });

  it('does not send another model request on unknown side effects', async () => {
    const trace = await run([edit,ready],[{...mismatch,executionState:'outcome_unknown'}]);
    expect(trace.output.reason).toBe('error');
    expect(trace.requests).toHaveLength(1);
    expect(trace.usage.tokensUsed).toBe(120);
  });

  it('leaves correction tools available on a failed checkpoint', async () => {
    const trace = await run([edit,answer('blocked','length')],[written],1);
    expect(trace.offered).toEqual([tools,tools]);
    expect(trace.output.reason).toBe('output_truncated');
  });

  it('requires fresh target evidence after a mismatch, then permits a corrected edit', async () => {
    const trace = await run([edit,call('read_file','r'),call('edit_file','b'),ready],
      [mismatch,result({path,content:'b',startLine:1,endLine:1}),written]);
    expect(trace.offered).toEqual([tools,['read_file'],tools,[]]);
    expect(trace.output.reason).toBe('completed');
  });

  it('does not dispatch a guessed replacement after a wrong-path read', async () => {
    const trace = await run([edit,call('read_file','r'),call('edit_file','b')],
      [mismatch,result({path:'other.ts',content:'b',startLine:1,endLine:1})]);
    expect(trace.offered).toEqual([tools,['read_file'],['read_file']]);
    expect(trace.output.reason).toBe('error');
    expect(trace.usage.toolCallsUsed).toBe(2);
  });
});
