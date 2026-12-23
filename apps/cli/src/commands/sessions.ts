/**
 * forgex sessions：查看历史会话。
 *
 * 子命令：
 *   sessions [--limit <n>]                扁平列表（默认，输出与旧版逐字一致）
 *   sessions --tree [--limit <n>]          会话树：轮换链、多层分支、孤立会话
 *   sessions fork <sessionId> [--at <id>]  从某条消息分叉
 *   sessions delete <sessionId> [--yes]    删除会话（只追加删除事件）
 *
 * 删除语义：只影响列表/树的可见性；不物理清除事件日志，不级联删除后代。
 */
import { existsSync } from 'node:fs';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { SessionStore, type SessionRecord, type SessionRelation, type SessionTreeNode } from '@forgex/core';
import { flagBool, flagNumber, flagString, type ParsedArgs } from '../args.js';
import { loadConfig } from '../config/load-config.js';

/** 会话树节点关系的中文标签 */
const RELATION_LABEL: Readonly<Record<SessionRelation, string>> = {
  root: '根',
  rotation: '轮换',
  fork: '分支',
  child: '子会话',
  orphan: '孤立',
};

export interface SessionsCommandOptions {
  cwd: string;
  /** 输出回调（测试注入；默认写 stdout） */
  write?: (text: string) => void;
  /** 确认回调（测试注入；默认交互式 readline） */
  confirm?: (question: string) => Promise<boolean>;
  /** 是否允许交互确认；默认取 stdin.isTTY（管道/CI 下必须显式 --yes） */
  interactive?: boolean;
}

async function promptConfirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: stdin, output: stdout, terminal: Boolean(stdin.isTTY) });
  try {
    const answer = await rl.question(question);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

/** 扁平列表文本：标题优先展示，ID 作为可复制的恢复定位符 */
export function formatSessionList(sessions: ReadonlyArray<SessionRecord>, dbPath: string): string {
  if (sessions.length === 0) return '暂无会话记录\n';
  const lines = [`最近 ${sessions.length} 个会话（事件日志: ${dbPath}）`, ''];
  for (const session of sessions) {
    const title = session.title ?? '(未命名)';
    lines.push(`${title}  ${session.updatedAt}  ${session.model}  [id: ${session.id}]`);
  }
  lines.push('', '使用 forgex chat --session <id> 恢复会话；forgex run --session <id> "..." 继续任务。');
  return `${lines.join('\n')}\n`;
}

function describeNode(node: SessionTreeNode): string {
  const session = node.session;
  const title = session.title ?? '(未命名)';
  const label = node.relation === 'orphan'
    ? `${RELATION_LABEL.orphan}，父会话 ${session.parentSessionId ?? '未知'} 已删除或不可见`
    : RELATION_LABEL[node.relation];
  return `${title}  [${label}]  ${session.updatedAt}  ${session.model}  [id: ${session.id}]`;
}

/** 树中包含的会话总数（含子树） */
export function countSessionTree(nodes: ReadonlyArray<SessionTreeNode>): number {
  let total = 0;
  const walk = (node: SessionTreeNode): void => {
    total += 1;
    for (const child of node.children) walk(child);
  };
  for (const node of nodes) walk(node);
  return total;
}

/** 会话树文本：根按最近更新排序，子节点按创建时间正序 */
export function formatSessionTree(nodes: ReadonlyArray<SessionTreeNode>, dbPath: string): string {
  if (nodes.length === 0) return '暂无会话记录\n';
  const lines = [`会话树：${nodes.length} 棵树 / ${countSessionTree(nodes)} 个会话（事件日志: ${dbPath}）`, ''];
  const walk = (node: SessionTreeNode, prefix: string, isLast: boolean, isRoot: boolean): void => {
    const connector = isRoot ? '' : isLast ? '└─ ' : '├─ ';
    lines.push(`${prefix}${connector}${describeNode(node)}`);
    const nextPrefix = isRoot ? '' : `${prefix}${isLast ? '   ' : '│  '}`;
    node.children.forEach((child, index) => {
      walk(child, nextPrefix, index === node.children.length - 1, false);
    });
  };
  nodes.forEach((node, index) => walk(node, '', index === nodes.length - 1, true));
  lines.push('', '使用 --tree 查看会话链；forgex sessions delete <id> 从列表隐藏会话（不删除消息）。');
  return `${lines.join('\n')}\n`;
}

export async function sessionsCommand(args: ParsedArgs, options: SessionsCommandOptions): Promise<number> {
  const write = options.write ?? ((text: string): void => { stdout.write(text); });
  const loaded = loadConfig({
    cwd: options.cwd,
    ...(flagString(args.flags, 'config') ? { configPath: flagString(args.flags, 'config')! } : {}),
  });
  const dbPath = loaded.config.session.dbPath;
  const action = args.positionals[0];
  const sourceId = args.positionals[1];
  if (!existsSync(dbPath) && action !== 'fork') {
    write(`会话事件日志尚未创建: ${dbPath}\n`);
    return action === 'delete' ? 1 : 0;
  }

  const limit = flagNumber(args.flags, 'limit') ?? 20;
  const store = new SessionStore(dbPath);
  try {
    if (action === 'fork') {
      if (!sourceId) {
        write('用法: forgex sessions fork <sessionId> [--at <messageEventId>]\n');
        return 2;
      }
      const branch = store.forkSession(sourceId, flagString(args.flags, 'at'));
      write(`已创建会话分支: ${branch.id}\n继续使用: forgex chat --session ${branch.id}\n`);
      return 0;
    }

    if (action === 'delete') {
      return await deleteSession(store, sourceId, args.flags, options, write);
    }

    if (flagBool(args.flags, 'tree')) {
      write(formatSessionTree(store.listSessionTree({ limit }), dbPath));
      return 0;
    }

    write(formatSessionList(store.listSessions(limit), dbPath));
    return 0;
  } finally {
    store.close();
  }
}

/**
 * 删除会话：只追加 session.deleted 事件。
 * 返回值：0 = 已删除；1 = 不存在/被拒绝/非交互缺 --yes；2 = 用法错误。
 */
async function deleteSession(
  store: SessionStore,
  id: string | undefined,
  flags: ParsedArgs['flags'],
  options: SessionsCommandOptions,
  write: (text: string) => void,
): Promise<number> {
  if (!id) {
    write('用法: forgex sessions delete <sessionId> [--yes]\n');
    return 2;
  }
  const session = store.getSession(id);
  if (!session) {
    write(`会话不存在或已删除: ${id}\n`);
    return 1;
  }

  if (!flagBool(flags, 'yes')) {
    const interactive = options.interactive ?? Boolean(stdin.isTTY);
    if (!interactive) {
      write(`会话 ${id} 未删除：非交互环境需要显式传入 --yes\n`);
      return 1;
    }
    const confirm = options.confirm ?? promptConfirm;
    const title = session.title ?? '(未命名)';
    const approved = await confirm(`确认删除会话 ${id}（${title}）？只从列表隐藏，不删除消息 [y/N] `);
    if (!approved) {
      write(`已取消删除会话 ${id}\n`);
      return 1;
    }
  }

  // 子会话数量在删除前采集：删除不级联，它们之后仍然可见
  const children = store.listSessions(Number.MAX_SAFE_INTEGER).filter((item) => item.parentSessionId === id);
  if (!store.deleteSession(id)) {
    write(`会话不存在或已删除: ${id}\n`);
    return 1;
  }

  write(`已删除会话 ${id}（仅从会话列表隐藏；消息仍保留在事件日志中）\n`);
  if (children.length > 0) {
    write(
      `子会话 ${children.length} 个仍然可见（--tree 中显示为孤立会话）：${children.map((child) => child.id).join(', ')}\n`,
    );
  }
  return 0;
}
