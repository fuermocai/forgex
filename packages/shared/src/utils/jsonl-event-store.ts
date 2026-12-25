import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, truncateSync } from 'node:fs';
import { dirname } from 'node:path';
import { ForgeError } from '../errors/index.js';
import { uuid } from './id.js';

/** Append-only JSONL event record. */
export interface JsonlEvent {
  id: string;
  parentId: string | null;
  ts: string;
  type: string;
  data: Record<string, unknown>;
}

export interface JsonlEventStoreOptions {
  /** Avoid creating an empty log during read-only access; append creates it on demand. */
  createIfMissing?: boolean;
}

/** 读取时被丢弃并截断的尾部半行（写入被中断留下的残片）。 */
export interface JsonlTailRepair {
  /** 1-based 行号 */
  line: number;
  /** 被截掉的字节数 */
  droppedBytes: number;
}

/** Append-only event log shared by all persistent ForgeX subsystems. */
export class JsonlEventStore {
  private readonly path: string;
  private readonly memoryEvents: JsonlEvent[] | null;
  private readonly createIfMissing: boolean;
  private cache: JsonlEvent[] | null = null;
  private cacheSize = -1;
  private tailRepair?: JsonlTailRepair;

  constructor(path: string, options: JsonlEventStoreOptions = {}) {
    this.path = path;
    this.memoryEvents = path === ':memory:' ? [] : null;
    this.createIfMissing = options.createIfMissing ?? true;
    if (path !== ':memory:') {
      if (this.createIfMissing) {
        mkdirSync(dirname(path), { recursive: true });
        if (!existsSync(path)) closeSync(openSync(path, 'a'));
      }
    }
  }

  readAll(): JsonlEvent[] {
    if (this.memoryEvents) return this.memoryEvents.map(cloneEvent);
    if (!existsSync(this.path)) return [];
    const size = statSync(this.path).size;
    if (this.cache && size === this.cacheSize) return this.cache.map(cloneEvent);
    let text: string;
    try {
      text = readFileSync(this.path, 'utf8');
    } catch (err) {
      throw new ForgeError('SESSION_ERROR', `无法读取事件文件: ${this.path}`, { cause: err });
    }
    const events: JsonlEvent[] = [];
    const lines = text.split(/\r?\n/);
    const endsWithNewline = text.endsWith('\n');
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue;
      try {
        const value: unknown = JSON.parse(line);
        if (!isJsonlEvent(value)) throw new TypeError('事件字段无效');
        events.push(value);
      } catch (err) {
        // 末行没有换行 → 上一次 append 被中断，只剩半行。
        // 只有"前面已经有完整事件"时才算可修复的崩溃尾部；整文件都是垃圾则仍然拒绝。
        const isUnterminatedTail = index === lines.length - 1 && !endsWithNewline && events.length > 0;
        if (isUnterminatedTail) {
          // 末行没有换行 → 上一次 append 被中断，只剩半行。
          // 丢弃并截断到最后一个换行，否则后续 append 会让这半行变成"中间行损坏"。
          this.tailRepair = { line: index + 1, droppedBytes: this.truncateUnterminatedTail(text) };
          break;
        }
        throw new ForgeError('SESSION_ERROR', `事件文件第 ${index + 1} 行损坏，拒绝忽略`, {
          cause: err,
          details: { path: this.path, line: index + 1 },
        });
      }
    }
    this.cache = events;
    this.cacheSize = existsSync(this.path) ? statSync(this.path).size : 0;
    return events.map(cloneEvent);
  }

  /** 最近一次读取时修复掉的尾部半行；没有修复时为 undefined。 */
  get lastTailRepair(): JsonlTailRepair | undefined {
    return this.tailRepair;
  }

  /**
   * 把文件截断到最后一个换行之后，返回丢弃的字节数。
   * 截断失败（只读文件系统）时不抛错：调用方仍然读到丢弃半行后的完整事件。
   */
  private truncateUnterminatedTail(text: string): number {
    const newlineIndex = text.lastIndexOf('\n');
    const keepChars = newlineIndex + 1;
    const droppedBytes = Buffer.byteLength(text.slice(keepChars), 'utf8');
    try {
      truncateSync(this.path, Buffer.byteLength(text.slice(0, keepChars), 'utf8'));
    } catch {
      // 忽略：读取语义已保证半行不会被当成事件
    }
    return droppedBytes;
  }

  append(type: string, data: Record<string, unknown>, parentId: string | null = null): JsonlEvent {
    const event: JsonlEvent = { id: uuid(), parentId, ts: new Date().toISOString(), type, data };
    const line = `${JSON.stringify(event)}\n`;
    try {
      if (this.memoryEvents) this.memoryEvents.push(event);
      else {
        mkdirSync(dirname(this.path), { recursive: true });
        appendFileSync(this.path, line, { encoding: 'utf8', flag: 'a' });
        this.cache?.push(event);
        // 审计项 13·C3：高频追加不该为"自己写进去的字节"再付一次 stat 系统调用。
        // 增量累加仍然能正确失效缓存：外部进程追加会让真实大小 > cacheSize，
        // 下一次 readAll 的 stat 比较依然失配并重读；只有 cacheSize 未知（-1）时保持未知。
        this.cacheSize = this.cacheSize >= 0
          ? this.cacheSize + Buffer.byteLength(line, 'utf8')
          : -1;
      }
    } catch (err) {
      throw new ForgeError('SESSION_ERROR', `写入事件失败: ${type}`, { cause: err, details: { path: this.path } });
    }
    return cloneEvent(event);
  }

  get filePath(): string { return this.path; }

  close(): void { /* Appends are synchronous; there is no open descriptor to flush. */ }
}

function isJsonlEvent(value: unknown): value is JsonlEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  return typeof event.id === 'string'
    && (typeof event.parentId === 'string' || event.parentId === null)
    && typeof event.ts === 'string'
    && typeof event.type === 'string'
    && Boolean(event.data && typeof event.data === 'object' && !Array.isArray(event.data));
}

function cloneEvent(event: JsonlEvent): JsonlEvent {
  return { ...event, data: { ...event.data } };
}
