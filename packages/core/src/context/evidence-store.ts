/**
 * EvidenceStore：证据外置存储（v0.3.0 Phase 5）。
 *
 * 解决什么问题：
 *   工具输出（长日志、大 diff、整文件内容）是上下文窗口的最大消耗者。
 *   传统做法是超限后直接截断——信息永久丢失，模型无法回溯。
 *   本模块把大文本从消息流中剥离，存入本地 JSONL 事件日志，
 *   消息里只留一个紧凑引用（evidence id + 预览），需要时可按 id 取回原文。
 *
 * 设计原则：
 *   1. 全离线：追加写入 JSONL，零网络依赖；
 *   2. 审计友好：证据落库后不可变（不提供 update），删除走显式 delete；
 *   3. 引用格式是"模型可读的文本"，不是魔法 ID——模型看到引用就知道
 *      原始内容曾经存在、有多大、预览是什么。
 */
import { ForgeError, JsonlEventStore, uuid } from '@forgex/shared';

/** 证据类别（影响保留策略与审计检索） */
export const EVIDENCE_KINDS = ['tool_output', 'file_content', 'log_excerpt', 'diff', 'other'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export function isEvidenceKind(value: unknown): value is EvidenceKind {
  return typeof value === 'string' && (EVIDENCE_KINDS as readonly string[]).includes(value);
}

/** 证据引用（嵌入消息内容中的紧凑描述） */
export interface EvidenceRef {
  /** 证据 ID（ev_ 前缀） */
  id: string;
  kind: EvidenceKind;
  /** 原始内容字节数（UTF-8） */
  byteLen: number;
  /** 预览文本（前几百字符，已截断） */
  preview: string;
  /** 创建时间 ISO 8601 */
  createdAt: string;
  sessionId?: string;
}

/** 完整证据记录（引用 + 原文） */
export interface EvidenceRecord extends EvidenceRef {
  content: string;
}

/** 预览最大字符数（嵌入消息的部分必须足够小） */
export const PREVIEW_MAX_CHARS = 300;

/** 生成证据 ID */
export function newEvidenceId(): string {
  return `ev_${uuid()}`;
}

/** 生成预览：取前 N 个字符，去掉首尾空白 */
export function makePreview(content: string, maxChars: number = PREVIEW_MAX_CHARS): string {
  const trimmed = content.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}…`;
}

/**
 * 把证据引用渲染成"可嵌回消息"的文本。
 * 模型读到这段文本就知道：原文曾经存在、属于什么类别、多大、怎么引用。
 */
export function renderEvidencePlaceholder(ref: EvidenceRef): string {
  return (
    `[内容已外置为证据 evidence_id=${ref.id} kind=${ref.kind} 原始字节=${ref.byteLen}；` +
    `需要原文时可按 evidence_id 取回]\n预览:\n${ref.preview}`
  );
}

export interface PutEvidenceInput {
  kind: EvidenceKind;
  content: string;
  sessionId?: string;
  /** 附加元数据（工具名、路径等），仅存 JSON，不参与索引 */
  metadata?: Record<string, unknown>;
}

/**
 * 保留策略（14·X4）：证据库按会话累积，不设上限时"会话不清理 = 磁盘永久增长"。
 * 默认上限给得足够宽，避免正常任务被误删；真正的回收靠 prune()。
 */
export interface EvidenceStoreOptions {
  /** 保留条数上限（默认 5000） */
  maxRecords?: number;
  /** 保留字节上限（默认 64 MiB） */
  maxBytes?: number;
  /** 按时间淘汰（默认 0 = 不启用）；单位毫秒 */
  retentionMs?: number;
}

export const EVIDENCE_DEFAULT_MAX_RECORDS = 5000;
export const EVIDENCE_DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

export interface EvidencePruneResult {
  deleted: number;
  freedBytes: number;
  /** 因仍被引用（retainCount > 0）而跳过的条数 */
  skippedRetained: number;
  /** 因属于受保护会话而跳过的条数 */
  skippedProtected: number;
  remainingRecords: number;
  remainingBytes: number;
}

export interface EvidenceStats {
  records: number;
  bytes: number;
  retained: number;
}

interface StoredRecord {
  id: string;
  sessionId: string | null;
  kind: EvidenceKind;
  content: string;
  byteLen: number;
  createdAt: string;
}

interface StoredRecordWithRefs extends StoredRecord {
  retainCount: number;
}

export class EvidenceStore {
  private readonly events: JsonlEventStore;
  private readonly maxRecords: number;
  private readonly maxBytes: number;
  private readonly retentionMs: number;
  private protectedSessions = new Set<string>();

  constructor(dbPath: string, options: EvidenceStoreOptions = {}) {
    this.events = new JsonlEventStore(dbPath);
    this.maxRecords = Math.max(1, Math.floor(options.maxRecords ?? EVIDENCE_DEFAULT_MAX_RECORDS));
    this.maxBytes = Math.max(0, Math.floor(options.maxBytes ?? EVIDENCE_DEFAULT_MAX_BYTES));
    this.retentionMs = Math.max(0, Math.floor(options.retentionMs ?? 0));
  }

  /**
   * 存入证据，返回引用（内容不可变，重复 put 生成新 id）。
   * 写入后若超过字节上限，自动淘汰最旧的非引用/非受保护记录，避免无限增长。
   */
  put(input: PutEvidenceInput): EvidenceRef {
    if (!isEvidenceKind(input.kind)) {
      throw new ForgeError('EVIDENCE_STORE_ERROR', `非法证据类别: ${String(input.kind)}`);
    }
    if (input.content.length === 0) {
      throw new ForgeError('EVIDENCE_STORE_ERROR', '证据内容不能为空');
    }
    const id = newEvidenceId();
    const byteLen = Buffer.byteLength(input.content, 'utf8');
    const now = new Date().toISOString();
    const parent = this.events.readAll().findLast((event) => event.type === 'evidence.put');
    this.events.append('evidence.put', { id, sessionId: input.sessionId ?? null, kind: input.kind, content: input.content, byteLen, createdAt: now, metadata: input.metadata ?? null }, parent?.id ?? null);
    const ref: EvidenceRef = {
      id,
      kind: input.kind,
      byteLen,
      preview: makePreview(input.content),
      createdAt: now,
    };
    if (input.sessionId !== undefined) ref.sessionId = input.sessionId;
    if (this.maxBytes > 0 && this.stats().bytes > this.maxBytes) this.prune();
    return ref;
  }

  /** 按 ID 取完整记录；不存在返回 null */
  get(id: string): EvidenceRecord | null {
    const row = this.readRecords().get(id);
    if (!row) return null;
    const record: EvidenceRecord = {
      id,
      kind: row.kind,
      byteLen: row.byteLen,
      preview: makePreview(row.content),
      createdAt: row.createdAt,
      content: row.content,
    };
    if (row.sessionId !== null) record.sessionId = row.sessionId;
    return record;
  }

  /** Return evidence only when it belongs to the requesting session. */
  getForSession(id: string, sessionId: string): EvidenceRecord | null {
    const record = this.get(id);
    return record?.sessionId === sessionId ? record : null;
  }

  /** 按 ID 取引用（不读原文，校验存在性用） */
  getRef(id: string): EvidenceRef | null {
    const row = this.readRecords().get(id);
    if (!row) return null;
    const ref: EvidenceRef = {
      id,
      kind: row.kind,
      byteLen: row.byteLen,
      preview: makePreview(row.content.slice(0, PREVIEW_MAX_CHARS + 8)),
      createdAt: row.createdAt,
    };
    if (row.sessionId !== null) ref.sessionId = row.sessionId;
    return ref;
  }

  /** 列出某个 session 的证据引用（按时间升序） */
  listBySession(sessionId: string, limit = 200): EvidenceRef[] {
    return [...this.readRecords().values()].filter((row) => row.sessionId === sessionId)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt)).slice(0, Math.max(1, limit))
      .map((row) => ({ id: row.id, kind: row.kind, byteLen: row.byteLen, preview: makePreview(row.content.slice(0, PREVIEW_MAX_CHARS + 8)), createdAt: row.createdAt, sessionId }));
  }

  /**
   * 引用计数：消息被压缩/淘汰前 retain，引用消失后 release。
   * 仍在被引用的证据不会被 prune 或普通 delete 清掉。
   */
  retain(id: string, count = 1): boolean {
    const row = this.readRecords().get(id);
    if (!row) return false;
    const amount = Math.max(1, Math.floor(count));
    this.events.append('evidence.retain', { evidenceId: id, count: amount }, null);
    return true;
  }

  /** 释放引用；不会把计数放成负数（统计只用于判定"是否仍被引用"） */
  release(id: string, count = 1): boolean {
    const row = this.readRecords().get(id);
    if (!row) return false;
    const amount = Math.min(Math.max(1, Math.floor(count)), row.retainCount);
    if (amount <= 0) return true;
    this.events.append('evidence.release', { evidenceId: id, count: amount }, null);
    return true;
  }

  retainCount(id: string): number {
    return this.readRecords().get(id)?.retainCount ?? 0;
  }

  /**
   * 删除证据（会话清理用）；返回是否实际删除。
   * 默认拒绝删除仍被引用的证据——静默删掉会让上下文里的占位符永久失效。
   */
  delete(id: string, options: { force?: boolean } = {}): boolean {
    const row = this.readRecords().get(id);
    if (!row) return false;
    if (row.retainCount > 0 && options.force !== true) {
      throw new ForgeError('EVIDENCE_STORE_ERROR', `证据 ${id} 仍被引用 ${row.retainCount} 次，拒绝删除（确认无用请传 force）`, {
        details: { evidenceId: id, retainCount: row.retainCount },
      });
    }
    const parent = this.events.readAll().findLast((event) => event.data.evidenceId === id);
    this.events.append('evidence.delete', { evidenceId: id }, parent?.id ?? null);
    return true;
  }

  /** 清理某个 session 的全部证据；返回删除条数（仍在被引用的会被跳过） */
  purgeSession(sessionId: string, options: { force?: boolean } = {}): number {
    const ids = [...this.readRecords().values()]
      .filter((record) => record.sessionId === sessionId && (options.force === true || record.retainCount === 0))
      .map((record) => record.id);
    for (const id of ids) this.delete(id, options);
    return ids.length;
  }

  /** 受保护会话：prune 不清理其中证据（活跃会话仍可能在上下文里引用它们） */
  protectSession(sessionId: string): void {
    this.protectedSessions = new Set([...this.protectedSessions, sessionId]);
  }

  unprotectSession(sessionId: string): void {
    const next = new Set(this.protectedSessions);
    next.delete(sessionId);
    this.protectedSessions = next;
  }

  /**
   * 按保留策略淘汰：从最旧往新删，直到满足 maxRecords / maxBytes / retentionMs。
   * 被引用（retainCount > 0）与受保护会话的记录一律跳过——宁可超限也不破坏可用性。
   */
  prune(now: number = Date.now()): EvidencePruneResult {
    const records = this.readRecords();
    const rows = [...records.values()].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    let totalBytes = rows.reduce((sum, row) => sum + row.byteLen, 0);
    let totalRecords = rows.length;
    let deleted = 0;
    let freedBytes = 0;
    let skippedRetained = 0;
    let skippedProtected = 0;
    const expiredBefore = this.retentionMs > 0 ? now - this.retentionMs : Number.NEGATIVE_INFINITY;

    for (const row of rows) {
      const overCount = totalRecords > this.maxRecords;
      const overBytes = this.maxBytes > 0 && totalBytes > this.maxBytes;
      const expired = this.retentionMs > 0 && Date.parse(row.createdAt) < expiredBefore;
      if (!overCount && !overBytes && !expired) break;
      if (row.retainCount > 0) { skippedRetained += 1; continue; }
      if (row.sessionId !== null && this.protectedSessions.has(row.sessionId)) { skippedProtected += 1; continue; }
      this.delete(row.id, { force: true });
      deleted += 1;
      freedBytes += row.byteLen;
      totalBytes -= row.byteLen;
      totalRecords -= 1;
    }

    return { deleted, freedBytes, skippedRetained, skippedProtected, remainingRecords: totalRecords, remainingBytes: totalBytes };
  }

  stats(): EvidenceStats {
    const rows = [...this.readRecords().values()];
    return {
      records: rows.length,
      bytes: rows.reduce((sum, row) => sum + row.byteLen, 0),
      retained: rows.filter((row) => row.retainCount > 0).length,
    };
  }

  /** 统计（监控/测试用） */
  count(sessionId?: string): number {
    if (sessionId !== undefined) {
      return [...this.readRecords().values()].filter((record) => record.sessionId === sessionId).length;
    }
    return this.readRecords().size;
  }

  close(): void { /* JSONL appends are synchronous and require no flush. */ }

  private readRecords(): Map<string, StoredRecordWithRefs> {
    const records = new Map<string, StoredRecordWithRefs>();
    for (const event of this.events.readAll()) {
      if (event.type === 'evidence.put' && typeof event.data.id === 'string' && typeof event.data.content === 'string') {
        const row = event.data as unknown as StoredRecord;
        records.set(row.id, { ...row, retainCount: records.get(row.id)?.retainCount ?? 0 });
      }
      if (event.type === 'evidence.retain' && typeof event.data.evidenceId === 'string') {
        const row = records.get(event.data.evidenceId);
        if (row) row.retainCount += Math.max(1, Math.floor(Number(event.data.count) || 1));
      }
      if (event.type === 'evidence.release' && typeof event.data.evidenceId === 'string') {
        const row = records.get(event.data.evidenceId);
        if (row) row.retainCount = Math.max(0, row.retainCount - Math.max(1, Math.floor(Number(event.data.count) || 1)));
      }
      if (event.type === 'evidence.delete' && typeof event.data.evidenceId === 'string') records.delete(event.data.evidenceId);
    }
    return records;
  }
}
