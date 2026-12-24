/**
 * 配置加载与校验。
 *
 * 优先级（后者覆盖前者）：
 *   内置默认值 < 配置文件 < 凭据文件（仅补空缺的 Key） < 环境变量 < 命令行参数（--mode / --config 等）
 *
 * 安全约束：
 *  - API Key 只允许来自配置文件或环境变量（`apiKeyEnv` 间接引用），
 *    不会出现在任何日志/会话/审计输出中；
 *  - 路径统一解析为绝对路径，避免相对路径在工具执行时随 cwd 漂移；
 *  - 配置非法时直接抛 CONFIG_INVALID，并给出字段级错误，不做"静默降级"。
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { ForgeError, createLogger, type Logger, type PermissionMode, type RemoteHostConfig } from '@forgex/shared';
import { MODEL_CAPABILITIES, MODEL_ROLES, type ConfiguredModel, type ModelConfig, type ModelCredentialSource, type ModelRole } from '@forgex/models';
import type { BrowserAutomationConfig, DebugAdapterConfig, LspServerConfig } from '@forgex/tools';
import { PROVIDERS } from './providers.js';
import { parsePermissionMode, permissionModeList } from './permission-mode.js';
import { VerificationConfigSchema, type VerificationConfig } from './verification.js';
import { defaultChatGptAuthPath, hasChatGptPlanCredentialsSync } from '../runtime/chatgpt-auth.js';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8000/v1';
const DEFAULT_MODEL = 'local-model';

const ModelSchema = z.object({
  protocol: z.enum(['openai-compatible', 'anthropic-messages', 'openai-responses']).default('openai-compatible'),
  baseUrl: z.string().min(1).default(DEFAULT_BASE_URL),
  apiKey: z.string().optional(),
  /** 从环境变量读取 API Key 的变量名（推荐，避免明文写入配置） */
  apiKeyEnv: z.string().optional(),
  model: z.string().min(1).default(DEFAULT_MODEL),
  contextWindow: z.number().int().min(1024).default(32768),
  maxOutputTokens: z.number().int().min(256).default(4096),
  temperature: z.number().min(0).max(2).default(0.2),
  timeoutMs: z.number().int().min(1000).max(600_000).default(120_000),
  maxRetries: z.number().int().min(0).max(5).default(2),
  stream: z.boolean().default(true),
  headers: z.record(z.string(), z.string()).optional(),
  deepseekThinking: z.literal('disabled').optional(),
  promptCacheKey: z.string().trim().min(1).max(256).optional(),
  anthropicPromptCaching: z.boolean().optional(),
  name: z.string().optional(),
});

const ModelCatalogEntrySchema = z.object({
  id: z.string().trim().min(1).max(128),
  protocol: z.enum(['openai-compatible', 'anthropic-messages', 'openai-responses']).default('openai-compatible'),
  baseUrl: z.string().url().refine((value) => /^https?:\/\//i.test(value), 'baseUrl must use HTTP or HTTPS'),
  apiKeyEnv: z.string().trim().min(1).regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
  model: z.string().trim().min(1),
  contextWindow: z.number().int().min(1024),
  maxOutputTokens: z.number().int().min(256),
  temperature: z.number().min(0).max(2).default(0.2),
  timeoutMs: z.number().int().min(1000).max(600_000).default(120_000),
  maxRetries: z.number().int().min(0).max(5).default(2),
  stream: z.boolean().default(true),
  promptCacheKey: z.string().trim().min(1).max(256).optional(),
  anthropicPromptCaching: z.boolean().optional(),
  name: z.string().optional(),
  capabilities: z.array(z.enum(MODEL_CAPABILITIES)).min(1).max(MODEL_CAPABILITIES.length).default(['chat']),
  costTier: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).default(3),
  speedTier: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).default(3),
}).strict().superRefine((entry, context) => {
  if (entry.protocol !== 'openai-responses' && !entry.apiKeyEnv) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['apiKeyEnv'], message: 'apiKeyEnv is required for API-key model providers' });
  }
});

const ModelRolesSchema = z.object({
  default: z.string().trim().min(1).optional(),
  cheap: z.string().trim().min(1).optional(),
  reasoning: z.string().trim().min(1).optional(),
  coding: z.string().trim().min(1).optional(),
  vision: z.string().trim().min(1).optional(),
}).strict().default({});

const RemoteHostSchema = z.object({
  host: z.string().min(1).max(253).regex(/^[a-zA-Z0-9._:-]+$/),
  port: z.number().int().min(1).max(65535).default(22),
  username: z.string().min(1).max(64).regex(/^[a-zA-Z0-9._-]+$/),
  privateKeyPath: z.string().min(1).max(4096),
  hostKeyFingerprint: z.string().min(16).max(128),
  aliases: z.array(z.string().min(1).max(253)).max(64).default([]),
  allowedPaths: z.array(z.string().min(1)).max(128).default([]),
  /**
   * 远端工作目录（绝对路径）。配置后 Agent 才获得该主机上的命令执行与
   * 文件读写能力；留空则只开放只读诊断。不允许 . / .. 段（会进入远端 shell 与 SFTP）。
   */
  remoteRoot: z.string().min(1).max(4096).regex(/^\//).optional(),
});

const SecuritySchema = z.object({
  mode: z.enum(['readonly', 'standard', 'trusted', 'yolo']).default('standard'),
  windowsSandboxBackend: z.enum(['srt', 'wsl-bubblewrap']).default('srt'),
  toolPolicies: z.record(z.string(), z.enum(['allow', 'ask', 'deny'])).default({}),
  workspaceRoots: z.array(z.string().min(1)).min(1).max(32).default(['.']),
  writableRoots: z.array(z.string().min(1)).max(32).optional(),
  requireApprovalForWrite: z.boolean().default(false),
  requireApprovalForExecute: z.boolean().default(true),
  commandTimeoutMs: z.number().int().min(1000).max(600_000).default(60_000),
  allowedPrograms: z.array(z.string()).max(128).default([]),
  approvalTimeoutMs: z.number().int().min(1000).max(3_600_000).default(120_000),
  auditLogPath: z.string().optional(),
  /** v0.2.0：SSH 远程诊断授权主机（默认空 = 禁用） */
  remoteHosts: z.array(RemoteHostSchema).max(64).default([]),
});

const McpServerSchema = z.object({
  id: z.string().trim().regex(/^[a-z][a-z0-9._-]{1,31}$/),
  enabled: z.boolean().default(true),
  command: z.string().trim().min(1).max(4096),
  args: z.array(z.string().max(16_384)).max(256).default([]),
  cwd: z.string().trim().min(1).max(4096).optional(),
  env: z.record(z.string(), z.string().max(16_384)).optional(),
  inheritEnv: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)).max(128).default([]),
  /** 允许继承"名字像凭据"的变量；默认拒绝，避免误把密钥递给第三方子进程 */
  allowSensitiveEnv: z.boolean().default(false),
  timeoutMs: z.number().int().min(1_000).max(120_000).default(30_000),
  startupTimeoutMs: z.number().int().min(1_000).max(60_000).default(15_000),
  maxOutputBytes: z.number().int().min(4_096).max(262_144).default(32_768),
}).strict();

const McpSchema = z.object({
  servers: z.array(McpServerSchema).max(32).default([]),
}).strict().prefault({});

const SessionSchema = z.object({
  dbPath: z.string().default(join('.forgex', 'events.jsonl')),
});

const AgentSchema = z.object({
  /** 未配置时不因模型请求次数截断；可通过 FORGEX_MAX_ITERATIONS 显式设置 */
  maxIterations: z.number().int().min(1).optional(),
  /** 主 Agent 是否在每轮前通过受策略与工作区校验的 hybrid_search 补充仓库上下文 */
  autoRepositoryContext: z.boolean().default(false),
  maxConcurrency: z.number().int().min(1).max(8).default(3),
  /** 子 Agent 并发数；0 表示不设并发上限。 */
  subagentMaxConcurrency: z.number().int().min(0).max(32).default(3),
  /** 默认不设任务预算（null = 不限制）；显式配置对象后才会启用每回合预算。 */
  taskBudget: z.object({
    maxDurationMs: z.number().int().min(1000).default(90 * 60 * 1000),
    maxTokens: z.number().int().min(1).default(250_000),
    maxToolCalls: z.number().int().min(1).default(500),
    maxIterations: z.number().int().min(1).default(120),
    maxConcurrentWorkers: z.number().int().min(1).max(32).default(4),
    /** 任务生命周期内累计启动 Worker 总数上限（含重试）；防止一批跑完再无限开新批。 */
    maxTotalWorkers: z.number().int().min(1).max(1024).default(64),
  }).nullable().default(null),
});

const AdvisorSchema = z.object({
  enabled: z.boolean().default(false),
  modelId: z.string().trim().min(1).optional(),
  stages: z.array(z.enum(['plan', 'tools', 'results', 'final'])).min(1).max(4).default(['plan', 'tools', 'results', 'final']),
  timeoutMs: z.number().int().min(100).max(60_000).default(5_000),
  maxChecksPerTurn: z.number().int().min(1).max(32).default(4),
  maxInterventionsPerTurn: z.number().int().min(1).max(8).default(1),
}).prefault({});

const MemorySchema = z.object({
  enabled: z.boolean().default(true),
  path: z.string().trim().min(1).optional(),
  autoRecall: z.boolean().default(true),
  autoSave: z.boolean().default(false),
}).prefault({});

const LanguageServerSchema = z.object({
  id: z.string().min(1).max(64),
  extensions: z.array(z.string().startsWith('.')).min(1).max(128),
  languageId: z.string().min(1).max(64),
  command: z.string().min(1),
  args: z.array(z.string()).max(256).default([]),
});

const CodeExecutionSchema = z.object({
  enabled: z.boolean().default(false),
  nodeCommand: z.string().min(1).default('node'),
  pythonCommand: z.string().min(1).default('python'),
  timeoutMs: z.number().int().min(1000).max(600_000).default(30_000),
  maxOutputBytes: z.number().int().min(4096).max(262_144).default(32_768),
});

const DebugAdapterSchema = z.object({
  id: z.string().min(1).max(64),
  extensions: z.array(z.string().startsWith('.')).min(1).max(128),
  command: z.string().min(1),
  args: z.array(z.string()).max(256).default([]),
  launchArgs: z.record(z.string(), z.unknown()).default({}),
  attachArgs: z.record(z.string(), z.unknown()).default({}),
});

const BrowserAutomationSchema = z.object({
  enabled: z.boolean().default(false),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).max(256).default([]),
  allowedHosts: z.array(z.string().min(1).max(253)).max(256).default([]),
  timeoutMs: z.number().int().min(1000).max(60_000).default(20_000),
}).superRefine((value, ctx) => {
  if (!value.enabled) return;
  if (!value.command) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['command'], message: 'enabled 时必须配置浏览器 command' });
  if (value.allowedHosts.length === 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['allowedHosts'], message: 'enabled 时至少配置一个精确站点 allowlist' });
});

const ToolsSchema = z.object({
  languageServers: z.array(LanguageServerSchema).max(64).default([]),
  codeExecution: CodeExecutionSchema.prefault({}),
  debugAdapters: z.array(DebugAdapterSchema).max(64).default([]),
  browserAutomation: BrowserAutomationSchema.prefault({}),
});

/**
 * 可审阅 Git worktree（v0.5.6）。
 *
 * 这里只配置"产物放哪"，不配置"什么时候用"——是否隔离由 `forgex run --worktree` 显式决定，
 * 默认行为保持原地执行。
 */
const WorktreeSchema = z.object({
  /** ForgeX 管理的 worktree 根目录（默认 ~/.forgex/worktrees） */
  root: z.string().min(1).optional(),
});

const ConfigSchema = z.object({
  model: ModelSchema.prefault({}),
  models: z.array(ModelCatalogEntrySchema).min(1).max(64).optional(),
  modelRoles: ModelRolesSchema,
  security: SecuritySchema.prefault({}),
  session: SessionSchema.prefault({}),
  agent: AgentSchema.prefault({}),
  worktree: WorktreeSchema.prefault({}),
  advisor: AdvisorSchema,
  memory: MemorySchema,
  tools: ToolsSchema.prefault({}),
  mcp: McpSchema,
  /** 质量门禁验收命令：自动探测 + 自定义覆盖 */
  verification: VerificationConfigSchema,
}).superRefine((value, ctx) => {
  const ids = new Set<string>();
  for (const [index, model] of (value.models ?? []).entries()) {
    if (ids.has(model.id)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['models', index, 'id'], message: 'model IDs must be unique' });
    }
    ids.add(model.id);
  }
  for (const role of MODEL_ROLES) {
    const modelId = value.modelRoles[role];
    if (modelId === undefined) continue;
    const legacyTarget = value.models === undefined && role === 'default' && modelId === 'legacy-default';
    if (!ids.has(modelId) && !legacyTarget) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['modelRoles', role], message: `unknown model ID: ${modelId}` });
    }
    if (value.models === undefined && role !== 'default') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['modelRoles', role], message: 'non-default roles require a models catalog' });
    }
  }
  const mcpIds = new Set<string>();
  for (const [index, server] of value.mcp.servers.entries()) {
    const normalizedId = server.id.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
    if (mcpIds.has(normalizedId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['mcp', 'servers', index, 'id'], message: 'MCP server IDs must be unique after normalization' });
    }
    mcpIds.add(normalizedId);
  }
  if (value.advisor.modelId !== undefined) {
    const legacyTarget = value.models === undefined && value.advisor.modelId === 'legacy-default';
    if (!ids.has(value.advisor.modelId) && !legacyTarget) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['advisor', 'modelId'], message: `unknown model ID: ${value.advisor.modelId}` });
    }
  }
});

export type FileConfig = z.input<typeof ConfigSchema>;

export interface ResolvedConfig {
  model: ModelConfig;
  models: ConfiguredModel[];
  modelRoles: Partial<Record<ModelRole, string>>;
  security: {
    mode: 'readonly' | 'standard' | 'trusted' | 'yolo';
    windowsSandboxBackend: 'srt' | 'wsl-bubblewrap';
    toolPolicies: Record<string, 'allow' | 'ask' | 'deny'>;
    workspaceRoots: string[];
    writableRoots: string[];
    requireApprovalForWrite: boolean;
    requireApprovalForExecute: boolean;
    commandTimeoutMs: number;
    allowedPrograms: string[];
    approvalTimeoutMs: number;
    auditLogPath: string;
    /** v0.2.0：SSH 远程授权主机（privateKeyPath 已解析为绝对路径） */
    remoteHosts: RemoteHostConfig[];
  };
  session: { dbPath: string };
  agent: { maxIterations?: number; autoRepositoryContext: boolean; maxConcurrency: number; subagentMaxConcurrency: number; taskBudget: { maxDurationMs: number; maxTokens: number; maxToolCalls: number; maxIterations: number; maxConcurrentWorkers: number; maxTotalWorkers: number } | null };
  advisor: {
    enabled: boolean;
    modelId?: string;
    stages: Array<'plan' | 'tools' | 'results' | 'final'>;
    timeoutMs: number;
    maxChecksPerTurn: number;
    maxInterventionsPerTurn: number;
  };
  memory: { enabled: boolean; path: string; autoRecall: boolean; autoSave: boolean };
  worktree: { root: string };
  /** 质量门禁验收命令（已应用默认值） */
  verification: VerificationConfig;
  tools: {
    languageServers: LspServerConfig[];
    codeExecution: {
      enabled: boolean;
      nodeCommand: string;
      pythonCommand: string;
      timeoutMs: number;
      maxOutputBytes: number;
    };
    debugAdapters: DebugAdapterConfig[];
    browserAutomation: {
      enabled: boolean;
      command?: string;
      args: string[];
      allowedHosts: string[];
      timeoutMs: number;
    };
  };
  mcp: {
    servers: Array<{
      id: string;
      enabled: boolean;
      command: string;
      args: string[];
      cwd?: string;
      env?: Record<string, string>;
      inheritEnv: string[];
      allowSensitiveEnv: boolean;
      timeoutMs: number;
      startupTimeoutMs: number;
      maxOutputBytes: number;
    }>;
  };
}

export interface LoadedConfig {
  config: ResolvedConfig;
  /** 实际读取的配置文件路径；未找到为 null */
  configPath: string | null;
  /** 配置来源说明（用于 doctor / config 命令展示） */
  sources: string[];
  /** 是否已显式配置模型（baseUrl/model 至少来自文件或环境变量） */
  modelConfigured: boolean;
  /** API Key 的实际来源（用于 doctor 排查"重启后 Key 没了"） */
  apiKeySource: ApiKeySource;
  /** 凭据文件路径（无论是否读到都返回，便于提示该放哪） */
  credentialsPath: string;
  /** Sign in with ChatGPT credential file path. */
  chatgptAuthPath: string;
}

/** API Key 来源：环境变量 / 凭据文件 / 配置文件明文 / 未配置 */
export type ApiKeySource = 'env' | 'credentials' | 'file' | null;

export interface LoadConfigOptions {
  cwd?: string;
  /** 显式指定的配置文件（--config） */
  configPath?: string;
  /** 命令行 `--mode`：优先级高于配置文件与环境变量 */
  permissionMode?: string;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  /** 跳过 ~/.forgex/config.json（测试隔离用，生产默认 false） */
  skipGlobal?: boolean;
  /** 凭据文件路径（默认 ~/.forgex/credentials.json） */
  credentialsPath?: string;
  /** Sign in with ChatGPT credential path (test isolation and custom profiles). */
  chatgptAuthPath?: string;
  /** 跳过凭据文件（测试隔离用，生产默认 false） */
  skipCredentials?: boolean;
}

/** 候选配置文件路径（按优先级） */
export function candidateConfigPaths(cwd: string, env: NodeJS.ProcessEnv, options?: { skipGlobal?: boolean }): string[] {
  const paths: string[] = [];
  if (env.FORGEX_CONFIG) paths.push(expandHome(env.FORGEX_CONFIG));
  paths.push(join(cwd, 'forgex.config.json'));
  if (!options?.skipGlobal) paths.push(join(homedir(), '.forgex', 'config.json'));
  return paths;
}

export function loadConfig(options: LoadConfigOptions = {}): LoadedConfig {
  const cwd = options.cwd ?? process.cwd();
  const rawEnv = options.env ?? process.env;
  let env = rawEnv;
  const logger = options.logger ?? createLogger({ level: 'warn' });
  const sources: string[] = ['默认值'];

  let configPath: string | null = null;
  let fileData: Record<string, unknown> = {};
  if (options.configPath) {
    const explicit = expandHome(options.configPath);
    if (!existsSync(explicit)) {
      throw new ForgeError('CONFIG_INVALID', `配置文件不存在: ${explicit}`);
    }
    configPath = explicit;
  } else {
    configPath = candidateConfigPaths(cwd, env, { skipGlobal: options.skipGlobal }).find((candidate) => existsSync(candidate)) ?? null;
  }

  if (configPath) {
    fileData = readConfigFile(configPath, logger);
    sources.push(`配置文件 ${configPath}`);
  }

  // `forgex connect` / `/key` 把 Key 写进 0600 的 ~/.forgex/credentials.json。
  // 这是用户在 ForgeX 内的显式配置，优先于环境变量——否则终端里遗留的旧
  // `export DEEPSEEK_API_KEY=...` 会悄悄盖掉刚配置好的 Key，表现为"配了又失效"。
  const credentialsPath = options.credentialsPath ?? join(homedir(), '.forgex', 'credentials.json');
  const injectedFromCredentials = new Set<string>();
  if (!options.skipCredentials) {
    const credentials = readCredentialsFile(credentialsPath, logger);
    if (Object.keys(credentials).length > 0) {
      env = { ...env, ...credentials };
      for (const name of Object.keys(credentials)) injectedFromCredentials.add(name);
      sources.push(`凭据文件 ${credentialsPath}`);
    }
  }

  const envData = readEnvConfig(env);
  if (Object.keys(envData).length > 0) sources.push('环境变量');

  // 完全没有模型配置、但存在常见 API Key 环境变量时，直接按 Provider 预设补齐：
  // `export DEEPSEEK_API_KEY=...` 后无需再手写配置文件即可运行。
  const detected = detectProviderFromEnv(env, fileData);
  if (detected) sources.push('环境变量（自动识别 Provider）');

  const merged = deepMerge(deepMerge(fileData, detected ?? {}), envData);

  // 命令行 `--mode` 是最高优先级：写在 zod 校验之前。
  // 非法值直接报错而不是"解析失败就退回标准模式"——安全相关配置猜错方向代价太大。
  const modeOverride = resolveModeOverride(options.permissionMode);
  if (modeOverride) {
    const security = merged.security;
    merged.security = { ...(isRecord(security) ? security : {}), mode: modeOverride };
    sources.push('命令行参数（--mode）');
  }

  const parsed = ConfigSchema.safeParse(merged);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new ForgeError('CONFIG_INVALID', `配置校验失败: ${issues}`);
  }
  const value = parsed.data;
  const chatgptAuthPath = options.chatgptAuthPath ?? defaultChatGptAuthPath();
  const usesChatGptPlan = value.model.protocol === 'openai-responses'
    || (value.models?.some((entry) => entry.protocol === 'openai-responses') ?? false);
  const chatgptPlanConfigured = usesChatGptPlan && !options.skipCredentials
    ? hasChatGptPlanCredentialsSync(chatgptAuthPath)
    : false;
  if (chatgptPlanConfigured) sources.push(`Sign in with ChatGPT 凭据 ${chatgptAuthPath}`);

  // API Key：优先 apiKeyEnv 指向的环境变量，其次配置文件 / FORGEX_API_KEY 提供的明文。
  // 这里必须保留第二档：配置声明了 DEEPSEEK_API_KEY、Key 却是从 FORGEX_API_KEY
  // 或凭据文件的其它条目来的情况下，只看 envKeyName 会把已经拿到的 Key 丢掉，
  // 用户看到的就是「填过一次，重启又没了」。
  const envKeyName = value.model.apiKeyEnv;
  const envKeyValue = envKeyName ? env[envKeyName] : undefined;
  const apiKey = envKeyValue ?? value.model.apiKey;
  if (envKeyName && !apiKey) {
    logger.warn('配置引用的 API Key 环境变量为空', { env: envKeyName });
  }

  // 记录 Key 到底来自哪：doctor 用它回答"重启后 Key 还在不在、从哪读的"
  let apiKeySource: ApiKeySource = null;
  if (apiKey) {
    if (envKeyName && envKeyValue) {
      apiKeySource = injectedFromCredentials.has(envKeyName) ? 'credentials' : 'env';
    } else if (injectedFromCredentials.has('FORGEX_API_KEY')) {
      apiKeySource = 'credentials';
    } else if (rawEnv.FORGEX_API_KEY) {
      apiKeySource = 'env';
    } else {
      apiKeySource = 'file';
    }
  }

  const modelConfigured = determineModelConfigured(fileData, env, value);

  const model: ModelConfig = {
    protocol: value.model.protocol,
    ...(value.model.deepseekThinking ? { deepseekThinking: value.model.deepseekThinking } : {}),
    baseUrl: normalizeBaseUrl(value.model.baseUrl),
    model: value.model.model,
    contextWindow: value.model.contextWindow,
    maxOutputTokens: value.model.maxOutputTokens,
    temperature: value.model.temperature,
    timeoutMs: value.model.timeoutMs,
    maxRetries: value.model.maxRetries,
    stream: value.model.stream,
    ...(apiKey ? { apiKey } : {}),
    ...(envKeyName ? { apiKeyEnv: envKeyName } : {}),
    ...(value.model.headers ? { headers: value.model.headers } : {}),
    ...(value.model.promptCacheKey ? { promptCacheKey: value.model.promptCacheKey } : {}),
    ...(value.model.anthropicPromptCaching !== undefined
      ? { anthropicPromptCaching: value.model.anthropicPromptCaching }
      : {}),
    ...(value.model.name ? { name: value.model.name } : {}),
  };

  const models: ConfiguredModel[] = value.models
    ? value.models.map((entry) => {
        const apiKey = entry.apiKeyEnv ? env[entry.apiKeyEnv] : undefined;
        const credentialSource: ModelCredentialSource = apiKey
          ? entry.apiKeyEnv && injectedFromCredentials.has(entry.apiKeyEnv) ? 'credentials' : 'env'
          : entry.protocol === 'openai-responses' && chatgptPlanConfigured ? 'credentials' : null;
        const modelConfig: ModelConfig = {
          protocol: entry.protocol,
          baseUrl: normalizeBaseUrl(entry.baseUrl),
          model: entry.model,
          ...(entry.apiKeyEnv ? { apiKeyEnv: entry.apiKeyEnv } : {}),
          contextWindow: entry.contextWindow,
          maxOutputTokens: entry.maxOutputTokens,
          temperature: entry.temperature,
          timeoutMs: entry.timeoutMs,
          maxRetries: entry.maxRetries,
          stream: entry.stream,
          ...(entry.promptCacheKey ? { promptCacheKey: entry.promptCacheKey } : {}),
          ...(entry.anthropicPromptCaching !== undefined
            ? { anthropicPromptCaching: entry.anthropicPromptCaching }
            : {}),
          ...(apiKey ? { apiKey } : {}),
          ...(entry.name ? { name: entry.name } : {}),
        };
        return {
          id: entry.id,
          protocol: entry.protocol,
          config: modelConfig,
          capabilities: [...entry.capabilities],
          costTier: entry.costTier,
          speedTier: entry.speedTier,
          credentialSource,
          available: entry.protocol === 'openai-responses'
            ? chatgptPlanConfigured
            : entry.id === 'legacy-default' || Boolean(apiKey),
        };
      })
    : [{
        id: 'legacy-default',
        protocol: model.protocol ?? 'openai-compatible',
        config: model,
        capabilities: ['chat'],
        costTier: 3,
        speedTier: 3,
        credentialSource: value.model.protocol === 'openai-responses' && chatgptPlanConfigured
          ? 'credentials'
          : apiKeySource,
        // Keyless local OpenAI-compatible endpoints remain available; native
        // Anthropic requires a configured credential before routing can use it.
        available: model.protocol === 'openai-responses'
          ? chatgptPlanConfigured
          : (model.protocol ?? 'openai-compatible') === 'openai-compatible' || Boolean(apiKey),
      }];
  const modelRoles: Partial<Record<ModelRole, string>> = { ...value.modelRoles };
  modelRoles.default ??= models[0]?.id;

  const workspaceRoots = value.security.workspaceRoots.map((root) => resolveFrom(cwd, root));
  const writableRoots = (value.security.writableRoots ?? value.security.workspaceRoots).map((root) =>
    resolveFrom(cwd, root),
  );
  const auditLogPath = resolveFrom(cwd, value.security.auditLogPath ?? join('.forgex', 'audit.jsonl'));
  const dbPath = resolveEventLogPath(cwd, value.session.dbPath);

  // v0.2.0：解析 remoteHosts（privateKeyPath 统一为绝对路径）
  const remoteHosts: RemoteHostConfig[] = value.security.remoteHosts.map((host) => ({
    ...host,
    privateKeyPath: resolveFrom(cwd, host.privateKeyPath),
  }));

  return {
    config: {
      model,
      models,
      modelRoles,
      security: {
        mode: value.security.mode,
        windowsSandboxBackend: value.security.windowsSandboxBackend,
        toolPolicies: value.security.toolPolicies,
        workspaceRoots,
        writableRoots,
        requireApprovalForWrite: value.security.requireApprovalForWrite,
        requireApprovalForExecute: value.security.requireApprovalForExecute,
        commandTimeoutMs: value.security.commandTimeoutMs,
        allowedPrograms: value.security.allowedPrograms,
        approvalTimeoutMs: value.security.approvalTimeoutMs,
        auditLogPath,
        remoteHosts,
      },
      session: { dbPath },
      agent: {
        ...(value.agent.maxIterations !== undefined ? { maxIterations: value.agent.maxIterations } : {}),
        autoRepositoryContext: value.agent.autoRepositoryContext,
        maxConcurrency: value.agent.maxConcurrency,
        subagentMaxConcurrency: value.agent.subagentMaxConcurrency,
        taskBudget: value.agent.taskBudget,
      },
      advisor: value.advisor,
      memory: {
        enabled: value.memory.enabled,
        path: resolveFrom(cwd, value.memory.path ?? join('.forgex', 'memory.jsonl')),
        autoRecall: value.memory.autoRecall,
        autoSave: value.memory.autoSave,
      },
      worktree: { root: resolveWorktreeRoot(value.worktree.root, cwd, env) },
      verification: value.verification,
      tools: {
        languageServers: value.tools.languageServers,
        codeExecution: value.tools.codeExecution,
        debugAdapters: value.tools.debugAdapters,
        browserAutomation: value.tools.browserAutomation,
      },
      mcp: {
        servers: value.mcp.servers.map((server) => ({
          ...server,
          ...(server.cwd ? { cwd: resolveFrom(cwd, server.cwd) } : {}),
        })),
      },
    },
    configPath,
    sources,
    modelConfigured,
    apiKeySource,
    credentialsPath,
    chatgptAuthPath,
  };
}

/* ------------------------------------------------------------------ */
/* 内部辅助                                                            */
/* ------------------------------------------------------------------ */

function readConfigFile(path: string, logger: Logger): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    throw new ForgeError('CONFIG_INVALID', `无法读取配置文件: ${path}`, { cause: err });
  }
  // 去掉 UTF-8 BOM，Windows 编辑器常见
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  try {
    const data = JSON.parse(raw) as unknown;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('根节点必须是对象');
    }
    return data as Record<string, unknown>;
  } catch (err) {
    logger.error('配置文件不是合法 JSON', { path, error: err instanceof Error ? err.message : String(err) });
    throw new ForgeError('CONFIG_INVALID', `配置文件不是合法 JSON: ${path}`);
  }
}

/** 读取凭据文件（`{ "keys": { "DEEPSEEK_API_KEY": "..." } }`，也兼容扁平结构） */
function readCredentialsFile(path: string, logger: Logger): Record<string, string> {
  if (!existsSync(path)) return {};
  try {
    const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const container = (typeof parsed.keys === 'object' && parsed.keys !== null ? parsed.keys : parsed) as Record<
      string,
      unknown
    >;
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(container)) {
      if (typeof value === 'string' && value.trim().length > 0) out[name] = value.trim();
    }
    return out;
  } catch (err) {
    // 凭据文件坏掉不该阻断启动：当作不存在，用户仍可用环境变量
    logger.warn('凭据文件解析失败，已忽略', { path, error: err instanceof Error ? err.message : String(err) });
    return {};
  }
}

function readEnvConfig(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const model: Record<string, unknown> = {};
  const security: Record<string, unknown> = {};
  const session: Record<string, unknown> = {};
  const agent: Record<string, unknown> = {};

  if (env.FORGEX_BASE_URL) model.baseUrl = env.FORGEX_BASE_URL;
  if (env.FORGEX_API_KEY) model.apiKey = env.FORGEX_API_KEY;
  if (env.FORGEX_API_KEY_ENV) model.apiKeyEnv = env.FORGEX_API_KEY_ENV;
  if (env.FORGEX_MODEL) model.model = env.FORGEX_MODEL;
  const contextWindow = numberEnv(env.FORGEX_CONTEXT_WINDOW);
  if (contextWindow !== undefined) model.contextWindow = contextWindow;
  const maxOutputTokens = numberEnv(env.FORGEX_MAX_OUTPUT_TOKENS);
  if (maxOutputTokens !== undefined) model.maxOutputTokens = maxOutputTokens;
  const temperature = numberEnv(env.FORGEX_TEMPERATURE);
  if (temperature !== undefined) model.temperature = temperature;
  const timeoutMs = numberEnv(env.FORGEX_TIMEOUT_MS);
  if (timeoutMs !== undefined) model.timeoutMs = timeoutMs;
  const maxRetries = numberEnv(env.FORGEX_MAX_RETRIES);
  if (maxRetries !== undefined) model.maxRetries = maxRetries;
  if (env.FORGEX_STREAM !== undefined) model.stream = env.FORGEX_STREAM !== '0' && env.FORGEX_STREAM !== 'false';

  if (env.FORGEX_PERMISSION_MODE) security.mode = env.FORGEX_PERMISSION_MODE;
  if (env.FORGEX_WINDOWS_SANDBOX_BACKEND) security.windowsSandboxBackend = env.FORGEX_WINDOWS_SANDBOX_BACKEND;
  if (env.FORGEX_WORKSPACE) security.workspaceRoots = [env.FORGEX_WORKSPACE];
  if (env.FORGEX_ALLOWED_PROGRAMS) {
    security.allowedPrograms = env.FORGEX_ALLOWED_PROGRAMS.split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  const commandTimeout = numberEnv(env.FORGEX_COMMAND_TIMEOUT_MS);
  if (commandTimeout !== undefined) security.commandTimeoutMs = commandTimeout;
  if (env.FORGEX_AUDIT_LOG) security.auditLogPath = env.FORGEX_AUDIT_LOG;

  if (env.FORGEX_DB_PATH) session.dbPath = env.FORGEX_DB_PATH;
  const maxIterations = numberEnv(env.FORGEX_MAX_ITERATIONS);
  if (maxIterations !== undefined) agent.maxIterations = maxIterations;

  const out: Record<string, unknown> = {};
  if (Object.keys(model).length > 0) out.model = model;
  if (Object.keys(security).length > 0) out.security = security;
  if (Object.keys(session).length > 0) out.session = session;
  if (Object.keys(agent).length > 0) out.agent = agent;
  return out;
}

/**
 * 无显式模型配置时，按 API Key 环境变量推断 Provider。
 *
 * 只在「配置文件和环境变量都没有给出 baseUrl / model / key」时生效，
 * 命中后沿用 Provider 预设的 baseUrl、模型名与上下文预算，
 * 让 `export DEEPSEEK_API_KEY=... && forgex` 这种最小配置可以直接跑起来。
 */
function detectProviderFromEnv(
  env: NodeJS.ProcessEnv,
  fileData: Record<string, unknown>,
): Record<string, unknown> | null {
  // 任一显式配置存在，就尊重用户的选择，不做猜测
  if (env.FORGEX_BASE_URL || env.FORGEX_MODEL || env.FORGEX_API_KEY || env.FORGEX_API_KEY_ENV) {
    return null;
  }
  const fileModel = fileData.model;
  if (isRecord(fileModel)) {
    if (typeof fileModel.baseUrl === 'string' || typeof fileModel.model === 'string') return null;
    if (typeof fileModel.apiKey === 'string' || typeof fileModel.apiKeyEnv === 'string') return null;
  }

  for (const preset of Object.values(PROVIDERS)) {
    // FORGEX_API_KEY 属于显式配置，已在上面返回
    if (preset.apiKeyEnv === 'FORGEX_API_KEY') continue;
    const key = env[preset.apiKeyEnv];
    if (!key || key.trim() === '') continue;
    return {
      model: {
        baseUrl: preset.defaultBaseUrl,
        model: preset.defaultModel,
        apiKeyEnv: preset.apiKeyEnv,
        contextWindow: preset.contextWindow,
        maxOutputTokens: preset.maxOutputTokens,
      },
    };
  }
  return null;
}

/** 判断模型是否被显式配置（而不是落到默认占位值） */
function determineModelConfigured(
  fileData: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  parsed: z.output<typeof ConfigSchema>,
): boolean {
  if (env.FORGEX_BASE_URL || env.FORGEX_MODEL) return true;
  if (Array.isArray(fileData.models) && fileData.models.length > 0) return true;
  const model = fileData.model;
  if (model && typeof model === 'object') {
    const record = model as Record<string, unknown>;
    if (
      typeof record.baseUrl === 'string'
      || typeof record.model === 'string'
      || record.protocol === 'anthropic-messages'
    ) return true;
  }
  // 配置了自定义端口或模型名（非默认占位值）也视为已配置
  return parsed.model.protocol !== 'openai-compatible'
    || parsed.model.baseUrl !== DEFAULT_BASE_URL
    || parsed.model.model !== DEFAULT_MODEL;
}

function numberEnv(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * 解析命令行 `--mode`。
 *
 * - 未传 → `null`，表示不覆盖；
 * - 传了但不认识 → 抛 CONFIG_INVALID，并回显可选值，避免用户以为已经切到某个模式。
 */
function resolveModeOverride(raw: string | undefined): PermissionMode | null {
  if (raw === undefined) return null;
  const mode = parsePermissionMode(raw);
  if (!mode) {
    throw new ForgeError('CONFIG_INVALID', `--mode 取值非法: ${raw}（可选：${permissionModeList()}）`);
  }
  return mode;
}

/** 一层深合并（配置结构固定为两级，足够使用） */
function deepMerge(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const current = out[key];
    if (isRecord(current) && isRecord(value)) {
      out[key] = { ...current, ...value };
    } else {
      out[key] = value;
    }
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveFrom(cwd: string, target: string): string {
  const expanded = expandHome(target);
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

function resolveEventLogPath(cwd: string, target: string): string {
  const resolved = resolveFrom(cwd, target);
  return resolved.toLowerCase().endsWith('.db') ? `${resolved.slice(0, -3)}.jsonl` : resolved;
}

/**
 * worktree 根目录优先级：`FORGEX_WORKTREE_ROOT` 环境变量 > 配置 `worktree.root` > `~/.forgex/worktrees`。
 * 无论哪种来源都解析成绝对路径——清理时要靠它做"路径确实在 ForgeX 管理范围内"的判定。
 */
function resolveWorktreeRoot(configured: string | undefined, cwd: string, env: NodeJS.ProcessEnv): string {
  const fromEnv = env.FORGEX_WORKTREE_ROOT?.trim();
  if (fromEnv) return resolveFrom(cwd, fromEnv);
  if (configured?.trim()) return resolveFrom(cwd, configured);
  return join(homedir(), '.forgex', 'worktrees');
}

function expandHome(target: string): string {
  if (target === '~') return homedir();
  if (target.startsWith('~/') || target.startsWith('~\\')) return join(homedir(), target.slice(2));
  return target;
}

/** 去掉 baseUrl 末尾多余的斜杠（Provider 内部会拼接 /chat/completions） */
function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}
