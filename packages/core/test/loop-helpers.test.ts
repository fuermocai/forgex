import { describe, expect, it } from 'vitest';
import type { ChatMessage, ToolCall } from '@forgex/shared';
import { repairProtocol as publicRepair } from '../src/index.js';
import { insertContextMessages, repairProtocol } from '../src/agent/loop/message-protocol.js';
import { callSignature, callShapeSignature, safeParse } from '../src/agent/loop/tool-signatures.js';
import { synthesizeResults, toolResultContent } from '../src/agent/loop/tool-messages.js';

const call = (args: string): ToolCall => ({
  id: 'call_1', type: 'function', function: { name: 'read_file', arguments: args },
});

describe('AgentLoop extracted protocol helpers', () => {
  it('keeps the public repair entry and pairs unfinished calls with failure evidence', () => {
    expect(publicRepair).toBe(repairProtocol);
    const messages: ChatMessage[] = [{ role: 'assistant', content: null, tool_calls: [call('{}')] }];
    const repaired = repairProtocol(messages);
    expect(repaired).toMatchObject({ changed: true, repaired: 1, dropped: 0 });
    expect(repaired.messages[1]).toMatchObject({ role: 'tool', tool_call_id: 'call_1' });
    expect(JSON.parse(repaired.messages[1]!.content!)).toMatchObject({ ok: false, error: { code: 'TOOL_RESULT_MISSING' } });
  });

  it('inserts context after the last user message without disturbing tool messages', () => {
    const user: ChatMessage = { role: 'user', content: 'task' };
    const assistant: ChatMessage = { role: 'assistant', content: 'answer' };
    const context: ChatMessage = { role: 'user', content: 'context' };
    expect(insertContextMessages([user, assistant], [context])).toEqual([user, context, assistant]);
  });

  it('detects equivalent signatures independently of parameter order', () => {
    expect(callSignature(call('{"a":1,"b":2}'))).toBe(callSignature(call('{"b":2,"a":1}')));
    expect(callShapeSignature(call('{"a":1}'))).toBe(callShapeSignature(call('{"a":2}')));
    expect(callSignature(call('{"a":1}'))).not.toBe(callSignature(call('{"a":2}')));
    expect(safeParse('invalid JSON')).toBe('invalid JSON');
  });

  it('encodes skipped tools as failures rather than successful results', () => {
    const results = synthesizeResults([call('{}')], 'ABORTED', 'cancelled');
    expect(results).toHaveLength(1);
    expect(JSON.parse(toolResultContent(results[0]!))).toMatchObject({ ok: false, error: { code: 'ABORTED', message: 'cancelled' } });
  });
});
