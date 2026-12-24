import type { AgentEvent, ChatImageAttachment, ChatMessage } from '@forgex/shared';
import type { ModelConfig, ModelProtocol, ModelProvider, ModelRole } from '@forgex/models';
import type { ZodType } from 'zod';

/** JSON data accepted by tools and returned from structured tool results. */
export type ForgeXJsonValue = string | number | boolean | null | ForgeXJsonValue[] | { [key: string]: ForgeXJsonValue };

/** Agent event payloads exposed by the SDK event subscription. */
export type ForgeXAgentEvent = AgentEvent;

/** A chat message stored in a ForgeX session. */
export type ForgeXMessage = ChatMessage;

/** Model provider configuration used by the built-in provider. */
export type ForgeXModelConfig = ModelConfig;

/** Provider interface for supplying a host-managed model implementation. */
export type ForgeXModelProvider = ModelProvider;

/** Model routing role supported by ForgeX model providers. */
export type ForgeXModelRole = ModelRole;

/** Model configuration accepted when the SDK creates its provider. */
export interface ForgeXModelOptions {
  protocol?: ModelProtocol;
  baseUrl: string;
  model: string;
  apiKey?: string;
  apiKeyEnv?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  maxRetries?: number;
  stream?: boolean;
  headers?: Record<string, string>;
  promptCacheKey?: string;
  name?: string;
  /** Supplies an OAuth bearer token for protocols that require host-managed auth. */
  getAccessToken?: () => Promise<string>;
}

/** Effective workspace permission mode selected by the host application. */
export type ForgeXPermissionMode = 'readonly' | 'standard' | 'trusted' | 'yolo';

/** Per-tool policy override understood by the runtime. */
export type ForgeXPolicyDecision = 'allow' | 'ask' | 'deny';

/** Risk classification used by tool policy and approval prompts. */
export type ForgeXRiskLevel = 'read' | 'write' | 'execute' | 'privileged';

/** Limits shared by an Agent run and any cooperating application tools. */
export interface ForgeXTaskBudgetLimits {
  maxDurationMs: number;
  maxTokens: number;
  maxToolCalls: number;
  maxIterations: number;
  maxConcurrentWorkers: number;
  /** Cumulative cap on workers started over the whole task; releases only free concurrency slots. */
  maxTotalWorkers: number;
}

/** Budget operations available to host tools that coordinate child work. */
export interface ForgeXTaskBudgetController {
  readonly exceededReason?: string;
  createChild(limits?: Partial<ForgeXTaskBudgetLimits>): ForgeXTaskBudgetController;
  recordTokens(count: number): boolean;
  recordToolCalls(count: number): boolean;
  recordIteration(count?: number): boolean;
  tryAcquireWorker(): boolean;
  acquireWorker(signal?: AbortSignal): Promise<boolean>;
  releaseWorker(): void;
}

/** Stable read-only security information passed to an application tool. */
export interface ForgeXPolicyView {
  readonly mode: ForgeXPermissionMode;
  readonly toolPolicies?: Readonly<Record<string, ForgeXPolicyDecision>>;
  readonly workspaceRoots: readonly string[];
  readonly writableRoots: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly allowedPrograms: readonly string[];
  readonly deniedPrograms: readonly string[];
  readonly deniedArgPatterns: readonly string[];
  readonly envAllowlist: readonly string[];
  readonly commandTimeoutMs: number;
  readonly requireApprovalForWrite: boolean;
  readonly requireApprovalForExecute: boolean;
}

/** Workspace path resolver supplied by the security layer. */
export interface ForgeXWorkspaceResolver {
  resolve(target: string, mode: 'read' | 'write', cwd?: string): Promise<string>;
}

/** Context supplied to every application-defined tool. */
export interface ForgeXToolContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly auditId: string;
  readonly workspace: ForgeXWorkspaceResolver;
  readonly policy: ForgeXPolicyView;
  readonly taskBudget?: ForgeXTaskBudgetController;
}

/** Structured error returned by a tool or an Agent run. */
export interface ForgeXToolError {
  code: string;
  message: string;
  retryable?: boolean;
  outcomeUnknown?: boolean;
  details?: ForgeXJsonValue;
}

/** Structured result returned by an application-defined tool. */
export type ForgeXToolOutcome<Output extends ForgeXJsonValue = ForgeXJsonValue> =
  | { ok: true; summary: string; data?: Output; truncated?: boolean }
  | { ok: false; summary: string; error: ForgeXToolError };

/** Result of one tool call after dispatch, policy, and audit handling. */
export interface ForgeXToolExecutionResult {
  ok: boolean;
  summary: string;
  data?: ForgeXJsonValue;
  error?: ForgeXToolError;
  truncated: boolean;
  durationMs: number;
  bytes: number;
  auditId: string;
  executionState?: 'completed' | 'cancelled' | 'timed_out' | 'outcome_unknown';
}

/** Resource lock requested by a tool before execution. */
export interface ForgeXResourceAccess {
  resource: string;
  mode: 'read' | 'write' | 'exclusive';
}

/** Approval request shown to the host application's approval UI. */
export interface ForgeXApprovalRequest {
  id: string;
  tool: string;
  riskLevel: ForgeXRiskLevel;
  reason: string;
  input: ForgeXJsonValue;
  preview?: string;
  previewMustBeReviewed?: boolean;
}

/** Function schema and behavior for a host-provided tool. */
export interface ForgeXToolDefinition<Input = unknown, Output extends ForgeXJsonValue = ForgeXJsonValue> {
  readonly name: string;
  readonly description: string;
  readonly parameters: ZodType<Input>;
  readonly riskLevel: ForgeXRiskLevel;
  readonly alwaysRequireApproval?: boolean;
  /**
   * 模式级硬拒绝：命中所列模式时，策略层在模式矩阵之前直接拒绝。
   * 适合"在任何情况下都不该在无人值守模式运行"的工具（如外部 MCP 远程调用）。
   */
  readonly denyInModes?: readonly ForgeXPermissionMode[];
  /**
   * 写入目标范围。默认 `filesystem`：写工具必须给出可校验的本地路径；
   * 记忆库、远端主机等不落本地文件的写工具声明 `virtual` 免于此项检查。
   */
  readonly pathScope?: 'filesystem' | 'virtual';
  /**
   * 执行类工具（`riskLevel: 'execute'`）必须声明执行语义：
   * `local` 需同时给出 `getCommandFacts`；`managed` 表示工具自己管理进程；`remote` 表示在远端主机执行。
   */
  readonly commandPolicy?: 'local' | 'managed' | 'remote';
  /** `commandPolicy: 'local'` 时把输入映射成 program/args 供 CommandGuard 校验。 */
  getCommandFacts?(input: Input): { program: string; args?: readonly string[]; cwd?: string } | null;
  readonly requireCompleteApprovalPreview?: boolean;
  readonly maxApprovalPreviewChars?: number;
  getApprovalPaths?(input: Input, context: ForgeXToolContext): readonly string[];
  getApprovalPreview?(input: Input, context: ForgeXToolContext): string;
  getResourceAccess?(input: Input): readonly ForgeXResourceAccess[];
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly tags?: readonly string[];
  execute(input: Input, context: ForgeXToolContext): Promise<ForgeXToolOutcome<Output>>;
}

/** Agent run completion reason. */
export type ForgeXTurnEndReason =
  | 'completed'
  | 'output_truncated'
  | 'content_filtered'
  | 'max_iterations'
  | 'aborted'
  | 'error'
  | 'loop_detected';

/** Metrics produced by one Agent run. */
export interface ForgeXRunMetrics {
  sessionId: string;
  modelCalls: number;
  retries: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens?: number;
  cacheCreationPromptTokens?: number;
  firstTokenMs: number | null;
  modelMs: number;
  toolMs: number;
  totalMs: number;
  toolCalls: number;
  toolFailures: number;
  approvals: number;
  iterations: number;
}

/** Context handoff details when the Agent rotates an oversized session. */
export interface ForgeXSessionRotation {
  fromSessionId: string;
  toSessionId: string;
  usageRatio: number;
  threshold: number;
  handoffMessages: number;
  handoffTokens: number;
}

/** Result returned after an Agent run. */
export interface ForgeXRunResult {
  text: string;
  reason: ForgeXTurnEndReason;
  iterations: number;
  toolCalls: number;
  toolResults?: Array<{ toolName: string; result: ForgeXToolExecutionResult }>;
  error?: ForgeXToolError;
  sessionId: string;
  metrics: ForgeXRunMetrics;
  rotation?: ForgeXSessionRotation;
}

/** Image attachment accepted by the SDK run API. */
export type ForgeXImageAttachment = ChatImageAttachment;

/** Per-run controls supported by the public Agent facade. */
export interface ForgeXRunOptions {
  signal?: AbortSignal;
  allowedTools?: readonly string[];
  taskBudget?: ForgeXTaskBudgetController;
  /** Images sent with this user message (requires a vision-capable model). */
  images?: readonly ForgeXImageAttachment[];
}

/** Queued instruction accepted while an Agent run is active. */
export interface ForgeXQueuedInput {
  id: string;
  mode: 'steer' | 'followup';
  text: string;
}

/** Callback used to subscribe to Agent events. */
export type ForgeXAgentEventListener = (event: ForgeXAgentEvent) => void;

/** Read-only event subscription surface. */
export interface ForgeXEventSource {
  on(listener: ForgeXAgentEventListener): () => void;
}

/** Public Agent operations available from an SDK runtime. */
export interface ForgeXAgent {
  readonly sessionId: string;
  readonly modelName: string;
  readonly modelId?: string;
  readonly modelRole?: ForgeXModelRole;
  readonly events: ForgeXEventSource;
  run(message: string, options?: ForgeXRunOptions): Promise<ForgeXRunResult>;
  enqueueInput(message: string, mode?: 'steer' | 'followup'): ForgeXQueuedInput;
  listQueuedInputs(): readonly ForgeXQueuedInput[];
  removeQueuedInput(id: string): boolean;
  setPlanMode(enabled: boolean): void;
}

/** Stable session metadata returned by the SDK. */
export interface ForgeXSession {
  id: string;
  createdAt: string;
  updatedAt: string;
  workspace: string;
  model: string;
  modelId?: string;
  modelRole?: ForgeXModelRole;
  title: string | null;
  status: string;
  parentSessionId?: string;
  parentMessageId?: string;
}

/** Session operations scoped to the runtime's workspace. */
export interface ForgeXSessions {
  list(limit?: number): ForgeXSession[];
  get(sessionId: string): ForgeXSession | null;
  getMessages(sessionId: string): ForgeXMessage[];
  fork(sessionId: string, messageId?: string): ForgeXSession;
  rename(sessionId: string, title: string): ForgeXSession;
  delete(sessionId: string): boolean;
}

/** Logger destination options accepted by the SDK. */
export interface ForgeXLoggerOptions {
  level?: 'debug' | 'info' | 'warn' | 'error' | 'silent';
  sink?: (line: string) => void;
  base?: Readonly<Record<string, unknown>>;
}

/** File paths used for optional session, evidence, and audit persistence. */
export interface ForgeXPersistenceOptions {
  sessionPath?: string;
  evidencePath?: string;
  auditPath?: string;
}

/** Security policy configured by the host application. */
export interface ForgeXSecurityOptions {
  mode?: ForgeXPermissionMode;
  writableRoots?: readonly string[];
  protectedPaths?: readonly string[];
  allowedPrograms?: readonly string[];
  deniedPrograms?: readonly string[];
  deniedArgPatterns?: readonly string[];
  envAllowlist?: readonly string[];
  toolPolicies?: Readonly<Record<string, ForgeXPolicyDecision>>;
  commandTimeoutMs?: number;
  requireApprovalForWrite?: boolean;
  requireApprovalForExecute?: boolean;
}

/** Agent-specific controls applied to every run in this runtime. */
export interface ForgeXAgentOptions {
  systemPrompt?: string;
  systemPromptSuffix?: string;
  maxIterations?: number;
  maxConcurrency?: number;
  taskBudget?: ForgeXTaskBudgetLimits;
  defaultAllowedTools?: readonly string[];
}

/** Common options for creating a runtime. */
export interface ForgeXRuntimeBaseOptions {
  workspaceRoot: string;
  tools?: readonly ForgeXToolDefinition[];
  security?: ForgeXSecurityOptions;
  persistence?: ForgeXPersistenceOptions;
  approvalHandler?: (request: ForgeXApprovalRequest) => boolean | Promise<boolean>;
  approvalTimeoutMs?: number;
  sessionId?: string;
  parentSessionId?: string;
  logger?: ForgeXLoggerOptions;
  agent?: ForgeXAgentOptions;
}

/** Options for a runtime configured with either the built-in model or a provider. */
export type ForgeXRuntimeOptions = ForgeXRuntimeBaseOptions & (
  | { model: ForgeXModelOptions; provider?: never }
  | { provider: ForgeXModelProvider; model?: never }
);

/** @deprecated Use `ForgeXRuntimeOptions`. */
export type CreateForgeXRuntimeOptions = ForgeXRuntimeOptions;

/** Runtime resources exposed through stable facades. */
export interface ForgeXRuntime {
  readonly workspaceRoot: string;
  readonly agent: ForgeXAgent;
  readonly sessions: ForgeXSessions;
  close(): Promise<void>;
}
