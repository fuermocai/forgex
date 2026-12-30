/**
 * LoopPolicy：AgentLoop 的可插拔执行策略契约。
 *
 * 设计约束：
 *  - AgentLoop 核心只负责协议配对、上下文压缩、模型调用、统一工具分发、取消与后台事件桥；
 *  - 所有工程治理策略（预算、防停滞、Advisor 审查、任务编码收敛）都通过本接口接入；
 *  - 策略不能直接修改历史或扩大工具白名单：只能返回声明式指令，由 AgentLoop 保证
 *    tool_calls/tool 严格配对和权限上界不变量。
 */
import type { ChatResponse, ModelToolSpec } from '@forgex/models';
import type {
  ChatMessage,
  Logger,
  RequestTokenBreakdown,
  TaskBudgetController,
  ToolCall,
  ToolErrorInfo,
  ToolResult,
  TurnEndReason,
} from '@forgex/shared';
import type { EventBus } from '../../events/event-bus.js';

/** LoopResult.toolResults 中的单条记录。 */
export interface LoopToolResultEntry {
  toolName: string;
  result: ToolResult;
  sourceHandoffUsed?: boolean;
}

/** 未执行工具调用的配对错误合成描述。 */
export interface SyntheticToolError {
  code: string;
  message: string;
  /** 是否把本次被拦截的调用计入 LoopResult.toolCalls（默认 false）。 */
  countAsToolCalls?: boolean;
}

/** 策略返回的声明式控制指令。 */
export type LoopPolicyDirective =
  | { action: 'continue' }
  | {
      /** 追加运行时/审查消息并继续循环。 */
      action: 'inject_and_continue';
      messages: ReadonlyArray<ChatMessage>;
      /** 若为 true，跳过本轮剩余阶段直接进入下一迭代。 */
      nextIteration?: boolean;
      /** 当存在未执行 tool_calls 且需要跳过执行直接进入下一迭代时，补齐配对 tool 错误。 */
      syntheticToolError?: SyntheticToolError;
    }
  | {
      /** 立即结束本轮循环并返回 LoopResult。 */
      action: 'stop';
      reason: TurnEndReason;
      stopCause?: 'token_admission';
      error?: ToolErrorInfo;
      /** 当存在未执行 tool_calls 时，由 AgentLoop 统一合成配对 tool 消息。 */
      syntheticToolError?: SyntheticToolError;
      /** 可选覆盖返回文本（例如 Advisor 拦截最终回答时置空）。 */
      textOverride?: string;
    };

/** 单次模型请求前的准备选项（工具收窄、消息投影、估算因子、delta 缓冲）。 */
export interface RequestPreparation {
  /** 在当前 availableTools 范围内收窄本轮工具集；AgentLoop 强制校验必须是其子集。 */
  narrowTools?: (tools: ReadonlyArray<ModelToolSpec>) => ReadonlyArray<ModelToolSpec>;
  /** 仅作用于模型请求副本的投影函数，不修改持久化历史。 */
  projectMessages?: (messages: readonly ChatMessage[]) => ChatMessage[];
  /** 上下文与准入估算校准因子（需为正有限数）。 */
  estimateFactor?: number;
  /** 是否在本次模型请求期间缓冲 assistant:delta，待 afterModelResponse 通过后再释放。 */
  bufferDeltas?: boolean;
}

/** 模型请求准入与两阶段预留句柄。 */
export interface ModelRequestAdmission {
  /** 若剩余预算小于模型默认上限，收紧本次请求的 maxOutputTokens。 */
  maxOutputTokens?: number;
  /** 模型正常返回后结算真实用量；返回 stop 指令可立即终止本轮。 */
  settle?: (usage: ChatResponse['usage']) => LoopPolicyDirective | void;
  /** 模型请求失败、异常或取消时在 catch/finally 中必定调用，释放预留额度。 */
  release?: () => void;
}

/** AgentLoop 暴露给策略的受控运行上下文。 */
export interface LoopPolicyContext {
  readonly sessionId: string;
  readonly signal: AbortSignal;
  readonly iteration: number;
  readonly userText: string;
  readonly availableTools: ReadonlyArray<ModelToolSpec>;
  readonly allowedTools?: ReadonlySet<string>;
  readonly allToolResults: ReadonlyArray<LoopToolResultEntry>;
  readonly budgetLedger?: TaskBudgetController;
  readonly maxOutputTokens: number;
  readonly events: EventBus;
  readonly logger?: Logger;

  /**
   * 通过既有 ToolDispatcher 执行受控内部工具（例如预读交接或运行时自检）。
   * 完整走策略、工作区、审批、审计、指标统计与证据记录。
   */
  dispatchInternalTool(
    call: ToolCall,
    options?: { allowedTools?: ReadonlySet<string> },
  ): Promise<{ result: ToolResult; entry: LoopToolResultEntry }>;
}

/** 可插拔的 AgentLoop 执行策略接口。 */
export interface LoopPolicy {
  readonly id: string;

  /**
   * 1. 首条 user 消息写入历史前触发（每次 loop.run 最多调用一次）。
   *    有状态的策略应在此初始化或重置本轮状态。
   */
  beforeRun?(
    ctx: LoopPolicyContext,
  ): Promise<{ userText?: string; stop?: Extract<LoopPolicyDirective, { action: 'stop' }> } | void>
    | { userText?: string; stop?: Extract<LoopPolicyDirective, { action: 'stop' }> }
    | void;

  /**
   * 2. 每轮迭代开始、准备模型请求前触发（如预算与迭代上限检查）。
   */
  beforeIteration?(
    ctx: LoopPolicyContext,
  ): Promise<LoopPolicyDirective | void> | LoopPolicyDirective | void;

  /**
   * 3. 构造模型请求前的准备（工具集收窄、消息投影、估算因子、delta 缓冲）。
   */
  prepareRequest?(ctx: LoopPolicyContext): RequestPreparation | void;

  /**
   * 4. 上下文构建与投影完成、发起模型请求前的准入检查与额度预留。
   */
  beforeModelRequest?(
    ctx: LoopPolicyContext & {
      requestMessages: ReadonlyArray<ChatMessage>;
      toolSpecs: ReadonlyArray<ModelToolSpec>;
      requestContext: RequestTokenBreakdown;
      estimateFactor: number;
    },
  ): Promise<ModelRequestAdmission | Extract<LoopPolicyDirective, { action: 'stop' }> | void>
    | ModelRequestAdmission
    | Extract<LoopPolicyDirective, { action: 'stop' }>
    | void;

  /**
   * 5. 模型响应返回后、释放缓冲 delta 与写入 assistant 消息之前（Pre-Commit）。
   *    若返回 stop 或 nextIteration: true，缓冲 delta 不会发出，assistant 消息不会入历史。
   */
  afterModelResponse?(
    ctx: LoopPolicyContext & {
      response: ChatResponse;
      requestContext: RequestTokenBreakdown;
      toolSpecs: ReadonlyArray<ModelToolSpec>;
    },
  ): Promise<LoopPolicyDirective | void> | LoopPolicyDirective | void;

  /**
   * 6. assistant 消息写入历史并完成取消/截断/内容过滤兜底之后（Post-Commit）。
   *    可在工具执行前拦截（如 Advisor tools 审查、受限阶段工具核对、步骤核对标记解析）。
   */
  afterAssistantMessage?(
    ctx: LoopPolicyContext & {
      response: ChatResponse;
      toolSpecs: ReadonlyArray<ModelToolSpec>;
      /** 本轮实际进入的阶段：'pre_protocol' 紧邻 assistant 入历史后，'post_protocol' 在 abort/length/content_filter 之后。 */
      stage: 'pre_protocol' | 'post_protocol';
    },
  ): Promise<LoopPolicyDirective | void> | LoopPolicyDirective | void;

  /**
   * 7. 工具批量执行前（toolCalls.length > 0）。
   *    返回 stop 时由 AgentLoop 统一为整批调用补齐配对错误消息。
   */
  beforeToolCalls?(
    ctx: LoopPolicyContext & {
      toolCalls: ReadonlyArray<ToolCall>;
      response: ChatResponse;
      estimatedPrompt: number;
    },
  ): Promise<LoopPolicyDirective | void> | LoopPolicyDirective | void;

  /**
   * 8. 工具批量执行完成且配对 tool 消息入历史之后。
   */
  afterToolResults?(
    ctx: LoopPolicyContext & {
      toolCalls: ReadonlyArray<ToolCall>;
      results: ReadonlyArray<ToolResult>;
    },
  ): Promise<LoopPolicyDirective | void> | LoopPolicyDirective | void;

  /**
   * 9. steering 队列消费完毕后的收尾钩子（例如把延迟的 Advisor results 反馈追加在 steering 之后）。
   */
  afterSteering?(
    ctx: LoopPolicyContext,
  ): Promise<LoopPolicyDirective | void> | LoopPolicyDirective | void;
}
