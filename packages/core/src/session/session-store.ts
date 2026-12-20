/** JSONL-backed session, audit, metric, task and checkpoint event store. */
import {
  ForgeError,
  sessionId as newSessionId,
  type ChatMessage,
  type RunMetrics,
} from '@forgex/shared';
import type { AuditEvent, AuditSink } from '@forgex/security';
import type { ModelRole } from '@forgex/models';
import { JsonlEventStore, type JsonlEvent } from './jsonl-event-store.js';

export interface SessionRecord {
  id: string;
  createdAt: string;
  updatedAt: string;
  workspace: string;
  model: string;
  modelId?: string;
  modelRole?: ModelRole;
  title: string | null;
  status: string;
  parentSessionId?: string;
  parentMessageId?: string;
}
export interface CreateSessionInput { workspace: string; model: string; modelId?: string; modelRole?: ModelRole; title?: string; id?: string; parentSessionId?: string; parentMessageId?: string; }
export interface UpdateSessionPatch { title?: string; status?: string; model?: string; modelId?: string; modelRole?: ModelRole; }

/**
 * 会话之间的可见关系：
 *  - root：没有父会话；
 *  - rotation：父会话上下文达到阈值后把对话交接给它（有 session.rotated 记录）；
 *  - fork：从父会话的某条消息分叉（有 parentMessageId）；
 *  - child：只记录了 parentSessionId（子代理等场景）；
 *  - orphan：父会话已删除或不在可见集合中。
 */
export type SessionRelation = 'root' | 'rotation' | 'fork' | 'child' | 'orphan';

export interface SessionTreeNode {
  session: SessionRecord;
  relation: SessionRelation;
  /** 距离根节点的层数，根为 0 */
  depth: number;
  children: SessionTreeNode[];
}

export interface SessionTreeOptions {
  /** 最多返回多少棵根树（子树完整保留），默认 20 */
  limit?: number;
}
type Row = Record<string, unknown>;

export class SessionStore implements AuditSink {
  private readonly log: JsonlEventStore;
  private events: JsonlEvent[];

  constructor(path: string) {
    this.log = new JsonlEventStore(path);
    this.events = this.log.readAll();
  }

  createSession(input: CreateSessionInput): SessionRecord {
    const now = new Date().toISOString();
    const record: SessionRecord = {
      id: input.id ?? newSessionId(), createdAt: now, updatedAt: now,
      workspace: input.workspace, model: input.model, title: input.title ?? null, status: 'active',
      ...(input.modelId ? { modelId: input.modelId } : {}),
      ...(input.modelRole ? { modelRole: input.modelRole } : {}),
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      ...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
    };
    this.push('session.created', record as unknown as Row, input.parentMessageId ?? null);
    return record;
  }

  getSession(id: string): SessionRecord | null {
    let session: SessionRecord | null = null;
    for (const event of this.latestEvents()) {
      if (event.type === 'session.created' && event.data.id === id) session = event.data as unknown as SessionRecord;
      else if (event.type === 'session.updated' && event.data.id === id && session) {
        const patch = isRecord(event.data.patch) ? event.data.patch : {};
        session = Object.assign({}, session, patch, { updatedAt: event.ts }) as SessionRecord;
      } else if (event.type === 'session.deleted' && event.data.id === id) {
        session = null;
      }
    }
    return session;
  }

  listSessions(limit = 20): SessionRecord[] {
    const ids = new Set(this.latestEvents().filter((event) => event.type === 'session.created').map((event) => String(event.data.id)));
    return [...ids].map((id) => this.getSession(id)).filter((item): item is SessionRecord => item !== null)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, Math.max(1, limit));
  }

  /** List only sessions with at least one persisted message, newest first. */
  listSessionsWithMessages(limit = 20): SessionRecord[] {
    const messageSessionIds = new Set(this.latestEvents()
      .filter((event) => event.type === 'message.appended')
      .map((event) => String(event.data.sessionId)));
    return this.listSessions(Number.MAX_SAFE_INTEGER)
      .filter((session) => messageSessionIds.has(session.id))
      .slice(0, Math.max(1, limit));
  }

  /**
   * 构建会话树。
   *
   * 与 listSessions 的关系：
   *  - 只使用"可见会话"（已删除的排除），因此删除父会话不会级联隐藏子会话；
   *  - 父会话不可见的子会话作为**孤立会话**提升为根，仍然出现在树里；
   *  - limit 限制根树数量，被选中的树完整保留子树（避免"显示了一半的链"）。
   */
  listSessionTree(options: SessionTreeOptions = {}): SessionTreeNode[] {
    const limit = Math.max(1, Math.floor(options.limit ?? 20));
    const events = this.latestEvents();
    const visible = this.listSessions(Number.MAX_SAFE_INTEGER);
    // session.rotated 是唯一能区分"上下文轮换"与"消息分叉"的证据（两者都写 parentSessionId）
    const rotations = new Set(events
      .filter((event) => event.type === 'session.rotated')
      .map((event) => `${String(event.data.parentSessionId)}>${String(event.data.sessionId)}`));

    const nodes = new Map<string, SessionTreeNode>();
    for (const session of visible) {
      nodes.set(session.id, { session, relation: 'root', depth: 0, children: [] });
    }

    const roots: SessionTreeNode[] = [];
    for (const session of visible) {
      const node = nodes.get(session.id)!;
      if (!session.parentSessionId) {
        roots.push(node);
        continue;
      }
      const parent = nodes.get(session.parentSessionId);
      if (!parent) {
        // 父会话已删除或不可见：保留子会话，标记为孤立而不是隐藏
        node.relation = 'orphan';
        roots.push(node);
        continue;
      }
      node.relation = rotations.has(`${parent.session.id}>${session.id}`)
        ? 'rotation'
        : session.parentMessageId ? 'fork' : 'child';
      parent.children.push(node);
    }

    // 事件日志若出现互相引用的父子（异常数据），环内的会话没有任何根，
    // 会被下面的可达性检查提升为孤立会话，避免"会话存在但列表里看不到"。
    const reachable = new Set<string>();
    const stack = [...roots];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (reachable.has(node.session.id)) continue;
      reachable.add(node.session.id);
      stack.push(...node.children);
    }
    for (const session of visible) {
      if (reachable.has(session.id)) continue;
      const node = nodes.get(session.id)!;
      node.relation = 'orphan';
      node.children = [];
      roots.push(node);
    }

    roots.sort((a, b) => b.session.updatedAt.localeCompare(a.session.updatedAt));
    const arrange = (node: SessionTreeNode, depth: number): void => {
      node.depth = depth;
      // 轮换链/分支链按创建时间正序，读起来与对话发生的顺序一致
      node.children.sort((a, b) => a.session.createdAt.localeCompare(b.session.createdAt));
      for (const child of node.children) arrange(child, depth + 1);
    };
    for (const root of roots) arrange(root, 0);

    return roots.slice(0, limit);
  }

  updateSession(id: string, patch: UpdateSessionPatch): void {
    if (!this.getSession(id)) return;
    const parent = this.latestEvents().findLast((event) => event.data.id === id && (event.type === 'session.created' || event.type === 'session.updated'));
    this.push('session.updated', { id, patch }, parent?.id ?? null);
  }

  /**
   * 删除会话：只追加一条 session.deleted 事件。
   *
   * 语义（与 CLI `sessions delete` 约定一致）：
   *  - 只影响 listSessions / listSessionTree 的可见性，不物理清除任何记录；
   *  - 原会话的 message.appended 事件、审计与指标事件全部保留，getMessages 仍可读；
   *  - 不级联：后代会话继续可见（父会话不可见时在树里显示为孤立会话）；
   *  - 已删除或不存在的 id 返回 false，不写事件。
   */
  deleteSession(id: string): boolean {
    const session = this.getSession(id);
    if (!session) return false;
    const parent = this.latestEvents().findLast((event) => event.data.id === id
      && (event.type === 'session.created' || event.type === 'session.updated'));
    this.push('session.deleted', { id, workspace: session.workspace }, parent?.id ?? null);
    return true;
  }

  appendMessage(sessionId: string, message: ChatMessage): void {
    if (!this.getSession(sessionId)) throw new ForgeError('SESSION_ERROR', `会话不存在: ${sessionId}`);
    const parent = this.listMessageEntries(sessionId).at(-1)?.id
      ?? this.latestEvents().find((event) => event.type === 'session.created' && event.data.id === sessionId)?.id
      ?? null;
    this.push('message.appended', { sessionId, message }, parent);
  }

  getMessages(sessionId: string): ChatMessage[] {
    return this.latestEvents().filter((event) => event.type === 'message.appended' && event.data.sessionId === sessionId)
      .map((event) => event.data.message as ChatMessage);
  }

  listMessageEntries(sessionId: string): Array<{ id: string; message: ChatMessage }> {
    return this.latestEvents().filter((event) => event.type === 'message.appended' && event.data.sessionId === sessionId)
      .map((event) => ({ id: event.id, message: event.data.message as ChatMessage }));
  }

  listUserMessageEntries(sessionId: string): Array<{ id: string; message: ChatMessage }> {
    return this.listMessageEntries(sessionId).filter((entry) => entry.message.role === 'user');
  }

  forkSession(sessionId: string, messageId?: string, newId?: string): SessionRecord {
    const source = this.getSession(sessionId);
    if (!source) throw new ForgeError('SESSION_ERROR', `源会话不存在: ${sessionId}`);
    const entries = this.listMessageEntries(sessionId);
    const index = messageId === undefined ? entries.length - 1 : entries.findIndex((entry) => entry.id === messageId);
    if (messageId !== undefined && index < 0) throw new ForgeError('SESSION_ERROR', `分支起点不存在: ${messageId}`);
    const forkPoint = index >= 0 ? entries[index]!.id : undefined;
    const branch = this.createSession({ workspace: source.workspace, model: source.model,
      ...(source.modelId ? { modelId: source.modelId } : {}), ...(source.modelRole ? { modelRole: source.modelRole } : {}),
      title: source.title ? `${source.title} (branch)` : undefined,
      ...(newId ? { id: newId } : {}), parentSessionId: sessionId, ...(forkPoint ? { parentMessageId: forkPoint } : {}) });
    for (const entry of entries.slice(0, index + 1)) this.appendMessage(branch.id, entry.message);
    return branch;
  }

  write(event: AuditEvent): void { this.appendEvent('audit.recorded', { event, sessionId: event.sessionId ?? null }); }

  getAuditEvents(sessionId: string, limit = 200): AuditEvent[] {
    return this.latestEvents().filter((event) => event.type === 'audit.recorded' && event.data.sessionId === sessionId)
      .slice(-Math.max(1, limit)).map((event) => event.data.event as AuditEvent);
  }

  recordMetrics(sessionId: string, metrics: RunMetrics): void { this.appendEvent('metrics.recorded', { sessionId, metrics }); }

  getLatestMetrics(sessionId: string): RunMetrics | null {
    const event = this.latestEvents().findLast((item) => item.type === 'metrics.recorded' && item.data.sessionId === sessionId);
    return (event?.data.metrics as RunMetrics | undefined) ?? null;
  }

  recordWorkerEvent(parentSessionId: string, workerId: string, event: string, data: Row = {}): void {
    this.appendEvent(`subagent.worker.${event}`, { ...data, parentSessionId, workerId });
  }

  getWorkerEvents(parentSessionId: string, workerId: string): JsonlEvent[] {
    return this.latestEvents().filter((event) =>
      event.type.startsWith('subagent.worker.')
      && event.data.parentSessionId === parentSessionId
      && event.data.workerId === workerId,
    );
  }

  /**
   * 记录一次会话轮换（上下文达到阈值后交接给新会话）。
   * 只追加事件：父会话记录与消息不删除、不覆盖。
   */
  recordRotation(input: {
    parentSessionId: string;
    sessionId: string;
    usageRatio: number;
    threshold: number;
    handoffMessages: number;
    handoffTokens: number;
    reason?: string;
  }): JsonlEvent {
    return this.appendEvent('session.rotated', {
      parentSessionId: input.parentSessionId,
      sessionId: input.sessionId,
      usageRatio: input.usageRatio,
      threshold: input.threshold,
      handoffMessages: input.handoffMessages,
      handoffTokens: input.handoffTokens,
      reason: input.reason ?? 'context_threshold',
      createdAt: new Date().toISOString(),
    });
  }

  /** 查询轮换记录；不传 parentSessionId 时返回全部 */
  getRotations(parentSessionId?: string): Array<{
    parentSessionId: string;
    sessionId: string;
    usageRatio: number;
    threshold: number;
    handoffMessages: number;
    handoffTokens: number;
    reason: string;
  }> {
    return this.latestEvents()
      .filter((event) => event.type === 'session.rotated')
      .filter((event) => parentSessionId === undefined || event.data.parentSessionId === parentSessionId)
      .map((event) => ({
        parentSessionId: String(event.data.parentSessionId),
        sessionId: String(event.data.sessionId),
        usageRatio: Number(event.data.usageRatio),
        threshold: Number(event.data.threshold),
        handoffMessages: Number(event.data.handoffMessages),
        handoffTokens: Number(event.data.handoffTokens),
        reason: String(event.data.reason),
      }));
  }

  /** Used by the task/checkpoint JSONL adapters to share this same event stream. */
  appendEvent(type: string, data: Row, parentId: string | null = null): JsonlEvent {
    const sessionId = typeof data.sessionId === 'string' ? data.sessionId : null;
    const parent = parentId ?? (sessionId
      ? this.latestEvents().findLast((event) => event.type === 'message.appended' && event.data.sessionId === sessionId)?.id ?? null
      : null);
    return this.push(type, data, parent);
  }
  readEvents(type?: string): JsonlEvent[] { return this.latestEvents().filter((event) => !type || event.type === type); }
  get filePath(): string { return this.log.filePath; }
  close(): void { /* synchronous append-only file; nothing to flush */ }

  private push(type: string, data: Row, parentId: string | null = null): JsonlEvent {
    const event = this.log.append(type, data, parentId);
    this.events.push(event);
    return event;
  }
  private latestEvents(): JsonlEvent[] {
    this.events = this.log.readAll();
    return this.events;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
