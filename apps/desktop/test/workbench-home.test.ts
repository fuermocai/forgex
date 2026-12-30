import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { WorkbenchHome } from '../src/renderer/components/WorkbenchHome.js';

describe('workbench without a project', () => {
  it('offers a unified composer and project selection entry when no project is open', () => {
    const html = renderToStaticMarkup(createElement(WorkbenchHome, {
      project: null,
      taskRuns: [],
      prompt: '',
      busy: false,
      modelConfigured: true,
      onPromptChange() {},
      onSubmit() {},
      onChooseProject() {},
      onOpenTasks() {},
    }));

    expect(html).toContain('有什么想做的？');
    expect(html).toContain('可以直接提问。选择本机项目后，也能从同一个输入安排代码任务。');
    expect(html).toContain('未选择项目');
    expect(html).toContain('选择项目');
    expect(html).toContain('选择项目后，任务记录会显示在这里。');
    expect(html).toContain('选择项目后，可在这里查看工作区信息和 Git 变更。');
    expect(html).not.toContain('查看全部');
  });
});
