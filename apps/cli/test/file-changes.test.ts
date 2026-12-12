import { describe, expect, it, vi } from 'vitest';
import { createUnifiedDiff, type AgentEvent } from '@forgex/shared';
import { EventBus } from '../../../packages/core/src/events/event-bus.js';
import { fileChangeRows, formatFileChanges, watchTaskFileChanges } from '../src/ui/file-changes.js';

describe('live file changes', () => {
  const { preview } = createUnifiedDiff('first\n  old\n', 'first\n  new\n', 'src/a.ts');
  if (!preview) throw new Error('missing diff');
  const changes = [preview];

  it('keeps indentation, alignment and signs without ANSI in plain text', () => {
    expect(formatFileChanges(changes)).toBe([
      '    src/a.ts  +1 -1',
      '     1  1   first',
      '     2    -   old',
      '        2 +   new',
      '',
    ].join('\n'));
    expect(fileChangeRows(changes, false).map((row) => row.tone)).toEqual(['equal', 'del', 'add']);
  });

  it('keeps JSON silent and forwards successful task edits until unsubscribed', () => {
    const events = new EventBus();
    const receive = vi.fn();
    expect(watchTaskFileChanges(events, true)).toBeUndefined();
    const off = watchTaskFileChanges(events, true, receive);
    const event: AgentEvent = {
      type: 'tool:end', name: 'edit_file', callId: 'update', ts: 0, fileChanges: changes,
      result: { ok: true, durationMs: 1, summary: 'done', auditId: 'test', bytes: 0, truncated: false },
    };
    events.emit({ ...event, result: { ...event.result, ok: false } });
    events.emit(event);
    off?.();
    events.emit(event);
    expect(receive).toHaveBeenCalledExactlyOnceWith(changes);
  });
});
