/**
 * `forgex sessions` 命令测试：默认扁平列表、--tree 会话树、delete 语义。
 *
 * 覆盖验收项：
 *  - 默认列表优先显示标题，--tree 才切换为树；
 *  - 删除的确认 / 拒绝 / --yes / 不存在 ID / 缺 ID；
 *  - 删除父会话后子会话仍可见；
 *  - 删除只追加删除事件，消息仍保留。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionStore } from '@forgex/core';
import { parseArgs, unknownFlags, flagsMissingValue } from '../src/args.js';
import { sessionsCommand, formatSessionList, formatSessionTree } from '../src/commands/sessions.js';

let dir: string;
let dbPath: string;
let configPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'forgex-sessions-cmd-'));
  dbPath = join(dir, 'events.jsonl');
  configPath = join(dir, 'forgex.config.json');
  writeFileSync(configPath, JSON.stringify({ session: { dbPath } }), 'utf8');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface RunResult {
  code: number;
  text: string;
  questions: string[];
}

async function run(
  argv: string[],
  options: { confirmAnswer?: boolean; interactive?: boolean; onConfirm?: (question: string) => Promise<boolean> } = {},
): Promise<RunResult> {
  const chunks: string[] = [];
  const questions: string[] = [];
  const code = await sessionsCommand(parseArgs(argv), {
    cwd: dir,
    write: (text) => { chunks.push(text); },
    interactive: options.interactive ?? false,
    confirm: async (question) => {
      questions.push(question);
      if (options.onConfirm) return options.onConfirm(question);
      return options.confirmAnswer ?? false;
    },
  });
  return { code, text: chunks.join(''), questions };
}

function seed(build: (store: SessionStore) => void): void {
  const store = new SessionStore(dbPath);
  try {
    build(store);
  } finally {
    store.close();
  }
}

describe('sessions 参数解析', () => {
  it('--tree / --yes 是已知布尔开关，不会被当成未知参数', () => {
    const parsed = parseArgs(['sessions', '--tree', '--yes']);
    expect(unknownFlags(parsed.flags)).toEqual([]);
    expect(flagsMissingValue(parsed.flags)).toEqual([]);
    expect(parsed.command).toBe('sessions');
  });
});

describe('sessions 默认扁平列表', () => {
  it('标题优先显示并保留可复制 ID，且不渲染树连接符', async () => {
    seed((store) => {
      store.createSession({ id: 's_keep', workspace: dir, model: 'test-model', title: '旧格式会话' });
      store.appendMessage('s_keep', { role: 'user', content: 'hi' });
    });
    const store = new SessionStore(dbPath);
    const record = store.getSession('s_keep')!;
    store.close();

    const { code, text } = await run(['sessions', '--config', configPath]);

    expect(code).toBe(0);
    expect(text).toBe(formatSessionList([record], dbPath));
    expect(text).toContain(`最近 1 个会话（事件日志: ${dbPath}）`);
    expect(text).toContain(`${record.title}  ${record.updatedAt}  ${record.model}  [id: ${record.id}]`);
    expect(text).toContain('使用 forgex chat --session <id> 恢复会话');
    expect(text).not.toContain('会话树：');
    expect(text).not.toContain('├─');
    expect(text).not.toContain('└─');
  });

  it('没有会话时提示为空', async () => {
    seed(() => { /* 只创建事件日志 */ });
    const { code, text } = await run(['sessions', '--config', configPath]);
    expect(code).toBe(0);
    expect(text).toContain('暂无会话记录');
  });
});

describe('sessions --tree', () => {
  it('展示普通会话、轮换链与分支', async () => {
    seed((store) => {
      store.createSession({ id: 's_1', workspace: dir, model: 'm', title: '第一段' });
      store.createSession({ id: 's_2', workspace: dir, model: 'm', title: '第二段', parentSessionId: 's_1' });
      store.recordRotation({
        parentSessionId: 's_1',
        sessionId: 's_2',
        usageRatio: 0.93,
        threshold: 0.9,
        handoffMessages: 20,
        handoffTokens: 300,
      });
      store.appendMessage('s_1', { role: 'user', content: '起点' });
      store.forkSession('s_1', undefined, 's_branch');
      store.createSession({ id: 's_solo', workspace: dir, model: 'm', title: '独立会话' });
    });

    const { code, text } = await run(['sessions', '--tree', '--config', configPath]);

    expect(code).toBe(0);
    expect(text).toContain('会话树：');
    expect(text).toContain('[根]');
    expect(text).toContain('[轮换]');
    expect(text).toContain('[分支]');
    expect(text).toContain('s_branch');
    expect(text).toContain('s_solo');
    // 树结构：至少出现一次子节点连接符
    expect(text.includes('├─ ') || text.includes('└─ ')).toBe(true);
    // --tree 不影响扁平列表接口
    expect(text).not.toContain('最近 ');
  });

  it('父会话删除后，子会话在树里显示为孤立会话', async () => {
    seed((store) => {
      store.createSession({ id: 's_parent', workspace: dir, model: 'm', title: '父会话' });
      store.appendMessage('s_parent', { role: 'user', content: '起点' });
      store.forkSession('s_parent', undefined, 's_child');
      store.deleteSession('s_parent');
    });

    const { code, text } = await run(['sessions', '--tree', '--config', configPath]);

    expect(code).toBe(0);
    expect(text).toContain('s_child');
    expect(text).toContain('[孤立，父会话 s_parent 已删除或不可见]');
    expect(text).not.toContain('s_parent  [根]');
  });

  it('formatSessionTree 对空树给出提示', () => {
    expect(formatSessionTree([], dbPath)).toContain('暂无会话记录');
  });
});

describe('sessions delete', () => {
  it('交互确认通过后删除，退出码 0', async () => {
    seed((store) => {
      store.createSession({ id: 's_del', workspace: dir, model: 'm', title: '待删除' });
      store.appendMessage('s_del', { role: 'user', content: '保留我' });
    });

    const { code, text, questions } = await run(
      ['sessions', 'delete', 's_del', '--config', configPath],
      { interactive: true, confirmAnswer: true },
    );

    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain('确认删除会话 s_del');
    expect(questions[0]).toContain('只从列表隐藏，不删除消息');
    expect(code).toBe(0);
    expect(text).toContain('已删除会话 s_del');
    expect(text).toContain('消息仍保留在事件日志中');

    const store = new SessionStore(dbPath);
    try {
      expect(store.getSession('s_del')).toBeNull();
      // 消息与删除事件都还在
      expect(store.getMessages('s_del')).toEqual([{ role: 'user', content: '保留我' }]);
      expect(store.readEvents('session.deleted')).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it('拒绝确认时不删除，退出码 1', async () => {
    seed((store) => {
      store.createSession({ id: 's_keep', workspace: dir, model: 'm', title: '保留' });
    });

    const { code, text } = await run(
      ['sessions', 'delete', 's_keep', '--config', configPath],
      { interactive: true, confirmAnswer: false },
    );

    expect(code).toBe(1);
    expect(text).toContain('已取消删除会话 s_keep');

    const store = new SessionStore(dbPath);
    try {
      expect(store.getSession('s_keep')).not.toBeNull();
      expect(store.readEvents('session.deleted')).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it('--yes 跳过确认直接删除', async () => {
    seed((store) => {
      store.createSession({ id: 's_yes', workspace: dir, model: 'm' });
    });

    const { code, text, questions } = await run(['sessions', 'delete', 's_yes', '--yes', '--config', configPath]);

    expect(questions).toHaveLength(0);
    expect(code).toBe(0);
    expect(text).toContain('已删除会话 s_yes');
  });

  it('非交互环境且没有 --yes 时拒绝删除', async () => {
    seed((store) => {
      store.createSession({ id: 's_safe', workspace: dir, model: 'm' });
    });

    const { code, text, questions } = await run(['sessions', 'delete', 's_safe', '--config', configPath], {
      interactive: false,
    });

    expect(questions).toHaveLength(0);
    expect(code).toBe(1);
    expect(text).toContain('需要显式传入 --yes');

    const store = new SessionStore(dbPath);
    try {
      expect(store.getSession('s_safe')).not.toBeNull();
    } finally {
      store.close();
    }
  });

  it('不存在的 ID 返回 1 且不写删除事件', async () => {
    seed((store) => {
      store.createSession({ id: 's_other', workspace: dir, model: 'm' });
    });

    const { code, text } = await run(['sessions', 'delete', 's_missing', '--yes', '--config', configPath]);

    expect(code).toBe(1);
    expect(text).toContain('会话不存在或已删除: s_missing');

    const store = new SessionStore(dbPath);
    try {
      expect(store.readEvents('session.deleted')).toHaveLength(0);
      expect(store.getSession('s_other')).not.toBeNull();
    } finally {
      store.close();
    }
  });

  it('缺少 ID 时打印用法并返回 2', async () => {
    seed(() => { /* 只创建事件日志 */ });
    const { code, text } = await run(['sessions', 'delete', '--config', configPath]);
    expect(code).toBe(2);
    expect(text).toContain('用法: forgex sessions delete <sessionId> [--yes]');
  });

  it('删除父会话后子会话仍出现在列表与树中', async () => {
    seed((store) => {
      store.createSession({ id: 's_parent', workspace: dir, model: 'm', title: '父会话' });
      store.appendMessage('s_parent', { role: 'user', content: '起点' });
      store.forkSession('s_parent', undefined, 's_child');
    });

    const deleted = await run(['sessions', 'delete', 's_parent', '--yes', '--config', configPath]);
    expect(deleted.code).toBe(0);
    expect(deleted.text).toContain('子会话 1 个仍然可见');
    expect(deleted.text).toContain('s_child');

    const list = await run(['sessions', '--config', configPath]);
    expect(list.text).toContain('s_child');
    expect(list.text).not.toContain('s_parent  ');

    const tree = await run(['sessions', '--tree', '--config', configPath]);
    expect(tree.text).toContain('s_child');
    expect(tree.text).toContain('[孤立');
  });
});
