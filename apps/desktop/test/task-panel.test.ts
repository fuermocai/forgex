import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TaskPanel } from '../src/renderer/components/TaskPanel.js';

describe('desktop task conversation', () => {
  it('starts with one task input and keeps execution details out of the empty view', () => {
    const html = renderToStaticMarkup(createElement(TaskPanel, {
      projectPath: 'C:/workspace',
      busy: false,
      fileChanges: null,
      focusComposer: false,
      onFocusComposerConsumed() {},
      selectedRunId: null,
      onSelectedRunIdChange() {},
    }));

    expect(html).toContain('要完成什么？');
    expect(html).toContain('aria-label="任务内容"');
    expect(html).toContain('输入要完成的事…');
    expect(html).not.toContain('工作流');
    expect(html).not.toContain('安全恢复');
  });
});
