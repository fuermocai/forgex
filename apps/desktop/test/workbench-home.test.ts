import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { WorkbenchHome } from '../src/renderer/components/WorkbenchHome.js';

describe('workbench without a project', () => {
  it('offers standalone Chat and project selection as separate entry points', () => {
    const html = renderToStaticMarkup(createElement(WorkbenchHome, {
      project: null,
      taskRuns: [],
      prompt: '',
      busy: false,
      modelConfigured: true,
      onPromptChange() {},
      onSubmit() {},
      onOpenChat() {},
      onChooseProject() {},
      onOpenTasks() {},
    }));

    expect(html).toContain('纯聊天不需要选项目');
    expect(html).toContain('开始纯聊天');
    expect(html).toContain('选择项目文件夹');
    expect(html).toContain('选择项目后，任务记录会显示在这里。');
    expect(html).toContain('选择项目后，可在这里查看工作区信息和 Git 变更。');
    expect(html).not.toContain('查看全部');
    expect(html).not.toContain('选择本机项目文件夹后，可以开始任务或纯聊天。');
  });
});
