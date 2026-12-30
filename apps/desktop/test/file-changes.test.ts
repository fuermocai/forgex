import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createUnifiedDiff } from '@forgex/shared';
import { ChatView } from '../src/renderer/components/ChatView.js';

describe('desktop file changes', () => {
  it('keeps the literal change inline before the reply, independent of recent tool history', () => {
    const { preview } = createUnifiedDiff('old\n', '<em>new</em>\n', 'src/app.ts');
    if (!preview) throw new Error('missing diff');
    const html = renderToStaticMarkup(createElement(ChatView, {
      messages: [
        { id: 'edit', role: 'file-change', changes: [preview] },
        { id: 'reply', role: 'assistant', content: 'Updated successfully' },
      ],
      streamingText: '', busy: false, error: '', notice: '',
      onSend() {}, onCancel() {},
    }));
    expect(html).toContain('<details class="file-change" open="">');
    expect(html).toContain('src/app.ts');
    expect(html).toContain('file-change-del');
    expect(html).toContain('file-change-add');
    expect(html).toContain('&lt;em&gt;new&lt;/em&gt;');
    expect(html.indexOf('src/app.ts')).toBeLessThan(html.indexOf('Updated successfully'));
  });

  it('keeps Chat as a conversation without a task action', () => {
    const html = renderToStaticMarkup(createElement(ChatView, {
      messages: [],
      streamingText: '',
      busy: false,
      error: '',
      notice: '',
      onSend() { return true; },
      onCancel() {},
    }));

    expect(html).toContain('有什么想做的？');
    expect(html).toContain('aria-label="消息或任务内容"');
    expect(html).not.toContain('执行任务');
    expect(html).not.toContain('开始任务');
  });
});
