/**
 * ProgressDetector：AgentLoop 的多维"是否有实际进展"检测。
 *
 * 旧实现只检测"连续 N 次完全相同的工具调用签名"（A→A→A），
 * 无法识别 A→B→A→B 循环、反复读取同一批文件、改了又改但测试一直失败等停滞。
 *
 * 本模块是一个纯状态机，不依赖具体工具/模型实现，便于单测：
 *  - exact_repeat  : 连续 N 次完全相同的调用集合（保留旧语义）；
 *  - cycle         : 周期性循环，如 A→B→A→B→A→B（含参数形状归一化）；
 *  - file_reread   : 连续多轮只读取已读过的文件、没有引入新文件；
 *  - repeated_error: 连续多轮出现同一个工具错误；
 *  - token_budget  : 模型累计 Token 超过预算；
 *  - time_budget   : 本轮累计运行时间超过预算。
 *
 * 不在本模块范围（见交付报告）：验收条件完成数（需 TaskVerifier 接入）、
 * 文件 Hash / Git Diff（Dispatcher 目前不返回文件状态，用文件路径重复做代理）。
 */

import { createHash } from 'node:crypto';
import type { ToolResult } from '@forgex/shared';

export type ProgressDimension =
  | 'exact_repeat'
  | 'cycle'
  | 'file_reread'
  | 'repeated_error'
  | 'token_budget'
  | 'time_budget';

export interface StallDetection {
  dimension: ProgressDimension;
  message: string;
}

export interface ProgressDetectorOptions {
  /** 连续完全相同调用次数，默认 3（与旧 AgentLoop 行为一致） */
  repeatThreshold?: number;
  /** 周期重复次数，默认 3（A→B 需 6 次调用才判定） */
  cycleThreshold?: number;
  /** 循环检测的最大周期，默认 4 */
  maxPeriod?: number;
  /** 连续多少轮只读已读文件判定停滞，默认 4 */
  fileRereadThreshold?: number;
  /** 连续多少轮出现同一错误判定停滞，默认 3 */
  errorRepeatThreshold?: number;
  /** Token 总预算，<=0 表示不限制 */
  maxTokens?: number;
  /** 运行时长预算（毫秒），<=0 表示不限制 */
  maxDurationMs?: number;
  /** 内部历史保留上限，默认 24 */
  historyLimit?: number;
}

/** 一轮工具调用在执行前可观察到的特征 */
export interface CallSample {
  /** 工具名 + 参数稳定序列化后的签名 */
  signatures: ReadonlyArray<string>;
  /** 工具名 + 参数键集合（忽略参数值）的签名，用于识别参数变化的循环 */
  shapeSignatures: ReadonlyArray<string>;
  toolNames: ReadonlyArray<string>;
  /** 本轮读取的文件路径 */
  readFiles: ReadonlyArray<string>;
}

/** 工具执行后的结果特征（只取判定所需字段，便于测试） */
export interface ResultSample {
  ok: boolean;
  summary: string;
  error?: { code?: string; message?: string };
}

const DEFAULTS = {
  repeatThreshold: 3,
  cycleThreshold: 3,
  maxPeriod: 4,
  fileRereadThreshold: 4,
  errorRepeatThreshold: 3,
  historyLimit: 24,
};

/**
 * 从工具调用参数中提取被读取的文件路径。
 * 只识别明显的读取类工具，避免把写入/执行命令的路径误算为"重复读取"。
 */
export function extractReadPaths(toolName: string, args: unknown): string[] {
  const normalized = toolName.toLowerCase();
  const readVerbs = ['read', 'view', 'cat', 'open', 'show', 'head', 'tail', 'get_file', 'getfile'];
  const isReadTool = readVerbs.some((verb) =>
    normalized === verb || normalized.startsWith(`${verb}_`) || normalized.endsWith(`_${verb}`));
  if (!isReadTool) return [];
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  const record = args as Record<string, unknown>;
  const candidates = [record.path, record.file_path, record.filePath, record.file, record.filename, record.target];
  return candidates
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .map((value) => value);
}

/** 工具结果中可判定的错误签名；成功或无错误信息时返回 null。 */
export function resultErrorSignature(result: ResultSample): string | null {
  if (result.ok) return null;
  const code = result.error?.code ?? '';
  const message = result.error?.message ?? result.summary ?? '';
  return `${code}:${message.slice(0, 200)}`;
}

export class ProgressDetector {
  private readonly repeatThreshold: number;
  private readonly cycleThreshold: number;
  private readonly maxPeriod: number;
  private readonly fileRereadThreshold: number;
  private readonly errorRepeatThreshold: number;
  private readonly historyLimit: number;
  private readonly maxTokens: number;
  private readonly maxDurationMs: number;
  private readonly startedAt: number;

  private readonly signatures: string[] = [];
  private readonly shapeSignatures: string[] = [];
  private readonly errorSignatures: string[] = [];
  private readonly seenFiles = new Set<string>();
  private readonly observedEvidence = new Set<string>();
  private fileRereadStreak = 0;
  private totalTokens = 0;

  constructor(options: ProgressDetectorOptions = {}, now = Date.now()) {
    this.repeatThreshold = Math.max(2, Math.floor(options.repeatThreshold ?? DEFAULTS.repeatThreshold));
    this.cycleThreshold = Math.max(2, Math.floor(options.cycleThreshold ?? DEFAULTS.cycleThreshold));
    this.maxPeriod = Math.max(2, Math.floor(options.maxPeriod ?? DEFAULTS.maxPeriod));
    this.fileRereadThreshold = Math.max(2, Math.floor(options.fileRereadThreshold ?? DEFAULTS.fileRereadThreshold));
    this.errorRepeatThreshold = Math.max(2, Math.floor(options.errorRepeatThreshold ?? DEFAULTS.errorRepeatThreshold));
    this.historyLimit = Math.max(4, Math.floor(options.historyLimit ?? DEFAULTS.historyLimit));
    this.maxTokens = Math.max(0, Math.floor(options.maxTokens ?? 0));
    this.maxDurationMs = Math.max(0, Math.floor(options.maxDurationMs ?? 0));
    this.startedAt = now;
  }

  /** 累加模型实际用量（AgentLoop 在每次 chat 返回后调用） */
  addTokens(tokens: number): void {
    if (Number.isFinite(tokens) && tokens > 0) this.totalTokens += tokens;
  }

  get observedTokens(): number {
    return this.totalTokens;
  }

  /** 预算检查放在每轮模型请求之前，避免超预算后继续发起请求。 */
  checkBudget(now = Date.now()): StallDetection | null {
    if (this.maxTokens > 0 && this.totalTokens > this.maxTokens) {
      return {
        dimension: 'token_budget',
        message: `模型累计消耗 ${this.totalTokens} tokens，超过预算 ${this.maxTokens}`,
      };
    }
    const elapsed = now - this.startedAt;
    if (this.maxDurationMs > 0 && elapsed >= this.maxDurationMs) {
      return {
        dimension: 'time_budget',
        message: `本轮已运行 ${elapsed}ms，超过预算 ${this.maxDurationMs}ms`,
      };
    }
    return null;
  }

  /** 工具执行前观察一轮调用，返回停滞原因（null 表示进展正常）。 */
  observeCalls(sample: CallSample): StallDetection | null {
    const signature = [...sample.signatures].sort().join('|');
    const shape = [...sample.shapeSignatures].sort().join('|');
    this.pushTrimmed(this.signatures, signature);
    this.pushTrimmed(this.shapeSignatures, shape);

    if (this.isStreak(this.signatures, this.repeatThreshold)) {
      return {
        dimension: 'exact_repeat',
        message: `连续 ${this.repeatThreshold} 次完全相同的工具调用`,
      };
    }

    if (this.hasCycle()) {
      return {
        dimension: 'cycle',
        message: `检测到周期性重复的调用序列（周期 ≤ ${this.maxPeriod}）`,
      };
    }

    // 文件重复读取：本轮读到的文件全部是历史已读文件，且持续多轮。
    const files = [...new Set(sample.readFiles)].filter((path) => path.length > 0);
    const hasNewFile = files.some((path) => !this.seenFiles.has(path));
    if (files.length > 0 && !hasNewFile) this.fileRereadStreak += 1;
    else this.fileRereadStreak = 0;
    for (const path of files) this.seenFiles.add(path);
    if (this.fileRereadStreak >= this.fileRereadThreshold) {
      return {
        dimension: 'file_reread',
        message: `连续 ${this.fileRereadStreak} 轮只读取已读过的文件，没有新证据`,
      };
    }

    return null;
  }

  /**
   * Actual local file evidence, not model-reported progress. A previously unseen
   * range/content or confirmed edit version resets shape/exact stagnation history.
   * Previously observed versions remain remembered, so toggling A/B cannot reset
   * the detector forever. Bound memory and leave hard budgets unchanged.
   */
  observeFileEvidence(toolName: string, result: ToolResult): boolean {
    if (!result.ok || result.executionState !== 'completed' || result.error?.outcomeUnknown) return false;
    const data = result.data;
    if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.path !== 'string') return false;
    let evidence: string;
    if (toolName === 'read_file') {
      const {startLine,endLine,content}=data;
      // A bounded read may report truncated=true simply because the requested
      // range ends before EOF. Only count complete returned lines.
      if (typeof startLine!=='number'||typeof endLine!=='number'||!Number.isInteger(startLine)||!Number.isInteger(endLine)||startLine<1||endLine<startLine||typeof content!=='string'||content.split('\n').length!==endLine-startLine+1) return false;
      evidence=JSON.stringify(['read',data.path,startLine,endLine,createHash('sha256').update(content).digest('hex')]);
    } else if (['edit_file','edit_file_hashline','write_file'].includes(toolName)) {
      if(result.truncated||data.changed!==true||typeof data.contentHash!=='string'||!/^[a-f0-9]{64}$/i.test(data.contentHash))return false;
      evidence=JSON.stringify(['edit',data.path,data.contentHash]);
    } else return false;
    if(this.observedEvidence.has(evidence)||this.observedEvidence.size>=256)return false;
    this.observedEvidence.add(evidence);
    this.signatures.length=0;
    this.shapeSignatures.length=0;
    this.errorSignatures.length=0;
    this.fileRereadStreak=0;
    return true;
  }

  /** 工具执行后观察结果；出现成功结果会清空错误历史。 */
  observeResults(results: ReadonlyArray<ResultSample>): StallDetection | null {
    const failure = results.find((result) => !result.ok);
    if (!failure) {
      this.errorSignatures.length = 0;
      return null;
    }
    const signature = resultErrorSignature(failure);
    if (!signature) {
      this.errorSignatures.length = 0;
      return null;
    }
    this.pushTrimmed(this.errorSignatures, signature);
    if (this.isStreak(this.errorSignatures, this.errorRepeatThreshold)) {
      return {
        dimension: 'repeated_error',
        message: `连续 ${this.errorRepeatThreshold} 轮出现相同错误（${signature.slice(0, 80)}）`,
      };
    }
    return null;
  }

  private pushTrimmed(history: string[], value: string): void {
    history.push(value);
    while (history.length > this.historyLimit) history.shift();
  }

  private isStreak(history: ReadonlyArray<string>, length: number): boolean {
    if (history.length < length) return false;
    const tail = history.slice(history.length - length);
    return tail.every((value) => value === tail[0]);
  }

  /** 在严格签名与形状签名上分别检查周期模式；周期 1 由 exact_repeat 覆盖。 */
  private hasCycle(): boolean {
    for (const history of [this.signatures, this.shapeSignatures]) {
      for (let period = 2; period <= this.maxPeriod; period += 1) {
        const needed = period * this.cycleThreshold;
        if (history.length < needed) continue;
        const window = history.slice(history.length - needed);
        let matches = true;
        for (let index = 0; index < needed && matches; index += 1) {
          if (window[index] !== window[index % period]) matches = false;
        }
        if (matches) return true;
      }
    }
    return false;
  }
}
