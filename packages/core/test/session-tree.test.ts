/**
 * 会话树与会话删除语义测试。
 *
 * 覆盖验收项：
 *  - 树视图展示普通会话、轮换链、多层分支、孤立会话；
 *  - 默认扁平列表保持原有行为；
 *  - 删除只追加 session.deleted 事件，原会话消息仍保留；
 *  - 删除不级联：父会话隐藏后子会话仍可见（树里显示为孤立会话）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionStore } from '../src/session/session-store.js';
import type { SessionTreeNode } from '../src/session/session-store.js';

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forgex-session-tree-'));
  dirs.push(dir);
  return dir;
}

function rotation(store: SessionStore, parentId: string, childId: string): void {
  store.recordRotation({
    parentSessionId: parentId,
    sessionId: childId,
    usageRatio: 0.93,
    threshold: 0.9,
    handoffMessages: 12,
    handoffTokens: 240,
  });
}

function flatten(nodes: ReadonlyArray<SessionTreeNode>): SessionTreeNode[] {
  const out: SessionTreeNode[] = [];
  const walk = (node: SessionTreeNode): void => {
    out.push(node);
    for (const child of node.children) walk(child);
  };
  for (const node of nodes) walk(node);
  return out;
}

describe('会话树', () => {
  it('普通会话都是根节点；默认扁平列表行为不变', () => {
    const store = new SessionStore(':memory:');
    store.createSession({ id: 's_a', workspace: 'repo', model: 'm', title: '普通会话 A' });
    store.createSession({ id: 's_b', workspace: 'repo', model: 'm', title: '普通会话 B' });

    const tree = store.listSessionTree();
    expect(tree).toHaveLength(2);
    expect(tree.map((node) => node.session.id).sort()).toEqual(['s_a', 's_b']);
    for (const node of tree) {
      expect(node.relation).toBe('root');
      expect(node.depth).toBe(0);
      expect(node.children).toHaveLength(0);
    }

    // 默认列表仍是"最近 N 个会话"的扁平结构（无父子折叠）
    const flat = store.listSessions();
    expect(flat.map((session) => session.id).sort()).toEqual(['s_a', 's_b']);
  });

  it('轮换链：父子关系、关系标记与层级正确', () => {
    const store = new SessionStore(':memory:');
    store.createSession({ id: 's_1', workspace: 'repo', model: 'm', title: '第一段' });
    store.createSession({ id: 's_2', workspace: 'repo', model: 'm', title: '第二段', parentSessionId: 's_1' });
    rotation(store, 's_1', 's_2');
    store.createSession({ id: 's_3', workspace: 'repo', model: 'm', title: '第三段', parentSessionId: 's_2' });
    rotation(store, 's_2', 's_3');

    const tree = store.listSessionTree();
    expect(tree).toHaveLength(1);
    const [first] = tree;
    expect(first!.session.id).toBe('s_1');
    expect(first!.relation).toBe('root');
    expect(first!.depth).toBe(0);

    const second = first!.children[0]!;
    expect(second.session.id).toBe('s_2');
    expect(second.relation).toBe('rotation');
    expect(second.depth).toBe(1);

    const third = second.children[0]!;
    expect(third.session.id).toBe('s_3');
    expect(third.relation).toBe('rotation');
    expect(third.depth).toBe(2);

    // 链上的会话都在可见列表里
    expect(store.listSessions().map((session) => session.id)).toEqual(
      expect.arrayContaining(['s_1', 's_2', 's_3']),
    );
  });

  it('多层分支：fork 生成分支关系，分叉的会话可继续分叉', () => {
    const store = new SessionStore(':memory:');
    store.createSession({ id: 's_root', workspace: 'repo', model: 'm', title: '主干' });
    store.appendMessage('s_root', { role: 'user', content: '你好' });
    const branchA = store.forkSession('s_root', undefined, 's_branch_a');
    const nested = store.forkSession(branchA.id, undefined, 's_branch_a1');
    // 同一父会话下再分一条支线
    const branchB = store.forkSession('s_root', undefined, 's_branch_b');

    const tree = store.listSessionTree();
    expect(tree).toHaveLength(1);
    const root = tree[0]!;
    expect(root.session.id).toBe('s_root');
    expect(root.children.map((node) => node.session.id).sort()).toEqual(['s_branch_a', 's_branch_b']);

    const branchNode = root.children.find((node) => node.session.id === 's_branch_a')!;
    expect(branchNode.relation).toBe('fork');
    expect(branchNode.depth).toBe(1);
    expect(branchNode.children[0]!.session.id).toBe(nested.id);
    expect(branchNode.children[0]!.relation).toBe('fork');
    expect(branchNode.children[0]!.depth).toBe(2);
    expect(root.children.find((node) => node.session.id === 's_branch_b')!.relation).toBe('fork');
  });

  it('只带 parentSessionId 的子会话标记为 child，区别于轮换与分叉', () => {
    const store = new SessionStore(':memory:');
    store.createSession({ id: 's_parent', workspace: 'repo', model: 'm' });
    store.createSession({ id: 's_child', workspace: 'repo', model: 'm', parentSessionId: 's_parent' });

    const tree = store.listSessionTree();
    expect(tree[0]!.children[0]!.relation).toBe('child');
  });

  it('limit 限制根树数量，但被选中的树完整保留子树', async () => {
    const store = new SessionStore(':memory:');
    store.createSession({ id: 's_root_1', workspace: 'repo', model: 'm' });
    store.createSession({ id: 's_root_2', workspace: 'repo', model: 'm' });
    store.createSession({ id: 's_root_3', workspace: 'repo', model: 'm' });
    // 根树按 updatedAt 倒序，这里制造可比较的时间戳，选中"带子树的那棵树"
    await new Promise((resolve) => setTimeout(resolve, 60));
    store.updateSession('s_root_1', { title: '最新更新的树' });
    store.createSession({ id: 's_child_1', workspace: 'repo', model: 'm', parentSessionId: 's_root_1' });
    store.createSession({ id: 's_child_2', workspace: 'repo', model: 'm', parentSessionId: 's_child_1' });

    expect(store.listSessionTree()).toHaveLength(3);
    const limited = store.listSessionTree({ limit: 1 });
    expect(limited).toHaveLength(1);
    expect(limited[0]!.session.id).toBe('s_root_1');
    // 子树不被截断：根 + 两层子会话
    expect(flatten(limited).map((node) => node.session.id)).toEqual(['s_root_1', 's_child_1', 's_child_2']);
  });
});

describe('会话删除语义', () => {
  it('只追加 session.deleted 事件，消息与原有事件全部保留', () => {
    const path = join(tempDir(), 'events.jsonl');
    const store = new SessionStore(path);
    store.createSession({ id: 's_keep', workspace: 'repo', model: 'm', title: '要删除的会话' });
    store.appendMessage('s_keep', { role: 'user', content: '原始提问' });
    store.appendMessage('s_keep', { role: 'assistant', content: '原始回答' });

    const rawBefore = readFileSync(path, 'utf8');
    const messageEventsBefore = store.readEvents('message.appended').length;
    expect(messageEventsBefore).toBe(2);

    expect(store.deleteSession('s_keep')).toBe(true);

    const rawAfter = readFileSync(path, 'utf8');
    // 追加式：原内容是新文件的前缀，没有被重写或截断
    expect(rawAfter.startsWith(rawBefore)).toBe(true);
    expect(rawAfter.split('\n').filter(Boolean)).toHaveLength(rawBefore.split('\n').filter(Boolean).length + 1);

    expect(store.readEvents('session.deleted')).toHaveLength(1);
    expect(store.readEvents('session.deleted')[0]!.data.id).toBe('s_keep');
    // 消息事件和内容都还在
    expect(store.readEvents('message.appended')).toHaveLength(messageEventsBefore);
    expect(store.getMessages('s_keep')).toEqual([
      { role: 'user', content: '原始提问' },
      { role: 'assistant', content: '原始回答' },
    ]);

    // 只从可见列表移除
    expect(store.getSession('s_keep')).toBeNull();
    expect(store.listSessions().map((session) => session.id)).not.toContain('s_keep');
  });

  it('删除是幂等的：重复删除不追加事件', () => {
    const store = new SessionStore(':memory:');
    store.createSession({ id: 's_once', workspace: 'repo', model: 'm' });

    expect(store.deleteSession('s_once')).toBe(true);
    expect(store.deleteSession('s_once')).toBe(false);
    expect(store.readEvents('session.deleted')).toHaveLength(1);
  });

  it('不存在或已删除的会话返回 false 且不写事件', () => {
    const store = new SessionStore(':memory:');
    store.createSession({ id: 's_exists', workspace: 'repo', model: 'm' });

    expect(store.deleteSession('s_missing')).toBe(false);
    expect(store.readEvents('session.deleted')).toHaveLength(0);
    expect(store.getSession('s_exists')).not.toBeNull();
  });

  it('不级联：删除父会话后子会话仍可见，并在树里成为孤立会话', () => {
    const store = new SessionStore(':memory:');
    store.createSession({ id: 's_parent', workspace: 'repo', model: 'm', title: '父会话' });
    store.appendMessage('s_parent', { role: 'user', content: '起点' });
    store.forkSession('s_parent', undefined, 's_child');
    store.createSession({ id: 's_grandchild', workspace: 'repo', model: 'm', parentSessionId: 's_child' });

    expect(store.deleteSession('s_parent')).toBe(true);

    // 只写了父会话的删除事件
    expect(store.readEvents('session.deleted').map((event) => event.data.id)).toEqual(['s_parent']);

    const visible = store.listSessions();
    expect(visible.map((session) => session.id).sort()).toEqual(['s_child', 's_grandchild']);
    expect(visible.some((session) => session.id === 's_parent')).toBe(false);

    const tree = store.listSessionTree();
    // s_child 的父会话不可见 → 提升为孤立根；s_grandchild 仍挂在 s_child 下
    expect(tree).toHaveLength(1);
    const orphanRoot = tree[0]!;
    expect(orphanRoot.session.id).toBe('s_child');
    expect(orphanRoot.relation).toBe('orphan');
    expect(orphanRoot.depth).toBe(0);
    expect(orphanRoot.children.map((node) => node.session.id)).toEqual(['s_grandchild']);
    expect(orphanRoot.children[0]!.relation).toBe('child');
    expect(orphanRoot.children[0]!.depth).toBe(1);
  });

  it('孤立会话与其它树并存时单独成根', () => {
    const store = new SessionStore(':memory:');
    store.createSession({ id: 's_gone', workspace: 'repo', model: 'm' });
    store.createSession({ id: 's_orphan', workspace: 'repo', model: 'm', parentSessionId: 's_gone' });
    store.createSession({ id: 's_alone', workspace: 'repo', model: 'm', title: '独立会话' });

    store.deleteSession('s_gone');

    const tree = store.listSessionTree();
    expect(tree.map((node) => node.session.id).sort()).toEqual(['s_alone', 's_orphan']);
    expect(tree.find((node) => node.session.id === 's_orphan')!.relation).toBe('orphan');
    expect(tree.find((node) => node.session.id === 's_alone')!.relation).toBe('root');
  });
});
