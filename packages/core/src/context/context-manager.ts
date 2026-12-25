/**
 * ContextManager：上下文窗口预算与确定性压缩。
 *
 * 为什么不用 LLM 做摘要：
 *  - 摘要会引入额外模型调用（成本、延迟、不确定性）；
 *  - 在内网/离线场景下，摘要模型可能与主模型不同，增加部署复杂度；
 *  - 确定性压缩可测试、可审计、不会"编造"历史内容。
 *
 * 压缩顺序（从破坏性最小到最大）：
 *  1. 截断历史工具输出（最占空间的通常是日志/diff）；
 *  2. 按"用户消息"边界删除最旧的完整轮次；
 *  3. 进一步强截断工具与助手消息；
 *  4. 最后按需截断当前轮次内容，保证请求一定不超限。
 *
 * 协议安全：只从 user 消息处切割，因此不会产生"孤立 tool_result"或
 * "缺失 tool_result"的非法序列；调用方仍需在发送前做一次协议校验。
 */
import type { ChatMessage } from '@forgex/shared';
import { estimateMessagesTokens, estimateTokens, truncateUtf8 } from '@forgex/shared';
import { renderEvidencePlaceholder, type EvidenceStore } from './evidence-store.js';

export interface ContextManagerOptions {
  systemPrompt: string;
  /** 模型上下文窗口（token） */
  contextWindow: number;
  /** 预留给模型输出的 token */
  maxOutputTokens: number;
  /** 额外安全边距（token），默认 512 */
  safetyMarginTokens?: number;
  /** 单条工具结果在第一次压缩时的 token 上限，默认 900 */
  toolResultMaxTokens?: number;
  /**
   * 证据外置存储（可选）。
   * 提供后，压缩流程会多一个"第 0 步"：超限场景下先把超长工具输出
   * 整体搬入证据库，消息里只留引用——比直接截断更可恢复。
   */
  evidenceStore?: EvidenceStore;
  /** 证据归属的会话 ID（外置时记录，便于会话结束清理） */
  evidenceSessionId?: string;
  /** 触发证据外置的单条工具输出 token 阈值，默认 600 */
  evidenceMinTokens?: number;
  /**
   * 判定"必须保留"的消息（审计项 14·X2）。
   * 默认实现按约束关键词识别用户消息（不要/必须/禁止/never/must…）。
   * 被标记的消息在删除与截断阶段优先级最低；预算仍然不够时才会被最后处理，
   * 因此不会把请求顶到 CONTEXT_OVERFLOW。
   */
  isPinned?: (message: ChatMessage) => boolean;
}

export interface BuildResult {
  messages: ChatMessage[];
  /** 本次构建是否发生了压缩（截断或删除或外置） */
  compressed: boolean;
  /** 被删除的消息条数 */
  dropped: number;
  /** 本次外置为证据的工具输出条数 */
  externalized: number;
  /** 当前估算 token */
  estimatedTokens: number;
  withinBudget: boolean;
  /** 本次仍在上下文里的"必须保留"消息条数 */
  pinned: number;
}

export interface RequestContext {
  additionalMessages?: ReadonlyArray<ChatMessage>;
  tools?: ReadonlyArray<unknown>;
  /** Pure request-only projection; original history and evidence stay intact. */
  projectMessages?: (messages: ReadonlyArray<ChatMessage>) => ReadonlyArray<ChatMessage>;
  /** Provider-calibrated input estimate multiplier, for opt-in contexts. */
  estimateFactor?: number;
}

const DEFAULT_SAFETY_MARGIN = 512;
const DEFAULT_TOOL_RESULT_TOKENS = 900;
const DEFAULT_EVIDENCE_MIN_TOKENS = 600;

/**
 * 约束类用户消息的默认识别规则（14·X2）。
 * 只认"明确写下来的约束"，不做语义猜测：早期被丢掉的"不要改测试"、
 * "必须保留 X 文件"这类指令，代价远高于多留几百 token。
 */
const CONSTRAINT_MARKERS = [
  '不要', '不许', '不准', '禁止', '必须', '务必', '切记', '只能', '不得',
  'never', 'do not', "don't", 'must ', 'must not', 'required', 'only ',
];

/**
 * 会话轮换阈值：上下文使用达到窗口的 90% 时，在轮次结束后交接给新会话。
 * 固定值，不开放用户配置（与设计约定一致）。
 */
export const CONTEXT_ROTATION_THRESHOLD = 0.9;

/** 交接材料的默认 token 上限（超出后按 UTF-8 安全截断） */
const DEFAULT_HANDOFF_MAX_TOKENS = 1200;

export interface HandoffBriefOptions {
  /** 父会话 id，写入交接材料便于追溯 */
  parentSessionId?: string;
  /** 交接材料 token 上限，默认 1200 */
  maxTokens?: number;
  /** 保留最近多少条用户指令，默认 3 */
  maxUserEntries?: number;
}

export interface HandoffBrief {
  /** 交接材料正文（确定性生成，不含模型推测） */
  text: string;
  /** 生成材料时源会话的消息条数 */
  messageCount: number;
  /** 交接消息自身的 token 估算（不含 system） */
  estimatedTokens: number;
  /** 是否因超长被截断 */
  truncated: boolean;
}

export class ContextManager {
  private systemMessage: ChatMessage;
  private contextWindow: number;
  private maxOutputTokens: number;
  private readonly safetyMargin: number;
  private readonly toolResultMaxTokens: number;
  private readonly evidenceStore?: EvidenceStore;
  private evidenceSessionId?: string;
  private readonly evidenceMinTokens: number;
  private readonly isPinned: (message: ChatMessage) => boolean;
  private history: ChatMessage[] = [];
  private compressionCount = 0;
  /** 本次会话观测到的 token 峰值（压缩前），用于会话轮换判据 */
  private peakTokens = 0;
  /** 当前上下文仍持有占位符的证据（14·X4 引用计数）：消失时 release，避免证据被永久钉住 */
  private readonly retainedEvidence = new Set<string>();

  constructor(options: ContextManagerOptions) {
    if (!options.systemPrompt.trim()) {
      throw new Error('ContextManager 需要非空的 systemPrompt');
    }
    if (options.contextWindow < 1024) {
      throw new Error('contextWindow 必须 >= 1024');
    }
    this.systemMessage = { role: 'system', content: options.systemPrompt };
    this.contextWindow = options.contextWindow;
    this.maxOutputTokens = Math.max(256, options.maxOutputTokens);
    this.safetyMargin = Math.max(0, options.safetyMarginTokens ?? DEFAULT_SAFETY_MARGIN);
    this.toolResultMaxTokens = Math.max(128, options.toolResultMaxTokens ?? DEFAULT_TOOL_RESULT_TOKENS);
    if (options.evidenceStore !== undefined) this.evidenceStore = options.evidenceStore;
    if (options.evidenceSessionId !== undefined) this.evidenceSessionId = options.evidenceSessionId;
    this.evidenceMinTokens = Math.max(128, options.evidenceMinTokens ?? DEFAULT_EVIDENCE_MIN_TOKENS);
    this.isPinned = options.isPinned ?? defaultIsPinned;
  }

  /** 追加消息（调用方负责保证 tool 消息与 tool_call 的配对） */
  append(message: ChatMessage): void {
    this.history.push(message);
  }

  /**
   * 替换系统提示词（运行时切换计划模式等场景）。
   * 历史消息不受影响，下一次 build() 即生效。
   */
  setSystemPrompt(prompt: string): void {
    if (!prompt.trim()) throw new Error('systemPrompt 不能为空');
    this.systemMessage = { role: 'system', content: prompt };
  }

  /** 运行时切换模型后同步上下文预算 */
  setLimits(contextWindow: number, maxOutputTokens: number): void {
    if (contextWindow < 1024) throw new Error('contextWindow 必须 >= 1024');
    this.contextWindow = contextWindow;
    this.maxOutputTokens = Math.max(256, maxOutputTokens);
  }

  appendAll(messages: ReadonlyArray<ChatMessage>): void {
    for (const message of messages) this.history.push(message);
  }

  /** 用一组消息替换历史（不含 system），用于会话恢复或协议修复 */
  replace(messages: ReadonlyArray<ChatMessage>): void {
    this.history = messages.filter((message) => message.role !== 'system').map((message) => ({ ...message }));
    this.peakTokens = 0;
  }

  reset(): void {
    this.history = [];
    this.peakTokens = 0;
  }

  get raw(): ReadonlyArray<ChatMessage> {
    return this.history;
  }

  get compressedTimes(): number {
    return this.compressionCount;
  }

  /** 模型上下文窗口（token），供轮换状态展示 */
  get windowTokens(): number {
    return this.contextWindow;
  }

  /** 当前会话上下文使用比例：0-1（分子含 system、历史与工具声明，分母为上下文窗口） */
  usageRatio(request: RequestContext = {}): number {
    return this.estimatedTokens(request) / this.contextWindow;
  }

  /** 本次会话观测到的峰值占用比例（压缩前） */
  get peakUsageRatio(): number {
    return this.peakTokens / this.contextWindow;
  }

  /** 轮换判据使用的占用比例：当前值与峰值取大 */
  rotationUsageRatio(request: RequestContext = {}): number {
    return Math.max(this.usageRatio(request), this.peakUsageRatio);
  }

  /** 是否已达到会话轮换阈值（默认上下文窗口的 90%） */
  shouldRotate(request: RequestContext = {}): boolean {
    return this.rotationUsageRatio(request) >= CONTEXT_ROTATION_THRESHOLD;
  }

  /** 新会话只保留交接材料时的估算 token（含 system） */
  estimateHandoffTokens(handoff: string): number {
    return estimateMessagesTokens([this.systemMessage, { role: 'user', content: handoff }]);
  }

  /**
   * 生成确定性交接材料。
   *
   * 为什么不再调用模型做摘要：轮换发生在轮次结束后，额外一次模型请求会拖长响应、
   * 增加成本，并且可能把推测写进新会话。这里只摘录日志中可直接验证的事实
   * （最近用户目标、最近指令、工具执行次数、最近助手结论），长度受预算约束，
   * 保证新会话不会因为交接材料过长而立刻再次触发轮换。
   */
  handoffBrief(options: HandoffBriefOptions = {}): HandoffBrief {
    const users = this.history.filter((message) => message.role === 'user' && message.content?.trim());
    const assistants = this.history.filter((message) => message.role === 'assistant' && message.content?.trim());
    const tools = this.history.filter((message) => message.role === 'tool');
    const maxUserEntries = Math.max(1, options.maxUserEntries ?? 3);
    const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

    const lines: string[] = [
      '[会话交接材料]',
      '说明：本材料由本地规则从会话事件生成，未调用模型；原始记录完整保留在父会话事件日志中。',
    ];
    if (options.parentSessionId) lines.push(`父会话：${options.parentSessionId}`);
    lines.push(`源会话消息条数：${this.history.length}（用户 ${users.length} / 助手 ${assistants.length} / 工具 ${tools.length}）`);

    const goal = users.at(-1);
    if (goal?.content) lines.push(`最近用户目标：${clip(goal.content.trim(), 600)}`);

    const recentUsers = users.slice(-maxUserEntries);
    if (recentUsers.length > 0) {
      lines.push('最近用户指令：');
      for (const message of recentUsers) lines.push(`- ${clip(message.content!.trim(), 200)}`);
    }

    const lastAssistant = assistants.at(-1);
    if (lastAssistant?.content) lines.push(`最近助手结论：${clip(lastAssistant.content.trim(), 500)}`);

    const toolCounts = new Map<string, number>();
    for (const message of tools) {
      const name = message.name ?? 'unknown';
      toolCounts.set(name, (toolCounts.get(name) ?? 0) + 1);
    }
    if (toolCounts.size > 0) {
      lines.push('已执行工具（名称 × 次数）：');
      for (const [name, count] of [...toolCounts.entries()].slice(0, 12)) lines.push(`- ${name} × ${count}`);
    }

    lines.push('继续要求：基于以上事实推进；不确定的内容必须用工具重新核实，不要假设。');

    const systemTokens = estimateMessagesTokens([this.systemMessage]);
    // 双重上限：既要塞得进请求预算，也要远低于轮换阈值，避免新会话连续轮换。
    const budgetCap = this.budgetTokens() - systemTokens - 64;
    const rotationCap = Math.floor(this.contextWindow * CONTEXT_ROTATION_THRESHOLD * 0.5);
    const cap = Math.max(
      128,
      Math.min(options.maxTokens ?? DEFAULT_HANDOFF_MAX_TOKENS, budgetCap, rotationCap),
    );
    const limited = truncateToTokens(lines.join('\n'), cap);
    return {
      text: limited.text,
      messageCount: this.history.length,
      estimatedTokens: estimateMessagesTokens([{ role: 'user', content: limited.text }]),
      truncated: limited.truncated,
    };
  }

  /** 用交接材料重置上下文：旧历史已完整持久化在父会话，这里不再保留。 */
  resetForHandoff(handoff: string): void {
    if (!handoff.trim()) throw new Error('交接材料不能为空');
    this.history = [{ role: 'user', content: handoff }];
    // 新会话从交接材料重新起算峰值，避免沿用旧会话的占用导致连续轮换。
    this.peakTokens = 0;
  }

  /** 轮换后同步证据归属会话（新会话写入的证据可被新会话读取） */
  setEvidenceSessionId(sessionId: string): void {
    this.evidenceSessionId = sessionId;
  }

  needsCompaction(request: RequestContext = {}): boolean {
    return this.estimatedTokens(request) > this.requestBudget(request);
  }

  /**
   * 旧的"模型摘要式压缩"入口已移除：摘要会额外调用一次模型，
   * 与本方案（确定性压缩 + 90% 阈值交接）冲突。历史裁剪统一走 build()。
   */

  /** 可用输入预算（token） */
  budgetTokens(): number {
    return Math.max(512, this.contextWindow - this.maxOutputTokens - this.safetyMargin);
  }

  private requestBudget(request: RequestContext): number {
    const factor = request.estimateFactor;
    return factor !== undefined && Number.isFinite(factor) && factor >= 1 ? Math.floor(this.budgetTokens() / factor) : this.budgetTokens();
  }

  estimatedTokens(request: RequestContext = {}): number {
    const messages = [this.systemMessage, ...this.history, ...(request.additionalMessages ?? [])];
    const messageTokens = estimateMessagesTokens(request.projectMessages?.(messages) ?? messages);
    const toolTokens = request.tools && request.tools.length > 0 ? estimateTokens(JSON.stringify(request.tools)) : 0;
    return messageTokens + toolTokens;
  }

  /**
   * 构建一次请求的 messages。
   * 注意：本方法会就地压缩内部历史，避免上下文无限增长。
   */
  build(request: RequestContext = {}): BuildResult {
    const budget = this.requestBudget(request);
    let working = this.history.map((message) => ({ ...message }));
    let compressed = false;
    let dropped = 0;
    let externalized = 0;

    // 历史必须以 user 开头（会话恢复或异常中断时可能出现 assistant/tool 开头）
    while (working.length > 0 && working[0]!.role !== 'user') {
      working.shift();
      dropped += 1;
      compressed = true;
    }

    const toolTokens = request.tools && request.tools.length > 0 ? estimateTokens(JSON.stringify(request.tools)) : 0;
    const total = (): number => {
      const messages = [this.systemMessage, ...working, ...(request.additionalMessages ?? [])];
      return estimateMessagesTokens(request.projectMessages?.(messages) ?? messages) + toolTokens;
    };

    // 记录压缩前的峰值占用：会话轮换用它判断是否达到 90% 阈值。
    this.peakTokens = Math.max(this.peakTokens, total());

    if (total() > budget && this.evidenceStore !== undefined) {
      // 第 0 步：证据外置——把超长工具输出整体搬进证据库，消息里留引用。
      // 与截断的区别：原文可凭 evidence_id 取回，信息不永久丢失。
      // 注意：最近一条工具输出不外置，保证当前轮模型能看到完整新结果。
      const lastToolIndex = findLastIndex(working, (m) => m.role === 'tool');
      for (let i = 0; i < working.length; i++) {
        if (total() <= budget) break;
        const message = working[i]!;
        if (message.role !== 'tool' || !message.content) continue;
        if (i === lastToolIndex) continue;
        // 已是占位符的不重复外置（压缩是就地更新历史，build 会多次触发）
        if (message.content.startsWith('[内容已外置为证据')) continue;
        if (estimateTokens(message.content) < this.evidenceMinTokens) continue;
        const ref = this.evidenceStore.put({
          kind: 'tool_output',
          content: message.content,
          ...(this.evidenceSessionId !== undefined ? { sessionId: this.evidenceSessionId } : {}),
          metadata: { toolName: message.name, toolCallId: message.tool_call_id },
        });
        message.content = renderEvidencePlaceholder(ref);
        externalized += 1;
        compressed = true;
      }
    }

    if (total() > budget) {
      // 第一步：截断历史工具输出
      for (const message of working) {
        if (message.role !== 'tool' || !message.content) continue;
        const truncated = truncateToolOutputToTokens(message.content, this.toolResultMaxTokens);
        if (truncated.truncated) {
          message.content = truncated.text;
          compressed = true;
        }
      }
    }

    if (total() > budget) {
      // 第二步：按 user 边界删除最旧完整轮次（约束类消息不参与删除）
      for (;;) {
        if (total() <= budget) break;
        const nextUser = working.findIndex(
          (message, index) => index > 0 && message.role === 'user' && !this.isPinned(message),
        );
        if (nextUser <= 0) break;
        const removed = working.slice(0, nextUser);
        const pinnedKept = removed.filter((message) => this.isPinned(message));
        const kept = working.slice(nextUser);
        const next = [...pinnedKept, ...kept];
        // 只留下 pinned 时长度不变，必须跳出，否则死循环
        if (next.length === working.length) break;
        dropped += removed.length - pinnedKept.length;
        working = next;
        compressed = true;
      }
    }

    if (total() > budget) {
      // 第三步：强截断（工具 400 token，助手 1200 token）；约束类消息先豁免
      if (this.truncateAll(working, false)) compressed = true;
    }

    if (total() > budget) {
      // 第四步：逐步把最旧消息内容减半，直到落入预算；约束类消息最后才动
      if (this.halveAll(working, budget, total, false)) compressed = true;
    }

    if (total() > budget) {
      // 最后一档：只剩约束类消息时也必须收敛，否则请求会直接 CONTEXT_OVERFLOW
      if (this.truncateAll(working, true)) compressed = true;
      if (this.halveAll(working, budget, total, true)) compressed = true;
    }

    if (compressed) {
      this.compressionCount += 1;
      this.history = working;
    }
    // 引用计数对账：上下文里还在的占位符 retain，已经消失的 release（14·X4）
    this.syncEvidenceReferences(working);

    const pinnedCount = working.filter((message) => this.isPinned(message)).length;
    const estimatedTokens = total();
    return {
      messages: [this.systemMessage, ...working],
      compressed,
      dropped,
      externalized,
      estimatedTokens,
      withinBudget: estimatedTokens <= budget,
      pinned: pinnedCount,
    };
  }

  /**
   * 引用计数对账（14·X4）：证据被外置时 retain，占位符从上下文消失后 release。
   * 用"每次 build 后对账"代替散落在各压缩分支里的 retain/release，避免漏放导致永久钉住。
   */
  private syncEvidenceReferences(messages: ChatMessage[]): void {
    const store = this.evidenceStore;
    if (!store) return;
    const live = new Set<string>();
    for (const message of messages) {
      const id = evidenceIdFromPlaceholder(message.content);
      if (id !== null) live.add(id);
    }
    for (const id of this.retainedEvidence) {
      if (live.has(id)) continue;
      store.release(id, 1);
      this.retainedEvidence.delete(id);
    }
    for (const id of live) {
      if (this.retainedEvidence.has(id)) continue;
      // retain 返回 false 说明证据已不存在（被策略淘汰或会话清理），无需记账
      if (store.retain(id, 1)) this.retainedEvidence.add(id);
    }
  }

  /** 强截断一批消息；includePinned=false 时跳过"必须保留"的消息。 */
  private truncateAll(messages: ChatMessage[], includePinned: boolean): boolean {
    let changed = false;
    for (const message of messages) {
      if (!message.content) continue;
      if (!includePinned && this.isPinned(message)) continue;
      const limit = message.role === 'tool' ? 400 : 1200;
      const truncated = truncateToTokens(message.content, limit);
      if (truncated.truncated) {
        message.content = truncated.text;
        changed = true;
      }
    }
    return changed;
  }

  /** 逐步减半到预算内；includePinned=false 时跳过"必须保留"的消息。 */
  private halveAll(
    messages: ChatMessage[],
    budget: number,
    total: () => number,
    includePinned: boolean,
  ): boolean {
    let changed = false;
    for (const message of messages) {
      if (total() <= budget) break;
      if (!message.content) continue;
      if (!includePinned && this.isPinned(message)) continue;
      let content: string = message.content;
      while (content.length > 16) {
        // The marker itself is 12 chars. For short strings, halving plus the
        // marker can grow the message and trap this loop above the 16-char guard.
        const keep = Math.floor(content.length / 2);
        const next: string = keep <= 4 ? '…[truncated]' : `${content.slice(0, keep)}\n…[truncated]`;
        content = next.length < content.length ? next : '…[truncated]';
        message.content = content;
        changed = true;
        if (total() <= budget) return true;
      }
    }
    return changed;
  }
}

/**
 * 从占位符文本里取回 evidence id（14·X4）。
 * 占位符格式由 `renderEvidencePlaceholder` 定义：`[内容已外置为证据 evidence_id=ev_xxx …`。
 */
const EVIDENCE_PLACEHOLDER_ID = /^\[内容已外置为证据 evidence_id=(ev_[0-9a-z-]+)/i;

function evidenceIdFromPlaceholder(content: string | null | undefined): string | null {
  if (!content) return null;
  const match = EVIDENCE_PLACEHOLDER_ID.exec(content);
  return match ? match[1]! : null;
}

/**
 * 默认的"必须保留"判定：只看用户消息，且必须命中显式约束关键词。
 * 宁窄勿宽——把普通闲聊也 pin 住会让压缩失去作用。
 */
function defaultIsPinned(message: ChatMessage): boolean {
  if (message.role !== 'user' || !message.content) return false;
  const text = message.content.toLowerCase();
  return CONSTRAINT_MARKERS.some((marker) => text.includes(marker.toLowerCase()));
}

/** 从后往前找第一个满足条件的下标（Node 18 无 Array.findLastIndex 时兜底） */
function findLastIndex<T>(arr: readonly T[], pred: (item: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (pred(arr[i]!)) return i;
  }
  return -1;
}

/** 按 token 估算截断文本（内部换算为 UTF-8 字节后用安全截断） */
function truncateToTokens(text: string, maxTokens: number): { text: string; truncated: boolean } {
  const tokens = estimateTokens(text);
  if (tokens <= maxTokens) return { text, truncated: false };
  const bytes = Buffer.byteLength(text, 'utf8');
  const ratio = maxTokens / tokens;
  // 0.9 系数用于抵消估算误差，宁短勿超
  return truncateUtf8(text, Math.max(64, Math.floor(bytes * ratio * 0.9)));
}

/** Keeps the beginning and end of oversized tool output during budget compression. */
function truncateToolOutputToTokens(text: string, maxTokens: number): { text: string; truncated: boolean } {
  const tokens = estimateTokens(text);
  if (tokens <= maxTokens) return { text, truncated: false };

  const maxBytes = Math.max(128, Math.floor(Buffer.byteLength(text, 'utf8') * maxTokens / tokens * 0.85));
  const marker = '\n…[tool output middle omitted]…\n';
  const contentBudget = Math.max(64, maxBytes - Buffer.byteLength(marker, 'utf8'));
  const head = truncateUtf8(text, Math.ceil(contentBudget / 2)).text;
  const reversed = [...text].reverse().join('');
  const tail = [...truncateUtf8(reversed, Math.floor(contentBudget / 2)).text].reverse().join('');
  return { text: `${head}${marker}${tail}`, truncated: true };
}
