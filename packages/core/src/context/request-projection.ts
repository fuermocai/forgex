import { estimateMessagesTokens, estimateTokens, type ChatMessage, type RequestTokenBreakdown } from '@forgex/shared';

type RecordValue = Record<string, unknown>;
function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}

/**
 * Model-only projection. Never mutate the original history, tool result, audit or
 * verification evidence. Recompute from messages actually present in each
 * request, so references cannot point to removed/compacted history.
 */
export function projectCodingMessages(messages: readonly ChatMessage[], hashlineAvailable: boolean): ChatMessage[] {
  const reads = new Map<string, { text: string; callId: string; totalLines: unknown; sizeBytes: unknown }>();
  return messages.map(message => {
    if (message.role !== 'tool' || !message.content) return message;
    let payload: RecordValue | undefined;
    try { payload = object(JSON.parse(message.content)); } catch { return message; }
    const data = object(payload?.data);
    if (!payload || payload.ok !== true || !data) return message;
    if (message.name === 'read_file') {
      const next = { ...data };
      let changed = false;
      if (!hashlineAvailable && Array.isArray(next.lineHashes)) {
        delete next.lineHashes;
        changed = true;
      }
      if (hashlineAvailable && Array.isArray(next.lineHashes) && next.lineHashes.length>0 && next.lineHashes.every((h,i)=>{const row=object(h);return row?.line===Number(data.startLine)+i && typeof row.hash==='string';})) {
        next.lineHashes=next.lineHashes.map(h=>object(h)!.hash);
        changed=true;
      }
      // A real read still executes. Only deduplicate equal, complete range results;
      // no assumptions about filesystem freshness or commands' side effects.
      if (payload.truncated !== true && data.truncated !== true &&
          typeof data.path === 'string' && typeof data.content === 'string' &&
          Number.isInteger(data.startLine) && Number.isInteger(data.endLine) && message.tool_call_id) {
        const key = JSON.stringify([data.path, data.startLine, data.endLine]);
        const previous = reads.get(key);
        if (previous && previous.text === data.content && previous.totalLines === data.totalLines && previous.sizeBytes === data.sizeBytes) {
          delete next.content;
          if (hashlineAvailable) delete next.lineHashes;
          next.contentReference = {
            toolCallId: previous.callId,
            note: 'This fresh read returned exactly the same text for this range. Refer to the earlier read_file result in this request.',
          };
          changed = true;
        } else {
          reads.set(key, { text: data.content, callId: message.tool_call_id, totalLines: data.totalLines, sizeBytes: data.sizeBytes });
        }
      }
      return changed ? { ...message, content: JSON.stringify({ ...payload, data: next }) } : message;
    }
    // The assistant's edit arguments already contain the old/new text. Retain
    // small diffs and a bounded preview of large ones; full result is untouched.
    if ((message.name === 'edit_file' || message.name === 'edit_file_hashline') && payload.truncated !== true && typeof data.diff === 'string' && data.diff.length > 1600) {
      const next = { ...data };
      const chars = Array.from(data.diff);
      if (chars.length <= 1600) return message;
      delete next.diff;
      next.diffPreview = chars.slice(0, 800).join('') + '\n[model-only diff preview; middle omitted]\n' + chars.slice(-400).join('');
      next.diffOmitted = true;
      return { ...message, content: JSON.stringify({ ...payload, data: next }) };
    }
    return message;
  });
}

/** Additive local estimates, not provider-reported component token counts. */
export function measureRequest(messages: readonly ChatMessage[], tools: readonly unknown[], originalMessages: readonly ChatMessage[] = messages): RequestTokenBreakdown {
  const parts = { system: 0, user: 0, assistant: 0, toolResults: 0, other: 0, toolSchemas: estimateTokens(JSON.stringify(tools)) };
  for (const message of messages) {
    const count = estimateMessagesTokens([message]);
    const key = message.role === 'system' ? 'system' : message.role === 'user' ? 'user' : message.role === 'assistant' ? 'assistant' : message.role === 'tool' ? 'toolResults' : 'other';
    parts[key] += count;
  }
  const estimatedInput = Object.values(parts).reduce((a,b)=>a+b,0);
  return { ...parts, estimatedInput, projectedSavings: Math.max(0, estimateMessagesTokens(originalMessages) + parts.toolSchemas - estimatedInput) };
}

/** Per-turn high-water calibration, never decreases the initial safety margin. */
export function calibratePromptFactor(previous: number, estimated: number, actual: number): number {
  if (!Number.isFinite(estimated) || estimated <= 0 || !Number.isFinite(actual) || actual <= 0) return previous;
  return Math.max(previous, 1.15, actual / estimated * 1.1);
}
