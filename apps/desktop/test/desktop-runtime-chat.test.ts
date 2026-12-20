import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SessionStore } from '@forgex/core';
import { DesktopRuntime } from '../src/main/desktop-runtime.js';
import type { RecentProjectStore } from '../src/main/recent-project-store.js';
import type { DesktopSshService } from '../src/main/desktop-ssh-service.js';
import type { SshHostStore } from '../src/main/ssh-host-store.js';

describe('DesktopRuntime standalone Chat', () => {
  it('keeps a new chat as a draft until the first message and refuses task execution without a project', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgex-standalone-chat-'));
    const chatRoot = join(root, 'chat-workspace');
    const runtime = new DesktopRuntime(
      () => undefined,
      { list: () => [] } as unknown as RecentProjectStore,
      { list: () => [] } as unknown as SshHostStore,
      {} as DesktopSshService,
      join(root, 'remote-projects'),
      chatRoot,
    );

    try {
      const session = await runtime.startChatSession();

      expect(session.workspace).toBe(resolve(chatRoot));
      expect(runtime.listSessions()).toEqual([]);
      expect(runtime.getSessionMessages(session.id)).toEqual([]);
      expect(() => runtime.startTask({ prompt: 'modify a file' })).toThrow('任务模式需要先选择一个本机项目');
    } finally {
      await runtime.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('hides historical empty sessions while retaining conversations with messages', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgex-chat-history-'));
    const chatRoot = join(root, 'chat-workspace');
    await mkdir(join(chatRoot, '.forgex'), { recursive: true });
    const seedStore = new SessionStore(join(chatRoot, '.forgex', 'events.jsonl'));
    seedStore.createSession({ workspace: resolve(chatRoot), model: 'test-model' });
    const saved = seedStore.createSession({ workspace: resolve(chatRoot), model: 'test-model', title: '有内容的会话' });
    seedStore.appendMessage(saved.id, { role: 'user', content: '保留这段历史' });
    seedStore.close();

    const runtime = new DesktopRuntime(
      () => undefined,
      { list: () => [] } as unknown as RecentProjectStore,
      { list: () => [] } as unknown as SshHostStore,
      {} as DesktopSshService,
      join(root, 'remote-projects'),
      chatRoot,
    );

    try {
      await runtime.startChatSession(saved.id);

      expect(runtime.listSessions()).toEqual([expect.objectContaining({ id: saved.id, title: '有内容的会话' })]);
    } finally {
      await runtime.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
