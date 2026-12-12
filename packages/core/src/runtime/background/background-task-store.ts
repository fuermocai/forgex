/**
 * 后台任务落盘：每个任务一个日志文件 + 一份追加写任务记录。
 *
 * 为什么落盘：
 *  - 后台输出可能很长，不能全部塞进模型上下文；
 *  - 任务结束通知与工具结果解耦，模型之后才按需分页读取；
 *  - 进程异常退出后，只有落盘记录能还原"当时有哪些任务在跑"。
 *
 * 目录不可用时不抛错：降级为纯内存任务（可用性优先），但调用方会看到
 * outputPath 为空，从而知道日志没有落盘。
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Logger } from '@forgex/shared';

export type BackgroundPersistRecordType = 'queued' | 'started' | 'settled';

export interface BackgroundPersistRecord {
  v: 1;
  taskId: string;
  type: BackgroundPersistRecordType;
  ts: number;
  snapshot: Record<string, unknown>;
}

const RECORD_FILE = 'tasks.jsonl';

export class BackgroundTaskStore {
  private readonly dir: string | undefined;
  private readonly logger: Logger | undefined;
  private readonly writtenBytes = new Map<string, number>();
  private readonly truncatedTasks = new Set<string>();
  /** 未启用落盘时的内存兜底（同样受上限约束） */
  private readonly memory = new Map<string, Buffer>();

  constructor(dir: string | undefined, logger?: Logger) {
    this.logger = logger;
    this.dir = dir ? prepareDirectory(dir, logger) : undefined;
  }

  get enabled(): boolean {
    return this.dir !== undefined;
  }

  /** 返回任务日志路径；未启用落盘时返回 undefined */
  outputPath(taskId: string): string | undefined {
    if (!this.dir) return undefined;
    return join(this.dir, `${taskId}.log`);
  }

  /**
   * 追加输出。达到上限后停止写入并标记截断（不抛错）。
   * 返回累计写入字节数与是否已截断。
   */
  appendOutput(taskId: string, text: string, maxBytes: number): { bytes: number; truncated: boolean } {
    const used = this.writtenBytes.get(taskId) ?? 0;
    if (used >= maxBytes) {
      this.truncatedTasks.add(taskId);
      return { bytes: used, truncated: true };
    }
    const path = this.outputPath(taskId);
    const buffer = Buffer.from(text, 'utf8');
    const room = maxBytes - used;
    const take = buffer.length > room ? buffer.subarray(0, room) : buffer;
    if (path) {
      try {
        appendFileSync(path, take);
      } catch (err) {
        this.logger?.warn('后台任务日志写入失败', {
          taskId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } else {
      this.memory.set(taskId, Buffer.concat([this.memory.get(taskId) ?? Buffer.alloc(0), take]));
    }
    const next = used + take.length;
    this.writtenBytes.set(taskId, next);
    if (next >= maxBytes) this.truncatedTasks.add(taskId);
    return { bytes: next, truncated: this.truncatedTasks.has(taskId) };
  }

  /** 按字节分页读取 */
  readOutput(taskId: string, offsetBytes: number, maxBytes: number): {
    text: string;
    nextOffset: number;
    eof: boolean;
    totalBytes: number;
    truncated: boolean;
  } {
    const path = this.outputPath(taskId);
    if (!path || !existsSync(path)) {
      const buffer = this.memory.get(taskId);
      if (buffer) {
        const start = Math.max(0, Math.min(offsetBytes, buffer.length));
        const end = Math.max(start, Math.min(start + Math.max(1, maxBytes), buffer.length));
        return {
          text: buffer.subarray(start, end).toString('utf8'),
          nextOffset: end,
          eof: end >= buffer.length,
          totalBytes: buffer.length,
          truncated: this.truncatedTasks.has(taskId),
        };
      }
      const total = this.writtenBytes.get(taskId) ?? 0;
      return { text: '', nextOffset: offsetBytes, eof: true, totalBytes: total, truncated: this.truncatedTasks.has(taskId) };
    }
    let buffer: Buffer;
    try {
      buffer = readFileSync(path);
    } catch (err) {
      this.logger?.warn('后台任务日志读取失败', {
        taskId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { text: '', nextOffset: offsetBytes, eof: true, totalBytes: 0, truncated: false };
    }
    const start = Math.max(0, Math.min(offsetBytes, buffer.length));
    const end = Math.max(start, Math.min(start + Math.max(1, maxBytes), buffer.length));
    return {
      text: buffer.subarray(start, end).toString('utf8'),
      nextOffset: end,
      eof: end >= buffer.length,
      totalBytes: buffer.length,
      truncated: this.truncatedTasks.has(taskId),
    };
  }

  outputBytes(taskId: string): number {
    return this.writtenBytes.get(taskId) ?? 0;
  }

  isTruncated(taskId: string): boolean {
    return this.truncatedTasks.has(taskId);
  }

  appendRecord(record: BackgroundPersistRecord): void {
    if (!this.dir) return;
    try {
      appendFileSync(join(this.dir, RECORD_FILE), `${JSON.stringify(record)}\n`, 'utf8');
    } catch (err) {
      this.logger?.warn('后台任务记录写入失败', {
        taskId: record.taskId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 读取历史记录；单行损坏只丢弃该行，不放弃整体恢复 */
  readRecords(): BackgroundPersistRecord[] {
    if (!this.dir) return [];
    const path = join(this.dir, RECORD_FILE);
    if (!existsSync(path)) return [];
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch (err) {
      this.logger?.warn('后台任务记录读取失败', { error: err instanceof Error ? err.message : String(err) });
      return [];
    }
    const records: BackgroundPersistRecord[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as BackgroundPersistRecord;
        if (parsed?.v !== 1 || typeof parsed.taskId !== 'string' || typeof parsed.type !== 'string') continue;
        if (!parsed.snapshot || typeof parsed.snapshot !== 'object') continue;
        records.push(parsed);
      } catch {
        // 损坏行只影响该条任务，继续读取其余记录
      }
    }
    return records;
  }
}

function prepareDirectory(dir: string, logger?: Logger): string | undefined {
  try {
    mkdirSync(dir, { recursive: true });
    return dir;
  } catch (err) {
    logger?.warn('后台任务日志目录不可用，降级为内存模式', {
      dir,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}
