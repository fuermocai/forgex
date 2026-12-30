/**
 * AgentLoop：单 Agent 的推理循环。
 *
 * 一轮 turn 的固定流程：
 *   用户消息 -> 构建上下文 -> 模型请求（流式） -> 若含 tool_calls 则统一调度执行
 *   -> 回填 tool 消息 -> 再次请求 -> ... -> 无 tool_calls 时结束。
 *
 * 关键保证：
 *  - 每个 assistant.tool_calls[].id 都会得到一条 tool 消息（成功/失败/取消/超时/循环中止）；
 *  - 请求前做一次协议自检与本地修复，避免把非法序列发给服务端；
 *  - 重复调用检测用于阻止模型陷入"相同工具相同参数"的死循环；
 *  - 取消与模型异常都通过"return 结果"表达，不抛异常给上层。
 */
import {
  describeError,
  estimateMessagesTokens,
  type RequestTokenBreakdown,
  type CodingVerificationCommand,
  isAbortError,
  ForgeError,
  type BackgroundNotification,
  type ChatImageAttachment,
  type ChatMessage,
  type JsonValue,
  type Logger,
  type ToolCall,
  type ToolErrorInfo,
  type ToolResult,
  type TurnEndReason,
} from '@forgex/shared';
import type { ChatResponse, ModelProvider, ModelToolSpec } from '@forgex/models';
import type { ToolRegistry } from '@forgex/tools';
import type { ContextManager } from '../context/context-manager.js';
import type { EventBus } from '../events/event-bus.js';
import type { RunMetricsCollector } from '../runtime/metrics.js';
import type { ToolDispatcher } from '../runtime/tool-dispatcher.js';
import type { TaskBudgetController } from '@forgex/shared';
import type { Advisor } from './advisor.js';
import { measureRequest } from '../context/request-projection.js';

import { insertContextMessages, repairProtocol } from './loop/message-protocol.js';
import { backgroundNotificationMessage, synthesizeResults, toolResultContent, toToolErrorInfo } from './loop/tool-messages.js';
import { acquireModelRequestAdmission, composeRequestPreparation } from './policies/compose-policies.js';
import { resolveLoopPolicies } from './policies/resolve-policies.js';
import type { LoopPolicy, LoopPolicyContext, LoopPolicyDirective, LoopToolResultEntry } from './policies/types.js';

// Preserve the existing public API for session restoration and callers.
export { repairProtocol } from './loop/message-protocol.js';
export type { RepairResult } from './loop/message-protocol.js';

export interface AgentLoopOptions {
  provider: ModelProvider;
  registry: ToolRegistry;
  dispatcher: ToolDispatcher;
  context: ContextManager;
  events: EventBus;
  sessionId: string;
  /** 单轮最大迭代次数（模型请求次数）；未设置时持续运行，直到模型结束或用户取消 */
  maxIterations?: number;
  /** 连续相同工具调用的次数阈值，达到即判定循环，默认 3 */
  repeatThreshold?: number;
  /** 单轮 Token 总预算（模型实际用量累计），<=0 表示不限制 */
  maxTokens?: number;
  /** 单轮运行时长预算（毫秒），<=0 表示不限制 */
  maxDurationMs?: number;
  /** Advisor 结构化反馈最多回灌次数，默认 2；0 表示只发审计事件、不回灌 */
  maxAdvisorFeedback?: number;
  logger?: Logger;
  /** 每条新消息的持久化回调（Agent 注入 SessionStore） */
  persistMessage?: (message: ChatMessage) => void;
  /** Ephemeral per-request context that is never appended to or persisted in session history. */
  getContextMessages?: (userText: string) => ReadonlyArray<ChatMessage>;
  /** 子代理预算钩子：每次模型请求前调用 */
  onModelRequest?: (iteration: number) => void;
  /** 子代理预算钩子：模型用量返回后调用 */
  onModelUsage?: (totalTokens: number) => void;
  /** Persist and expose the model that actually answered each request. */
  onModelResponse?: (response: ChatResponse) => void;
  /** 可在工具执行前拒绝整批调用，避免越过子代理工具预算 */
  beforeToolCalls?: (count: number) => boolean;
  /** 取出已排队的 steering 指令；只在一批工具执行完成后消费 */
  takeSteering?: () => Array<{ id: string; text: string }>;
  /** 确定性压缩触发时的回调（摘要不再额外调用模型） */
  onDeterministicCompaction?: (info: { usageRatio: number; sourceMessages: number }) => void;
  advisor?: Advisor;
  /**
   * 后台任务桥：把后台完成通知作为"运行时事件"注入上下文，并在没有工具调用
   * 但仍有必须等待的后台任务时暂停模型调用，等待事件而不是轮询模型。
   */
  background?: BackgroundLoopBridge;
  /** 单次等待后台任务通知的上限（毫秒），默认 5 分钟 */
  backgroundWaitMs?: number;
  /** 常驻挂载在 AgentLoop 实例上的可插拔执行策略 */
  policies?: ReadonlyArray<LoopPolicy>;
}

/** AgentLoop 所需的后台任务视图（结构化接口，便于测试替换） */
export interface BackgroundLoopBridge {
  drainNotifications(sessionId: string): BackgroundNotification[];
  hasPendingBlockingTasks(sessionId: string): boolean;
  waitForNotification(
    sessionId: string,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<'notified' | 'timeout' | 'aborted'>;
}

export interface LoopRunOptions {
  signal: AbortSignal;
  metrics: RunMetricsCollector;
  budgetLedger?: TaskBudgetController;
  contextProfile?: 'standard' | 'compact';
  verificationCommands?: readonly CodingVerificationCommand[];
  runtimeOwnsVerification?: boolean | 'plan';
  stepReviewTarget?: string;
  projectSourceHistory?: boolean;
  initialSource?: {path:string;expectedHash:string};
  runtimeCheckpoint?: CodingVerificationCommand & {target:string};
  /**
   * 本轮运行的严格工具白名单（v0.5.0 P3 加固）。
   * ToolDispatcher.execute 收到不在白名单里的工具名会事前拒绝。
   * 不传 = 不做过滤（默认行为）；空集合 = 禁用所有工具。
   */
  allowedTools?: ReadonlySet<string>;
  allowedWritePaths?: ReadonlySet<string>;
  /** 本轮用户消息附带的图片（只随首条 user 消息进入上下文） */
  images?: ReadonlyArray<ChatImageAttachment>;
  /** 仅对本轮 run 生效的可插拔执行策略（排在实例级 policies 之后） */
  policies?: ReadonlyArray<LoopPolicy>;
}

export interface LoopResult {
  /** 本轮最终可展示给用户的文本 */
  text: string;
  reason: TurnEndReason;
  /** Request was never sent because estimated input + minimum output did not fit. */
  stopCause?: 'token_admission';
  /** 实际模型请求次数 */
  iterations: number;
  /** 本轮执行的工具调用总数 */
  toolCalls: number;
  /** 已执行工具的结构化结果，供计划验证和子代理汇总使用 */
  toolResults?: Array<{ toolName: string; result: ToolResult; sourceHandoffUsed?:boolean }>;
  error?: ToolErrorInfo;
}

const DEFAULT_REPEAT_THRESHOLD = 3;

export class AgentLoop {
  private provider: ModelProvider;
  private readonly registry: ToolRegistry;
  private readonly dispatcher: ToolDispatcher;
  private readonly context: ContextManager;
  private readonly events: EventBus;
  private sessionId: string;
  private readonly maxIterations: number | undefined;
  private readonly repeatThreshold: number;
  private readonly maxTokens: number;
  private readonly maxDurationMs: number;
  private readonly maxAdvisorFeedback: number;
  private readonly logger: Logger | undefined;
  private readonly persistMessage: ((message: ChatMessage) => void) | undefined;
  private readonly getContextMessages: ((userText: string) => ReadonlyArray<ChatMessage>) | undefined;
  private readonly onModelRequest: ((iteration: number) => void) | undefined;
  private readonly onModelUsage: ((totalTokens: number) => void) | undefined;
  private readonly onModelResponse: ((response: ChatResponse) => void) | undefined;
  private readonly beforeToolCalls: ((count: number) => boolean) | undefined;
  private readonly takeSteering: (() => Array<{ id: string; text: string }>) | undefined;
  private readonly onDeterministicCompaction: ((info: { usageRatio: number; sourceMessages: number }) => void) | undefined;
  private readonly advisor: Advisor | undefined;
  private readonly background: BackgroundLoopBridge | undefined;
  private readonly backgroundWaitMs: number;
  private readonly policies: ReadonlyArray<LoopPolicy>;

  constructor(options: AgentLoopOptions) {
    this.provider = options.provider;
    this.registry = options.registry;
    this.dispatcher = options.dispatcher;
    this.context = options.context;
    this.events = options.events;
    this.sessionId = options.sessionId;
    this.maxIterations = options.maxIterations === undefined
      ? undefined
      : Math.max(1, Math.floor(options.maxIterations));
    this.repeatThreshold = Math.max(2, options.repeatThreshold ?? DEFAULT_REPEAT_THRESHOLD);
    this.maxTokens = Math.max(0, Math.floor(options.maxTokens ?? 0));
    this.maxDurationMs = Math.max(0, Math.floor(options.maxDurationMs ?? 0));
    this.maxAdvisorFeedback = Math.max(0, Math.floor(options.maxAdvisorFeedback ?? 2));
    this.logger = options.logger;
    this.persistMessage = options.persistMessage;
    this.getContextMessages = options.getContextMessages;
    this.onModelRequest = options.onModelRequest;
    this.onModelUsage = options.onModelUsage;
    this.onModelResponse = options.onModelResponse;
    this.beforeToolCalls = options.beforeToolCalls;
    this.takeSteering = options.takeSteering;
    this.onDeterministicCompaction = options.onDeterministicCompaction;
    this.advisor = options.advisor;
    this.background = options.background;
    this.backgroundWaitMs = Math.max(1_000, Math.floor(options.backgroundWaitMs ?? 300_000));
    this.policies = options.policies ? [...options.policies] : [];
  }

  /** 运行时切换模型（Provider 实例整体替换，下一轮请求生效） */
  setProvider(provider: ModelProvider): void {
    this.provider = provider;
  }

  /**
   * 会话轮换后同步会话 id。
   * 只影响后续工具调用/审计事件的归属，不重建循环、不中断正在执行的工具。
   */
  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }

  async run(userText: string, options: LoopRunOptions): Promise<LoopResult> {
    const { signal, metrics } = options;

    // 注册表的 parameters 是 Record<string, unknown>（由 zodToJsonSchema 生成），
    // 运行时就是合法 JSON，这里收敛为 JsonValue 供模型层使用。
    const allowedTools = options.allowedTools ? new Set(options.allowedTools) : undefined;
    const availableTools: ModelToolSpec[] = this.registry.specs().filter((spec) => !allowedTools || allowedTools.has(spec.function.name)).map((spec) => ({
      type: 'function' as const,
      function: {
        name: spec.function.name,
        description: spec.function.description,
        parameters: spec.function.parameters as unknown as JsonValue,
      },
    }));
    const activePolicies = resolveLoopPolicies({
      instancePolicies: this.policies,
      ...(options.policies ? { runPolicies: options.policies } : {}),
      repeatThreshold: this.repeatThreshold,
      maxTokens: this.maxTokens,
      maxDurationMs: this.maxDurationMs,
      ...(this.maxIterations !== undefined ? { maxIterations: this.maxIterations } : {}),
      ...(options.budgetLedger ? { budgetLedger: options.budgetLedger } : {}),
      ...(this.onModelRequest ? { onModelRequest: this.onModelRequest } : {}),
      ...(this.onModelUsage ? { onModelUsage: this.onModelUsage } : {}),
      ...(this.beforeToolCalls ? { beforeToolCalls: this.beforeToolCalls } : {}),
      ...(this.advisor ? { advisor: this.advisor } : {}),
      maxAdvisorFeedback: this.maxAdvisorFeedback,
      ...(options.contextProfile ? { contextProfile: options.contextProfile } : {}),
      ...(options.verificationCommands ? { verificationCommands: options.verificationCommands } : {}),
      ...(options.runtimeOwnsVerification !== undefined ? { runtimeOwnsVerification: options.runtimeOwnsVerification } : {}),
      ...(options.stepReviewTarget ? { stepReviewTarget: options.stepReviewTarget } : {}),
      ...(options.projectSourceHistory !== undefined ? { projectSourceHistory: options.projectSourceHistory } : {}),
      ...(options.initialSource ? { initialSource: options.initialSource } : {}),
      ...(options.runtimeCheckpoint ? { runtimeCheckpoint: options.runtimeCheckpoint } : {}),
    });

    let lastText = '';
    let iterations = 0;
    let totalToolCalls = 0;
    const allToolResults: LoopToolResultEntry[] = [];
    let compactionAttempted = false;

    const appendSyntheticErrors = (
      calls: ReadonlyArray<ToolCall>,
      code: string,
      message: string,
      countAsToolCalls: boolean,
    ): void => {
      if (calls.length === 0) return;
      const synthesized = synthesizeResults(calls, code, message);
      this.appendToolMessages(calls, synthesized);
      allToolResults.push(...calls.map((call, index) => ({ toolName: call.function.name, result: synthesized[index]! })));
      if (countAsToolCalls) totalToolCalls += calls.length;
    };

    const makePolicyContext = (iteration: number): LoopPolicyContext => ({
      sessionId: this.sessionId,
      signal,
      iteration,
      userText,
      availableTools,
      ...(allowedTools ? { allowedTools } : {}),
      allToolResults,
      ...(options.budgetLedger ? { budgetLedger: options.budgetLedger } : {}),
      maxOutputTokens: this.provider.config.maxOutputTokens,
      events: this.events,
      ...(this.logger ? { logger: this.logger } : {}),
      dispatchInternalTool: async (call, dispatchOpts) => {
        const result = await this.dispatcher.execute(call, {
          sessionId: this.sessionId,
          signal,
          allowedTools: dispatchOpts?.allowedTools ?? allowedTools,
          ...(options.budgetLedger ? { taskBudget: options.budgetLedger } : {}),
        });
        metrics.recordTool(result);
        totalToolCalls += 1;
        const entry: LoopToolResultEntry = { toolName: call.function.name, result };
        allToolResults.push(entry);
        return { result, entry };
      },
    });

    const handlePolicyDirective = (
      directive: LoopPolicyDirective | void,
      params: { toolCalls: ReadonlyArray<ToolCall>; fallbackText: string },
    ): { stopResult?: LoopResult; nextIteration: boolean } => {
      if (!directive || directive.action === 'continue') return { nextIteration: false };
      if (directive.syntheticToolError) {
        appendSyntheticErrors(
          params.toolCalls,
          directive.syntheticToolError.code,
          directive.syntheticToolError.message,
          Boolean(directive.syntheticToolError.countAsToolCalls),
        );
      }
      if (directive.action === 'inject_and_continue') {
        if (directive.messages.length > 0) this.append([...directive.messages]);
        return { nextIteration: Boolean(directive.nextIteration) };
      }
      return {
        nextIteration: false,
        stopResult: {
          text: directive.textOverride ?? params.fallbackText,
          reason: directive.reason,
          ...(directive.stopCause ? { stopCause: directive.stopCause } : {}),
          iterations,
          toolCalls: totalToolCalls,
          toolResults: allToolResults,
          ...(directive.error ? { error: directive.error } : {}),
        },
      };
    };

    const runPolicies = async (
      invoke: (policy: LoopPolicy) => Promise<LoopPolicyDirective | void> | LoopPolicyDirective | void,
      params: { toolCalls: ReadonlyArray<ToolCall>; fallbackText: string },
    ): Promise<{ stopResult?: LoopResult; nextIteration: boolean }> => {
      for (const policy of activePolicies) {
        const directive = await invoke(policy);
        const handled = handlePolicyDirective(directive, params);
        if (handled.stopResult || handled.nextIteration) return handled;
      }
      return { nextIteration: false };
    };
    const contextMessages = this.getContextMessages?.(userText) ?? [];
    for (const policy of activePolicies) {
      if (!policy.beforeRun) continue;
      const before = await policy.beforeRun(makePolicyContext(0));
      if (before?.userText !== undefined) {
        userText = before.userText;
      }
      if (before?.stop) {
        const handled = handlePolicyDirective(before.stop, { toolCalls: [], fallbackText: lastText });
        if (handled.stopResult) return handled.stopResult;
      }
    }
    const initialImages = options.images && options.images.length > 0 ? [...options.images] : undefined;
    this.append([{ role: 'user', content: userText, ...(initialImages ? { images: initialImages } : {}) }]);
    this.events.emit({type:'user:message',text:userText,ts:Date.now(), ...(initialImages ? { imageCount: initialImages.length } : {})});

    for (let iteration = 1; ; iteration += 1) {
      // 1. 迭代前策略（预算、迭代上限、停滞预算检查）
      const iterOutcome = await runPolicies(
        (policy) => policy.beforeIteration?.(makePolicyContext(iteration)),
        { toolCalls: [], fallbackText: lastText },
      );
      if (iterOutcome.stopResult) return iterOutcome.stopResult;

      // 1.5 注入后台任务通知：它们与工具结果解耦，只在这里作为"运行时事件"追加，
      //     保证不会插进 assistant.tool_calls / tool 消息之间破坏协议配对。
      const notifications = this.background?.drainNotifications(this.sessionId) ?? [];
      if (notifications.length > 0) {
        this.append(notifications.map((notification) => backgroundNotificationMessage(notification)));
        this.events.emit({
          type: 'notice',
          level: 'info',
          message: `已注入 ${notifications.length} 条后台任务事件（非用户输入）`,
          ts: Date.now(),
        });
      }

      if (signal.aborted) {
        return { text: lastText, reason: 'aborted', iterations: iteration - 1, toolCalls: totalToolCalls, toolResults: allToolResults };
      }
      iterations = iteration;

      // 2. 上下文接近预算：只走确定性压缩，不再为摘要额外调用模型。
      //    会话轮换由 Agent 在本轮正常结束后按 90% 阈值执行，不打断这里的工具调用。
      const policyPrep = activePolicies.length > 0
        ? composeRequestPreparation(activePolicies, makePolicyContext(iteration))
        : { toolSpecs: availableTools, bufferDeltas: false };
      const toolSpecs = policyPrep.toolSpecs;
      const effectiveEstimateFactor = policyPrep.estimateFactor ?? 1.15;
      const contextRequest = {
        additionalMessages: contextMessages,
        tools: toolSpecs,
        ...(policyPrep.projectMessages ? { projectMessages: policyPrep.projectMessages, estimateFactor: effectiveEstimateFactor } : {}),
      };
      if (!compactionAttempted && this.context.needsCompaction(contextRequest)) {
        compactionAttempted = true;
        const sourceMessages = this.context.raw.length;
        this.onDeterministicCompaction?.({
          usageRatio: this.context.usageRatio(contextRequest),
          sourceMessages,
        });
        this.events.emit({
          type: 'notice',
          level: 'info',
          message: `上下文接近预算，本轮使用确定性压缩（不额外调用模型），历史 ${sourceMessages} 条`,
          ts: Date.now(),
        });
      }

      // 3. 构建上下文（必要时确定性兜底压缩）并做协议修复
      const built = this.context.build(contextRequest);
      if (built.compressed) {
        this.events.emit({
          type: 'notice',
          level: 'info',
          message: `上下文已压缩：移除 ${built.dropped} 条旧消息，估算 ${built.estimatedTokens} tokens`,
          ts: Date.now(),
        });
      }
      const repaired = repairProtocol(built.messages);
      if (repaired.changed) {
        this.logger?.warn('上下文协议不合法，已本地修复', { repaired: repaired.repaired, dropped: repaired.dropped });
        this.events.emit({
          type: 'notice',
          level: 'warn',
          message: '检测到历史消息协议不完整，已自动补齐/清理',
          ts: Date.now(),
        });
        this.context.replace(repaired.messages.filter((message) => message.role !== 'system'));
      }
      const originalMessages = insertContextMessages(repaired.messages, contextMessages);
      const requestMessages = policyPrep.projectMessages ? policyPrep.projectMessages(originalMessages) : originalMessages;
      const requestContext = measureRequest(requestMessages, toolSpecs, originalMessages);

      if (!built.withinBudget) {
        const error = new ForgeError('CONTEXT_OVERFLOW', `请求仍超出模型上下文预算（约 ${built.estimatedTokens} tokens）`);
        return { text: lastText, reason: 'error', iterations, toolCalls: totalToolCalls, toolResults: allToolResults, error: toToolErrorInfo(error) };
      }

      // Approximate admission estimate including tool schemas and safety margin.
      const estimatedPrompt = Math.ceil(requestContext.estimatedInput * effectiveEstimateFactor);
      requestContext.admissionEstimate = estimatedPrompt;
      const policyAdmission = activePolicies.length > 0
        ? await acquireModelRequestAdmission(activePolicies, {
            ...makePolicyContext(iteration),
            requestMessages,
            toolSpecs,
            requestContext,
            estimateFactor: effectiveEstimateFactor,
          })
        : { ok: true as const, handle: undefined };
      if (!policyAdmission.ok) {
        const handled = handlePolicyDirective(policyAdmission.stop, { toolCalls: [], fallbackText: lastText });
        if (handled.stopResult) return handled.stopResult;
      }
      const policyAdmissionHandle = policyAdmission.ok ? policyAdmission.handle : undefined;
      const effectiveMaxOutputTokens = policyAdmissionHandle?.maxOutputTokens !== undefined
        && policyAdmissionHandle.maxOutputTokens < this.provider.config.maxOutputTokens
        ? policyAdmissionHandle.maxOutputTokens
        : undefined;
      this.events.emit({
        type: 'model:request',
        attempt: 1,
        messageCount: requestMessages.length,
        estimatedTokens: estimateMessagesTokens(requestMessages),
        ts: Date.now(),
      });

      // 3. 请求模型
      const requestStarted = Date.now();
      let firstTokenAt: number | null = null;
      let response;
      const streamedDeltas: string[] = [];
      const bufferDeltas = policyPrep.bufferDeltas;
      try {
        response = await this.provider.chat(
          { messages: requestMessages, tools: toolSpecs, signal, ...(effectiveMaxOutputTokens !== undefined ? { maxOutputTokens: effectiveMaxOutputTokens } : {}) },
          {
            onDelta: (text) => {
              if (bufferDeltas) streamedDeltas.push(text);
              else this.events.emit({ type: 'assistant:delta', text, ts: Date.now() });
            },
            onFirstToken: () => {
              firstTokenAt ??= Date.now();
            },
          },
        );
      } catch (err) {
        // 请求失败/取消：所有策略的预留额度必须释放，否则会被永久占住
        policyAdmissionHandle?.release();
        const error = toToolErrorInfo(err);
        const aborted = signal.aborted || isAbortError(err);
        this.events.emit({
          type: 'notice',
          level: aborted ? 'info' : 'error',
          message: aborted ? '模型请求已取消' : `模型请求失败: ${describeError(err)}`,
          ts: Date.now(),
        });
        return {
          text: lastText,
          reason: aborted ? 'aborted' : 'error',
          iterations,
          toolCalls: totalToolCalls,
          toolResults: allToolResults,
          error,
        };
      }

      const responseMs = Date.now() - requestStarted;
      metrics.recordModelCall({
        durationMs: responseMs,
        firstTokenMs: firstTokenAt === null ? null : firstTokenAt - requestStarted,
        promptTokens: response.usage.promptTokens,
        completionTokens: response.usage.completionTokens,
        totalTokens: response.usage.totalTokens,
        cachedPromptTokens: response.usage.cachedPromptTokens,
        cacheCreationPromptTokens: response.usage.cacheCreationPromptTokens,
      });
      this.recordModelResponse(response, responseMs, requestContext);
      const settleDirective = policyAdmissionHandle?.settle(response.usage);
      const settledHandled = handlePolicyDirective(settleDirective, { toolCalls: [], fallbackText: lastText });
      if (settledHandled.stopResult) return settledHandled.stopResult;

      const content = response.message.content ?? '';
      if (content.length > 0) lastText = content;
      const toolCalls = response.message.tool_calls ?? [];

      const afterModel = await runPolicies(
        (policy) => policy.afterModelResponse?.({
          ...makePolicyContext(iteration),
          response,
          requestContext,
          toolSpecs,
        }),
        { toolCalls: [], fallbackText: lastText },
      );
      if (afterModel.stopResult) return afterModel.stopResult;
      if (afterModel.nextIteration) continue;

      if (bufferDeltas) this.emitBufferedDeltas(streamedDeltas);

      // 4. 记录 assistant 消息（无论是否含工具调用都要入历史，保证下一轮上下文完整）
      const assistantMessage: ChatMessage = {
        role: 'assistant',
        content: content.length > 0 ? content : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      };
      // Some compatible APIs return an empty assistant turn. Keep it out of
      // persisted history: OpenAI-compatible endpoints reject it on the next request.
      if (content.length > 0 || toolCalls.length > 0) this.append([assistantMessage]);
      this.events.emit({ type: 'assistant:message', text: content, toolCalls, ts: Date.now() });

      const preProtocol = await runPolicies(
        (policy) => policy.afterAssistantMessage?.({
          ...makePolicyContext(iteration),
          response,
          toolSpecs,
          stage: 'pre_protocol',
        }),
        { toolCalls, fallbackText: content || lastText },
      );
      if (preProtocol.stopResult) return preProtocol.stopResult;
      if (preProtocol.nextIteration) continue;

      // 预算或用户取消可能在模型请求期间触发。为模型已发出的调用补齐协议，
      // 但不要在预算超限后继续执行工具。
      if (signal.aborted) {
        // 模型确实发出了这些调用，只是没执行：计入"请求量"但不计入执行量（02·A4）
        appendSyntheticErrors(toolCalls, 'ABORTED', '模型请求期间任务被取消或预算耗尽', true);
        return { text: content || lastText, reason: 'aborted', iterations, toolCalls: totalToolCalls, toolResults: allToolResults };
      }

      if (response.finishReason === 'length') {
        this.events.emit({
          type: 'notice',
          level: 'warn',
          message: '模型输出达到长度上限，内容可能被截断',
          ts: Date.now(),
        });
        if (toolCalls.length > 0) {
          // 被截断的参数可能不是完整 JSON，也不能因为部分调用看起来有效就产生副作用。
          appendSyntheticErrors(toolCalls, 'OUTPUT_TRUNCATED', '模型输出达到长度上限，工具调用未执行', true);
          return { text: content || lastText, reason: 'output_truncated', iterations, toolCalls: totalToolCalls, toolResults: allToolResults };
        }
      }

      if (response.finishReason === 'content_filter') {
        appendSyntheticErrors(toolCalls, 'CONTENT_FILTERED', '模型响应被内容策略拦截，工具调用未执行', true);
        return { text: content || lastText, reason: 'content_filtered', iterations, toolCalls: totalToolCalls, toolResults: allToolResults };
      }

      const postProtocol = await runPolicies(
        (policy) => policy.afterAssistantMessage?.({
          ...makePolicyContext(iteration),
          response,
          toolSpecs,
          stage: 'post_protocol',
        }),
        { toolCalls, fallbackText: content || lastText },
      );
      if (postProtocol.stopResult) return postProtocol.stopResult;
      if (postProtocol.nextIteration) continue;

      // 5. 无工具调用：本轮结束（但如果还有必须等待的后台任务，先等事件再继续）
      if (toolCalls.length === 0) {
        const truncated = response.finishReason === 'length';
        if (!truncated && response.finishReason !== 'stop') {
          const error = toToolErrorInfo(new ForgeError('PROVIDER_ERROR', `模型返回了未知结束原因: ${response.finishReason}`));
          return { text: content || lastText, reason: 'error', iterations, toolCalls: totalToolCalls, toolResults: allToolResults, error };
        }
        if (!truncated && this.background?.hasPendingBlockingTasks(this.sessionId)) {
          const waited = await this.waitForBackgroundTasks(signal);
          if (waited === 'notified') continue;
          if (waited === 'aborted') {
            return { text: content || lastText, reason: 'aborted', iterations, toolCalls: totalToolCalls, toolResults: allToolResults };
          }
        }
        return {
          text: content,
          reason: truncated ? 'output_truncated' : 'completed',
          iterations,
          toolCalls: totalToolCalls,
          toolResults: allToolResults,
        };
      }

      if (response.finishReason !== 'tool_calls' && response.finishReason !== 'stop') {
        appendSyntheticErrors(toolCalls, 'INVALID_FINISH_REASON', `工具调用响应的结束原因无效: ${response.finishReason}`, false);
        const error = toToolErrorInfo(new ForgeError('PROVIDER_ERROR', `工具调用响应的结束原因无效: ${response.finishReason}`));
        return { text: content || lastText, reason: 'error', iterations, toolCalls: totalToolCalls, toolResults: allToolResults, error };
      }

      // 6. 工具执行前策略检查（写前收敛、防停滞、预算）
      const beforeTools = await runPolicies(
        (policy) => policy.beforeToolCalls?.({
          ...makePolicyContext(iteration),
          toolCalls,
          response,
          estimatedPrompt,
        }),
        { toolCalls, fallbackText: lastText },
      );
      if (beforeTools.stopResult) return beforeTools.stopResult;

      // 7. 统一调度执行（并发、语义校验、策略、审批、审计都在 Dispatcher 内）
      const results = await this.dispatcher.executeMany(toolCalls, {
        sessionId: this.sessionId,
        signal,
        allowedTools,
        ...(options.allowedWritePaths?{allowedWritePaths:options.allowedWritePaths}:{}),
        ...(options.budgetLedger ? { taskBudget: options.budgetLedger } : {}),
      });
      compactionAttempted = false;
      for (const result of results) metrics.recordTool(result);
      allToolResults.push(...toolCalls.map((call, index) => ({ toolName: call.function.name, result: results[index]! })));
      this.appendToolMessages(toolCalls, results);
      totalToolCalls += toolCalls.length;

      const afterResults = await runPolicies(
        (policy) => policy.afterToolResults?.({
          ...makePolicyContext(iteration),
          toolCalls,
          results,
        }),
        { toolCalls: [], fallbackText: lastText },
      );
      if (afterResults.stopResult) return afterResults.stopResult;
      if (afterResults.nextIteration) continue;

      for (const queued of this.takeSteering?.() ?? []) {
        this.append([{ role: 'user', content: queued.text }]);
        this.events.emit({ type: 'input:dequeued', id: queued.id, mode: 'steer', ts: Date.now() });
        this.events.emit({ type: 'user:message', text: queued.text, ts: Date.now() });
      }

      const afterSteering = await runPolicies(
        (policy) => policy.afterSteering?.(makePolicyContext(iteration)),
        { toolCalls: [], fallbackText: lastText },
      );
      if (afterSteering.stopResult) return afterSteering.stopResult;
      if (afterSteering.nextIteration) continue;

      if (signal.aborted) {
        return { text: lastText, reason: 'aborted', iterations, toolCalls: totalToolCalls, toolResults: allToolResults };
      }
    }

  }

  /**
   * 暂停模型调用，等待后台任务事件。
   *
   * 这里既不轮询模型、也不反复查询任务状态：只等通知队列里的下一条事件。
   * 超时说明任务仍在跑（例如忘记标记 daemon 的长期进程），本轮先结束，
   * 结果会在后续轮次通过注入通知继续交付。
   */
  private async waitForBackgroundTasks(signal: AbortSignal): Promise<'notified' | 'timeout' | 'aborted'> {
    const bridge = this.background;
    if (!bridge) return 'notified';
    this.events.emit({
      type: 'notice',
      level: 'info',
      message: '仍有必须等待的后台任务，本轮暂停模型调用并等待完成事件',
      ts: Date.now(),
    });
    const result = await bridge.waitForNotification(this.sessionId, signal, this.backgroundWaitMs);
    if (result === 'timeout') {
      this.events.emit({
        type: 'notice',
        level: 'warn',
        message: `等待后台任务超过 ${Math.round(this.backgroundWaitMs / 1000)}s 仍未结束，本轮先结束；结果会在下一轮注入`,
        ts: Date.now(),
      });
    }
    return result;
  }

  private emitBufferedDeltas(deltas: ReadonlyArray<string>): void {
    for (const text of deltas) {
      this.events.emit({ type: 'assistant:delta', text, ts: Date.now() });
    }
  }

  /** 追加消息并持久化 */
  private append(messages: ChatMessage[]): void {
    for (const message of messages) {
      this.context.append(message);
      this.persistMessage?.(message);
    }
  }

  private recordModelResponse(response: ChatResponse, durationMs: number, requestContext: RequestTokenBreakdown): void {
    this.onModelResponse?.(response);
    const event = {
      type: 'model:response' as const,
      modelId: response.modelId ?? this.provider.currentModelId ?? this.provider.config.model,
      modelName: response.modelName ?? this.provider.config.model,
      usage: response.usage,
      durationMs,
      requestContext,
      ...(this.provider.currentModelRole ? { role: this.provider.currentModelRole } : {}),
      ...(response.fallbackReason ? { fallbackReason: response.fallbackReason } : {}),
      ts: Date.now(),
    };
    this.events.emit(event);
  }

  /** 为每个 tool_call 生成严格配对、顺序一致的 tool 消息 */
  private appendToolMessages(calls: ReadonlyArray<ToolCall>, results: ReadonlyArray<ToolResult>): void {
    const messages: ChatMessage[] = calls.map((call, index) => {
      const result = results[index];
      const content = result
        ? toolResultContent(result)
        : toolResultContent({
            ok: false,
            summary: '工具结果缺失，已由本地补全',
            error: { code: 'TOOL_RESULT_MISSING', message: '调度器未返回结果' },
            truncated: false,
            durationMs: 0,
            bytes: 0,
            auditId: '',
          });
      return {
        role: 'tool',
        tool_call_id: call.id,
        name: call.function.name,
        content,
      };
    });
    this.append(messages);
  }
}
