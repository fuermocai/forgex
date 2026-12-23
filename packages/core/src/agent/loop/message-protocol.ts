import { stringifyJson, type ChatMessage, type ToolCall } from '@forgex/shared';

export function insertContextMessages(messages: ChatMessage[], contextMessages: ReadonlyArray<ChatMessage>): ChatMessage[] {
  if (contextMessages.length === 0) return messages;
  const currentUserIndex = messages.findLastIndex((message) => message.role === 'user');
  if (currentUserIndex < 0) return messages;
  return [
    ...messages.slice(0, currentUserIndex + 1),
    ...contextMessages,
    ...messages.slice(currentUserIndex + 1),
  ];
}

export interface RepairResult {
  messages: ChatMessage[];
  changed: boolean;
  repaired: number;
  dropped: number;
}

/**
 * 本地协议修复：
 *  - 丢弃没有对应 tool_call 的 tool 消息（恢复会话时可能出现）；
 *  - 为缺失结果的 tool_call 补一条说明性 tool 消息；
 *  - 丢弃空 id / 重复 id 的 tool_call。
 *
 * 该函数只处理"已存在序列"的合法性，不改变正常流程产生的消息。
 */
export function repairProtocol(messages: ReadonlyArray<ChatMessage>): RepairResult {
  const out: ChatMessage[] = [];
  let pending = new Map<string, ToolCall>();
  let changed = false;
  let repaired = 0;
  let dropped = 0;

  const flush = (): void => {
    for (const [id, call] of pending) {
      out.push({
        role: 'tool',
        tool_call_id: id,
        name: call.function.name,
        content: stringifyJson({
          ok: false,
          summary: '历史记录缺少该工具的执行结果，已本地补全',
          error: { code: 'TOOL_RESULT_MISSING', message: '会话恢复时发现未配对的 tool_call' },
        }),
      });
      repaired += 1;
      changed = true;
    }
    pending.clear();
  };

  for (const message of messages) {
    if (message.role === 'tool') {
      if (!message.tool_call_id || !pending.has(message.tool_call_id)) {
        dropped += 1;
        changed = true;
        continue;
      }
      pending.delete(message.tool_call_id);
      out.push(message);
      continue;
    }

    flush();

    if (message.role === 'assistant' && message.tool_calls && message.tool_calls.length > 0) {
      const seen = new Set<string>();
      const calls: ToolCall[] = [];
      for (const call of message.tool_calls) {
        if (!call.id || seen.has(call.id)) {
          dropped += 1;
          changed = true;
          continue;
        }
        seen.add(call.id);
        calls.push(call);
      }
      if (calls.length === 0) {
        out.push({ role: 'assistant', content: message.content ?? '' });
        continue;
      }
      out.push({ ...message, tool_calls: calls });
      for (const call of calls) pending.set(call.id, call);
      continue;
    }

    if (message.role === 'assistant' && !(message.content && message.content.trim()) && !message.tool_calls?.length) {
      dropped += 1;
      changed = true;
      continue;
    }
    out.push(message);
  }

  flush();
  return { messages: out, changed, repaired, dropped };
}
