/**
 * ForgeX 共享类型定义。
 *
 * 约束：
 *  - 本文件不依赖任何业务模块，只依赖 zod 的 `ZodType` 类型，用于工具参数 schema 的类型约束。
 *  - 所有跨包传递的数据结构都集中在这里，避免各包各自定义导致协议漂移。
 */
import type { ZodType } from 'zod';

/** JSON 原始值 */
export type JsonPrimitive = string | number | boolean | null;

/** 可安全序列化（并可落盘/进审计）的 JSON 值 */
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

/* ------------------------------------------------------------------ */
/* 对话协议（严格遵循 OpenAI Chat Completions 语义）                    */
/* ------------------------------------------------------------------ */

export type Role = 'system' | 'user' | 'assistant' | 'tool';

/**
 * 模型发起的工具调用。
 * 注意：`id` 必须与后续 tool 消息的 `tool_call_id` 一一对应，
 * 否则下一轮请求会被 OpenAI-compatible 服务端拒绝。
 */
export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    /** 工具名 */
    name: string;
    /** 原始 JSON 字符串，必须由工具注册表用 Zod 二次校验 */
    arguments: string;
  };
}

/** 支持的图片 MIME 类型（视觉模型输入） */
export const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type ImageMimeType = (typeof IMAGE_MIME_TYPES)[number];

/**
 * 用户消息附带的图片附件。
 * 仅允许出现在 role === 'user' 的消息上；data 为纯 base64（不含 data: 前缀），
 * 由各 provider 适配层按协议组装为 image_url / input_image / image block。
 */
export interface ChatImageAttachment {
  type: 'image';
  mimeType: ImageMimeType;
  /** 纯 base64，不含 data: 前缀 */
  data: string;
  name?: string;
  width?: number;
  height?: number;
}

/** 会话中的一条消息 */
export interface ChatMessage {
  role: Role;
  content: string | null;
  /** 仅 user 消息可能携带：随消息发送的图片（纯文本消息省略） */
  images?: ChatImageAttachment[];
  /** 仅 assistant 消息可能携带 */
  tool_calls?: ToolCall[];
  /** 仅 tool 消息携带，对应 assistant.tool_calls[].id */
  tool_call_id?: string;
  /** 仅 tool 消息携带，冗余记录工具名，便于压缩与审计 */
  name?: string;
}

/* ------------------------------------------------------------------ */
/* 工具与风险                                                          */
/* ------------------------------------------------------------------ */

/**
 * 风险等级，同时作为权限判定的输入：
 *  - read       读取文件 / 只读系统探测
 *  - write      修改工作区内容
 *  - execute    执行外部程序
 *  - privileged 高风险系统操作（重启、安装、改配置、删除等）
 */
export type RiskLevel = 'read' | 'write' | 'execute' | 'privileged';

/** 权限模式（由用户配置决定，模型无权修改） */
export type PermissionMode = 'readonly' | 'standard' | 'trusted' | 'yolo';

/** 策略判定结果 */
export type PolicyDecision = 'allow' | 'ask' | 'deny';

/** 统一的工具错误结构（不抛出到 Agent 外层） */
export interface ToolErrorInfo {
  /** 稳定的机器可读错误码，例如 WORKSPACE_ESCAPE / TIMEOUT / POLICY_DENIED */
  code: string;
  message: string;
  /** 是否允许 Agent 在受限次数内重试 */
  retryable?: boolean;
  outcomeUnknown?: boolean;
  /** 结构化补充信息 */
  details?: JsonValue;
}

/** One display row of a successful file edit. Line numbers are one-based. */
export interface FileChangeLine {
  kind: 'equal' | 'add' | 'del';
  oldLine?: number;
  newLine?: number;
  gapBefore?: boolean;
  text: string;
}

/** Bounded, redacted display copy. Counts describe the whole change. */
export interface FileChangePreview {
  path: string;
  added: number;
  removed: number;
  lines: FileChangeLine[];
  truncated: boolean;
}

/**
 * 工具执行结果（工具自身返回，不含调度耗时与审计 id）。
 * 使用可辨识联合，保证 ok=true 时没有 error、ok=false 时必有 error。
 */
export type ToolOutcome<T = JsonValue> =
  | {
      ok: true;
      /** 给模型看的一句话摘要 */
      summary: string;
      /** 结构化数据（给模型和 UI 看） */
      data?: T;
      /** 仅随 tool:end 展示，不计入模型结果、审计输出或验收证据。 */
      fileChanges?: FileChangePreview[];
      /** 是否因为大小限制被截断 */
      truncated?: boolean;
      /**
       * 该调用已转交给后台任务（ok=true 只表示"已被接受"，不代表执行成功）。
       * 调度器据此在任务结束前持有资源锁，直到任务进入终态。
       */
      backgroundTaskId?: string;
    }
  | {
      ok: false;
      summary: string;
      error: ToolErrorInfo;
    };

/** 调度器补全后的完整工具结果（进入审计与事件流） */
export interface ToolResult<T = JsonValue> {
  ok: boolean;
  summary: string;
  data?: T;
  error?: ToolErrorInfo;
  truncated: boolean;
  /** 工具调用发生的实际耗时（毫秒） */
  durationMs: number;
  /** 序列化后的字节数（用于上下文预算） */
  bytes: number;
  /** 审计事件 id */
  auditId: string;
  executionState?: 'completed' | 'cancelled' | 'timed_out' | 'outcome_unknown';
  /** 已转入后台执行的任务 id（此时 ok 只表示已被接受） */
  backgroundTaskId?: string;
}

/** 工具执行上下文（由调度器注入，工具不得自行创建） */
export interface TaskBudgetLimits {
  maxDurationMs: number;
  maxTokens: number;
  maxToolCalls: number;
  maxIterations: number;
  maxConcurrentWorkers: number;
  /** 任务生命周期内累计启动的 Worker 总数上限（释放只恢复并发名额，累计计数永不回退） */
  maxTotalWorkers: number;
}

/** 两阶段 Token 预留句柄（16·G4）：预留期内额度对其他请求不可见，必须结算或释放。 */
export interface BudgetTokenReservation {
  readonly id: string;
  readonly tokens: number;
}

export interface TaskBudgetController {
  readonly exceededReason?: string;
  createChild(limits?: Partial<TaskBudgetLimits>): TaskBudgetController;
  /** 剩余可用 token（已扣掉在途预留）。 */
  remainingTokens?(): number;
  /** 单一准入判断：剩余 token 是否够 minTokens（16·G5） */
  canAfford?(minTokens: number): boolean;
  /** 临时预留额度；额度不足返回 null，绝不返回部分预留。 */
  reserveTokens?(tokens: number): BudgetTokenReservation | null;
  /** 结算：先释放预留、再按真实用量记账，返回是否仍在预算内。 */
  settleTokens?(reservation: BudgetTokenReservation, actualTokens: number): boolean;
  /** 释放预留（失败/取消路径），幂等。 */
  releaseTokens?(reservation: BudgetTokenReservation): void;
  recordTokens(count: number): boolean;
  recordToolCalls(count: number): boolean;
  recordIteration(count?: number): boolean;
  tryAcquireWorker(): boolean;
  acquireWorker(signal?: AbortSignal): Promise<boolean>;
  releaseWorker(): void;
}

export interface ToolContext {
  /** 当前调用所属会话，用于将委派任务关联到父会话。 */
  sessionId: string;
  /** 已解析（realpath）的授权工作区根目录 */
  workspaceRoot: string;
  /** 当前工作目录，必须在 workspaceRoot 之内 */
  cwd: string;
  /** 统一取消信号 */
  signal: AbortSignal;
  /** 本次执行的审计 id，工具内部子事件可复用 */
  auditId: string;
  /**
   * 工作区路径解析器（由 Security 层注入）。
   * 工具必须通过它解析所有路径，禁止自行拼接后直接 IO，
   * 否则会绕过路径穿越与符号链接防护。
   */
  workspace: WorkspaceResolver;
  /**
   * 当前生效的安全策略（只读）。
   * 工具只能读取，例如 run_command 用它做环境变量白名单与超时上限；
   * 任何工具都不得修改策略对象。
   */
  policy: Readonly<PolicySettings>;
  /** Parent task budget shared with delegated workers. */
  taskBudget?: TaskBudgetController;
}

/**
 * 工作区路径解析接口。
 * 定义在 shared 中（而不是 import WorkspaceGuard），避免 shared 反向依赖 security。
 */
export interface WorkspaceResolver {
  resolve(target: string, mode: 'read' | 'write', cwd?: string): Promise<string>;
}

/** 工具定义。所有工具都必须实现该接口后才能注册。 */
export interface ToolDefinition<Input = unknown, Output = JsonValue> {
  readonly name: string;
  readonly description: string;
  /** Zod schema —— 既用于运行时校验，也用于生成 JSON Schema 给模型 */
  readonly parameters: ZodType<Input>;
  readonly riskLevel: RiskLevel;
  /** Requests approval for every call outside yolo mode; hard policy denials still apply in every mode. */
  readonly alwaysRequireApproval?: boolean;
  /**
   * Permission modes where this tool is always denied, even if the mode would otherwise allow it.
   * Declared by the tool, enforced by PolicyEngine before the mode matrix.
   */
  readonly denyInModes?: readonly PermissionMode[];
  /**
   * 写入/执行目标的落盘范围。默认 `filesystem`：写工具必须在审批前给出可校验的本地路径，
   * 否则 Dispatcher 直接拒绝（`write_path_undeclared`）。作用于记忆库、远端主机等
   * 不落本地文件的写工具应声明 `virtual`。
   */
  readonly pathScope?: 'filesystem' | 'virtual';
  /**
   * 执行类工具的执行语义声明（`riskLevel: 'execute'` 必填）。
   * - `local`：本地命令，必须同时提供 `getCommandFacts`，由 CommandGuard 校验 program/args；
   * - `managed`：工具自己管理进程（LSP/DAP/浏览器/代码会话/后台任务），不走本地程序黑名单；
   * - `remote`：在已授权远端主机上执行。
   * 未声明时 Dispatcher 直接拒绝（规则 `execute_tool_undeclared`）。
   */
  readonly commandPolicy?: 'local' | 'managed' | 'remote';
  /** `commandPolicy: 'local'` 时把输入映射成命令事实；返回 null/空 program 视为不可校验。 */
  getCommandFacts?(input: Input): { program: string; args?: readonly string[]; cwd?: string } | null;
  /** Requires the entire approval preview to be visible before execution is allowed. */
  readonly requireCompleteApprovalPreview?: boolean;
  /** Maximum preview size for tools that require full review; larger previews are refused. */
  readonly maxApprovalPreviewChars?: number;
  /** Resolves paths that must pass dispatcher preflight before approval. */
  getApprovalPaths?(input: Input, ctx: ToolContext): readonly string[];
  /** Produces a trusted preview for the approval request. */
  getApprovalPreview?(input: Input, ctx: ToolContext): string;
  /** 单次执行超时（毫秒） */
  readonly timeoutMs: number;
  /** 输出字节上限，超限必须截断而不是抛错 */
  readonly maxOutputBytes: number;
  readonly tags?: readonly string[];
  /** Optional resource locks used to serialize conflicting calls in one batch. */
  getResourceAccess?(input: Input): readonly ResourceAccess[];
  /**
   * 执行体。
   * 约定：不要在这里抛异常给 Agent；调度器会兜底捕获，但工具应尽量返回结构化错误。
   */
  execute(input: Input, ctx: ToolContext): Promise<ToolOutcome<Output>>;
}

export interface ResourceAccess {
  resource: string;
  mode: 'read' | 'write' | 'exclusive';
}

/* ------------------------------------------------------------------ */
/* 审批                                                                */
/* ------------------------------------------------------------------ */

export interface ApprovalRequest {
  id: string;
  tool: string;
  riskLevel: RiskLevel;
  /** 为什么需要审批（给人看） */
  reason: string;
  /** 将要执行的参数（已脱敏） */
  input: JsonValue;
  /** 额外预览，例如 diff 或命令行 */
  preview?: string;
  /**
   * 隔离级别说明（17·R5）：审批只代表用户同意这次动作，
   * 不代表进程被 OS 沙箱包裹。审批 UI 必须把这句展示出来，避免"批了就等于隔离"的误解。
   */
  isolationNote?: string;
  /** The TUI must page through the complete preview before enabling approval. */
  previewMustBeReviewed?: boolean;
}

/* ------------------------------------------------------------------ */
/* 后台任务                                                            */
/* ------------------------------------------------------------------ */

/**
 * 后台任务状态。
 *
 * - `unknown`：外部副作用结果未知（例如运行时在命令执行期间异常退出）。
 *   该状态下禁止自动重试，也禁止执行可能冲突的命令，必须先由人核对。
 */
export type BackgroundTaskStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'unknown';

/** 任务是否已进入终态（不再变化） */
export const BACKGROUND_TERMINAL_STATUSES: readonly BackgroundTaskStatus[] = [
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'unknown',
];

export function isBackgroundTerminal(status: BackgroundTaskStatus): boolean {
  return BACKGROUND_TERMINAL_STATUSES.includes(status);
}

/** 后台任务的可序列化快照（事件、审计、UI 共用） */
export interface BackgroundTaskSnapshot {
  id: string;
  sessionId: string;
  /** 发起该任务所属的 run / step（可选） */
  runId?: string;
  stepId?: string;
  toolCallId?: string;
  toolName: string;
  status: BackgroundTaskStatus;
  /** 是否作为本轮结束的阻塞条件（守护进程/开发服务器应设为 false） */
  blocking: boolean;
  program?: string;
  args?: string[];
  cwd?: string;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  exitCode?: number | null;
  signal?: string | null;
  summary?: string;
  /** 日志落盘路径（可能为空：未启用输出目录时） */
  outputPath?: string;
  /** 已落盘的日志字节数；超过上限后不再增长 */
  outputBytes?: number;
  outputTruncated?: boolean;
  error?: string;
}

/** 后台任务完成通知：与工具结果解耦，由 Agent Loop 作为"运行时事件"注入上下文 */
export interface BackgroundNotification {
  /** 幂等 id，用于去重与消费游标 */
  eventId: string;
  taskId: string;
  sessionId: string;
  toolName: string;
  status: BackgroundTaskStatus;
  summary: string;
  exitCode?: number | null;
  outputPath?: string;
  error?: string;
  ts: number;
}

/** 后台执行器返回的结果（与 ProcessResult 对齐） */
export interface BackgroundCommandResult {
  code: number | null;
  signal?: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  /** true 表示输出已经通过 onOutput 实时写入日志，管理器不再重复落盘 */
  streamed?: boolean;
}

/** 发起后台命令：执行体由调用方注入，管理器只负责调度与生命周期 */
export interface BackgroundCommandStartRequest {
  sessionId: string;
  toolName: string;
  toolCallId?: string;
  runId?: string;
  stepId?: string;
  program?: string;
  args?: readonly string[];
  cwd?: string;
  /** 是否作为本轮结束的阻塞条件（默认 true；守护进程应设为 false） */
  blocking?: boolean;
  timeoutMs: number;
  maxOutputBytes?: number;
  run: (
    signal: AbortSignal,
    onOutput: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void,
  ) => Promise<BackgroundCommandResult>;
}

/** 后台日志分页读取结果；text 始终是不可信数据 */
export interface BackgroundOutputPage {
  taskId: string;
  status: BackgroundTaskStatus;
  text: string;
  nextOffset: number;
  eof: boolean;
  totalBytes: number;
  truncated: boolean;
  outputPath?: string;
  untrusted: true;
}

/**
 * 后台任务服务契约（工具层与运行时之间的唯一接口）。
 * 工具只依赖该接口，不依赖具体实现，便于测试替换。
 */
export interface BackgroundTaskService {
  startCommand(request: BackgroundCommandStartRequest): Promise<BackgroundTaskSnapshot>;
  listTasks(filter?: { sessionId?: string; includeTerminal?: boolean }): BackgroundTaskSnapshot[];
  readOutput(taskId: string, options?: { offsetBytes?: number; maxBytes?: number }): BackgroundOutputPage;
  waitForTask(taskId: string, options: { timeoutMs: number; signal?: AbortSignal }): Promise<BackgroundTaskSnapshot>;
  stopTask(taskId: string, reason?: string): Promise<boolean>;
}

/* ------------------------------------------------------------------ */
/* 事件（EventBus）                                                    */
/* ------------------------------------------------------------------ */

export interface WorkerUsage {
  modelCalls: number;
  totalTokens: number;
  toolCalls: number;
  iterations: number;
  durationMs: number;
}

/** Local estimated request composition; actual provider totals remain separate. */
export interface RequestTokenBreakdown {
  system: number;
  user: number;
  assistant: number;
  toolResults: number;
  other: number;
  toolSchemas: number;
  estimatedInput: number;
  projectedSavings: number;
  admissionEstimate?: number;
}

/** Explicit configured foreground test, not a model-inferred command. */
export interface CodingVerificationCommand { program: string; args: readonly string[] }
/** Evidence-only observed revision; not a restorable source snapshot. */
export interface ConvergenceRecord {
  kind: 'checkpoint' | 'invalidated' | 'test_failed' | 'write_blocked'
    | 'review_ready' | 'review_pending' | 'review_continue' | 'review_blocked' | 'review_invalid';
  revision: number;
  passingRevisions: number;
  observedFileCount?: number;
  fingerprint?: string;
  reason?: 'verification_budget' | 'repeated_passing_revision';
  remainingTokens?: number;
  reservedTokens?: number;
}

export type AgentEvent =
  | { type: 'session:start'; sessionId: string; ts: number }
  /** 上下文使用达到阈值后，轮次结束时自动切换会话（旧会话与消息保持不变） */
  | { type: 'session:rotated'; fromSessionId: string; toSessionId: string; usageRatio: number; threshold: number; ts: number }
  | { type: 'user:message'; text: string; imageCount?: number; ts: number }
  | { type: 'input:queued'; id: string; mode: 'steer' | 'followup'; text: string; position: number; ts: number }
  | { type: 'input:dequeued'; id: string; mode: 'steer' | 'followup'; ts: number }
  | { type: 'input:removed'; id: string; mode: 'steer' | 'followup'; ts: number }
  | { type: 'input:queue'; items: Array<{ id: string; mode: 'steer' | 'followup'; text: string }>; ts: number }
  | { type: 'context:compacted'; summary: string; sourceMessages: number; ts: number }
  | { type: 'convergence'; record: ConvergenceRecord; ts: number }
  | { type: 'model:request'; attempt: number; messageCount: number; estimatedTokens: number; ts: number }
  | { type: 'model:response'; modelId: string; modelName: string; role?: string; fallbackReason?: string; usage?: { promptTokens: number; completionTokens: number; totalTokens: number; cachedPromptTokens?: number; cacheCreationPromptTokens?: number }; durationMs?: number; requestContext?: RequestTokenBreakdown; ts: number }
  | { type: 'worker:state'; parentSessionId: string; workerId: string; name: string; status: 'queued' | 'starting' | 'running' | 'cancelling' | 'completed' | 'failed' | 'cancelled'; attempt: number; progress: string; ts: number }
  | { type: 'worker:progress'; parentSessionId: string; workerId: string; progress: string; usage?: WorkerUsage; ts: number }
  | { type: 'advisor:review'; stage: 'plan' | 'tools' | 'results' | 'final'; verdict: 'allow' | 'warn' | 'block'; reason: string; ts: number; failed?: boolean }
  | { type: 'assistant:delta'; text: string; ts: number }
  | { type: 'assistant:message'; text: string; toolCalls: ToolCall[]; ts: number }
  | { type: 'tool:start'; callId: string; name: string; input: JsonValue; ts: number }
  | { type: 'tool:end'; callId: string; name: string; result: ToolResult; fileChanges?: FileChangePreview[]; ts: number }
  | { type: 'background:queued'; taskId: string; sessionId: string; toolName: string; blocking: boolean; ts: number }
  | { type: 'background:started'; taskId: string; sessionId: string; ts: number }
  | { type: 'background:output'; taskId: string; sessionId: string; bytes: number; truncated: boolean; ts: number }
  | { type: 'background:completed'; taskId: string; sessionId: string; status: BackgroundTaskStatus; exitCode?: number | null; summary: string; ts: number }
  | { type: 'background:failed'; taskId: string; sessionId: string; status: BackgroundTaskStatus; exitCode?: number | null; summary: string; error?: string; ts: number }
  | { type: 'background:cancelled'; taskId: string; sessionId: string; reason?: string; ts: number }
  | { type: 'background:timed_out'; taskId: string; sessionId: string; timeoutMs: number; ts: number }
  | { type: 'approval:required'; request: ApprovalRequest; ts: number }
  | { type: 'approval:resolved'; id: string; decision: 'approved' | 'denied' | 'timeout'; ts: number }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; message: string; ts: number }
  | { type: 'turn:end'; reason: TurnEndReason; ts: number }
  | { type: 'metrics'; metrics: RunMetrics; ts: number };

export type TurnEndReason =
  | 'completed'
  | 'output_truncated'
  | 'content_filtered'
  | 'max_iterations'
  | 'aborted'
  | 'error'
  | 'loop_detected';

/* ------------------------------------------------------------------ */
/* 指标                                                                */
/* ------------------------------------------------------------------ */

export interface RunMetrics {
  sessionId: string;
  /** 模型请求次数（含重试） */
  modelCalls: number;
  retries: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Cached prompt tokens reported by the active model provider, when available. */
  cachedPromptTokens?: number;
  /** Prompt tokens written to provider cache, when reported. */
  cacheCreationPromptTokens?: number;
  /** 首 Token 延迟（毫秒），无流式或未收到则为 null */
  firstTokenMs: number | null;
  /** 模型累计耗时 */
  modelMs: number;
  /** 工具累计耗时 */
  toolMs: number;
  /** 整轮总耗时 */
  totalMs: number;
  toolCalls: number;
  toolFailures: number;
  approvals: number;
  iterations: number;
}

/* ------------------------------------------------------------------ */
/* 安全策略配置                                                        */
/* ------------------------------------------------------------------ */

export interface PolicySettings {
  mode: PermissionMode;
  /** Optional exact tool-name overrides; deny is hard, allow/ask refine the mode default. */
  toolPolicies?: Record<string, PolicyDecision>;
  /** 授权工作区根目录（绝对路径） */
  workspaceRoots: string[];
  /** 额外允许写入的根目录（默认等于 workspaceRoots） */
  writableRoots: string[];
  /** 即使在可写目录内也禁止写入的路径（如 .git、node_modules） */
  protectedPaths: string[];
  /** 允许直接执行的程序名白名单；为空表示全部需要审批 */
  allowedPrograms: string[];
  /** 始终拒绝的程序名 */
  deniedPrograms: string[];
  /** 始终拒绝的 argv 模式（正则字符串），用于拦截危险参数组合 */
  deniedArgPatterns: string[];
  /**
   * 传递给子进程的环境变量白名单。
   * run_command 只注入这些变量，其余一律丢弃，避免把无关密钥泄露给命令。
   */
  envAllowlist: string[];
  /** 单条命令最大执行时长（毫秒） */
  commandTimeoutMs: number;
  /** 文件写入前是否必须人工审批 */
  requireApprovalForWrite: boolean;
  /** 命令执行前是否必须人工审批 */
  requireApprovalForExecute: boolean;
  /** 审计日志文件路径（JSONL）；为空则只写会话库 */
  auditLogPath?: string;
  /**
   * SSH 远程诊断：授权主机白名单。
   * 为空数组表示 SSH 远程诊断**整体禁用**（默认）。
   * 每个条目包含 host + 连接配置 + Host Key 指纹（强校验）。
   */
  remoteHosts?: RemoteHostConfig[];
}

/**
 * 远程主机授权条目（用于 SSH / 后续 Docker / K8s 远程诊断）。
 *
 * 安全约束：
 *   - hostKeyFingerprint 必须填——Guard 在运行时会校验连接指纹是否匹配；
 *   - privateKeyPath 只接受密钥文件路径，禁止内联私钥文本（密钥本身已敏感，
 *     不应出现在 JSON 配置中）；
 *   - 权限模式里的 riskLevel 仍是"读/写/执行"四档，但远程工具默认只暴露 read 级。
 */
export interface RemoteHostConfig {
  /** 主机名或 IP（精确匹配） */
  host: string;
  /** SSH 端口，默认 22 */
  port?: number;
  /** 登录用户 */
  username: string;
  /** 私钥文件路径（绝对路径或相对于工作区） */
  privateKeyPath: string;
  /** 期望的 Host Key SHA256 指纹，连接时强制校验 */
  hostKeyFingerprint: string;
  /** 可选的别名列表（agent 可以用别名指代） */
  aliases?: string[];
  /** 只允许读这些目录（SSH 工具的路径白名单基础），默认 ['/var/log', '/tmp', '/home'] */
  allowedPaths?: string[];
  /**
   * 远端工作目录（绝对路径，如 /srv/app）。
   *
   * 配置后 Agent 才能在该目录内执行命令、读写文件与修改代码：
   *   - 所有远端路径都按此目录解析并做越界检查（不允许 `..` 与软链接逃逸）；
   *   - 为空表示只开放只读诊断（ssh_inspect），不注册远端执行/写入工具。
   */
  remoteRoot?: string;
}
