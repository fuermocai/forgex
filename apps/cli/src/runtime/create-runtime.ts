/**
 * 运行时装配（Composition Root）。
 *
 * 只在这里创建全局协作者，其余模块一律通过构造参数注入：
 *  - 便于测试替换（假模型、临时数据库）；
 *  - 避免隐式单例导致权限配置被绕过；
 *  - 审计、审批、策略三者的依赖方向保持单向。
 */
import type { Logger, RemoteHostConfig } from '@forgex/shared';
import { createLogger } from '@forgex/shared';
import { createProvider, ModelRouter, RoutedModelProvider, type ModelProvider } from '@forgex/models';
import {
  ApprovalManager,
  AuditLogger,
  WorkspaceGuard,
  createDefaultPolicySettings,
  type ApprovalHandler,
} from '@forgex/security';
import { BrowserSessionManager, CodeExecutionSessionManager, DapSessionManager, ToolRegistry, createBuiltinTools } from '@forgex/tools';
import { Advisor, Agent, BackgroundTaskManager, EvidenceStore, MemoryManager, SessionStore, ToolDispatcher, createProgressGuardPolicy, type AdvisorStage, type ForgeExtension, type LoopPolicy } from '@forgex/core';
export { createProgressGuardPolicy };
import { createIsolatedCommandExecutor } from './isolated-command.js';
import { isWindowsSrtBackend } from './sandbox-backend.js';
import type { LoadedConfig, ResolvedConfig } from '../config/load-config.js';
import { SubagentManager } from './subagent-manager.js';
import { McpRuntime } from './mcp-runtime.js';
import { createChatGptAccessTokenProvider } from './chatgpt-auth.js';
import { dirname, join } from 'node:path';
import { createLoadSkillTool, discoverSkills } from '@forgex/core';
import { createSkillSearchRoots } from './skill-roots.js';

export interface CreateRuntimeOptions {
  cwd: string;
  loaded: LoadedConfig;
  /** 人工审批回调；不传表示非交互环境（所有审批自动拒绝） */
  approvalHandler?: ApprovalHandler;
  logger?: Logger;
  /** 恢复指定会话 */
  sessionId?: string;
  /** Create a session record only when the Agent handles its first message. */
  deferSessionCreation?: boolean;
  extensions?: ReadonlyArray<ForgeExtension>;
  /**
   * 宿主应用（如桌面端 SSH 面板）注入的额外授权主机。
   *
   * 与配置文件里的 security.remoteHosts 合并后作为本次运行时的 ssh_inspect
   * 白名单：只影响本进程内存，绝不写回配置文件。指纹未信任、缺少私钥路径的
   * 主机不应出现在这里——是否可连接仍由 SshGuard 在执行前二次校验。
   */
  remoteHosts?: readonly RemoteHostConfig[];
  /**
   * 工作区模式。'remote' 用于"远端项目"：项目代码在远端主机上，cwd 只是本地占位目录。
   *
   * 该模式下不注册本地文件/命令/Git 工具，只保留 ssh_* 与联网、记忆等通用工具，
   * 避免模型把占位目录当成真实项目，或在没有项目内容的地方产生本地副作用。
   */
  workspaceMode?: 'local' | 'remote';
  /** 追加到系统提示词末尾的宿主说明（例如远端项目绑定了哪台主机、哪个目录） */
  systemPromptSuffix?: string;
  /** 常驻挂载在主 Agent 底层 AgentLoop 上的可插拔执行策略 */
  loopPolicies?: ReadonlyArray<LoopPolicy>;
}

export interface ForgeRuntime {
  agent: Agent;
  /**
   * 质量门禁用调度器：只注册 run_command，且该实例允许在 yolo 下走非沙箱执行器。
   * 门禁运行的是项目 package.json 里的脚本（确定性、非模型生成），与模型任意命令
   * 的可信级别不同；Windows SRT 严格沙箱会拒绝回环网络、WMI 与临时目录写入，
   * 使 `pnpm test` 必然失败。策略、审批、审计链路保持不变，模型侧 run_command
   * 仍强制 OS 沙箱（两个注册表互不相通，模型无法调用这个实例）。
   */
  gateDispatcher: ToolDispatcher;
  /** 直连模型的 provider（TaskPlanGenerator 用它纯 JSON 生成计划，不经过 AgentLoop/ToolDispatcher） */
  provider: ModelProvider;
  /** Creates a model adapter with runtime-owned authentication dependencies. */
  createProvider(modelConfig: ResolvedConfig['model']): ModelProvider;
  /** Role aware provider router used by the primary Agent. */
  modelRouter: ModelRouter;
  /** Process-local worker control surface for the local Agent Hub. */
  workers: SubagentManager;
  /** 后台任务管理器（run_command 的后台执行与 background_* 工具共用） */
  backgroundTasks: BackgroundTaskManager;
  /** Undefined when project memory is disabled; disabled storage paths are never opened. */
  memory?: MemoryManager;
  store: SessionStore;
  approvals: ApprovalManager;
  audit: AuditLogger;
  config: ResolvedConfig;
  /** 实际生效的策略配置（TUI 运行时切换计划模式会改 mode） */
  settings: ReturnType<typeof createDefaultPolicySettings>;
  /** 实际读取的配置文件路径；未找到为 null（TUI 切换模型时用于持久化） */
  configPath: string | null;
  logger: Logger;
  /** Explicitly starts configured MCP stdio servers and registers their tools. */
  connectMcp(): Promise<void>;
  close(): Promise<void>;
}

export function createRuntime(options: CreateRuntimeOptions): ForgeRuntime {
  const { loaded, cwd } = options;
  const config = loaded.config;
  const logger = options.logger ?? createLogger({ level: 'error' });

  const settings = createDefaultPolicySettings({
    workspaceRoots: config.security.workspaceRoots,
    writableRoots: config.security.writableRoots,
    mode: config.security.mode,
    toolPolicies: config.security.toolPolicies,
    commandTimeoutMs: config.security.commandTimeoutMs,
    auditLogPath: config.security.auditLogPath,
    // v0.2.0：SSH 远程授权主机从配置透传到策略；
    // 宿主应用注入的主机（桌面 SSH 面板）在此合并。
    // 远端项目模式下，注入条目优先：项目绑定的目录才是该会话的授权边界，
    // 不能被配置文件里的同名主机（remoteRoot 不同）覆盖。
    remoteHosts: mergeRemoteHosts(
      config.security.remoteHosts,
      options.remoteHosts ?? [],
      options.workspaceMode === 'remote',
    ),
  });

  const workspace = new WorkspaceGuard({
    roots: settings.workspaceRoots,
    writableRoots: settings.writableRoots,
    protectedPaths: settings.protectedPaths,
  });
  const workspaceCwd = settings.workspaceRoots[0] ?? cwd;
  const executeIsolated = createIsolatedCommandExecutor(
    workspaceCwd,
    settings.protectedPaths,
    config.security.windowsSandboxBackend,
  );

  // 主 JSONL 事件流同时保存会话与审计事件。
  const store = new SessionStore(config.session.dbPath);
  const evidenceStore = new EvidenceStore(`${config.session.dbPath}.evidence.jsonl`);
  const audit = new AuditLogger({
    sinks: [store],
    logger,
  });

  const approvals = new ApprovalManager({
    ...(options.approvalHandler ? { handler: options.approvalHandler } : {}),
    timeoutMs: config.security.approvalTimeoutMs,
    logger,
  });

  const chatgptTokenProvider = createChatGptAccessTokenProvider(loaded.chatgptAuthPath);
  const createConfiguredProvider = (modelConfig: typeof config.model): ModelProvider => createProvider(modelConfig, {
    logger,
    ...(modelConfig.protocol === 'openai-responses' ? { getAccessToken: chatgptTokenProvider } : {}),
  });
  const provider = createConfiguredProvider(config.model);
  const modelRouter = new ModelRouter();
  for (const model of config.models) {
    modelRouter.register({
      id: model.id,
      provider: createConfiguredProvider(model.config),
      capabilities: model.capabilities,
      tier: model.speedTier,
      speedTier: model.speedTier,
      costTier: model.costTier,
      contextWindow: model.config.contextWindow,
      available: model.available,
    });
  }
  const routedProvider = new RoutedModelProvider(modelRouter, config.modelRoles);
  const advisorDescriptor = config.advisor.modelId
    ? modelRouter.getModel(config.advisor.modelId)
    : undefined;
  const reasoningModelId = config.modelRoles.reasoning
    ?? config.models.find((model) => model.available && model.capabilities.includes('reasoning'))?.id;
  let advisorProvider: ModelProvider = provider;
  if (advisorDescriptor?.available !== false && advisorDescriptor) {
    advisorProvider = advisorDescriptor.provider;
  } else if (!config.advisor.modelId && reasoningModelId) {
    const routedAdvisor = new RoutedModelProvider(modelRouter, { ...config.modelRoles, reasoning: reasoningModelId });
    routedAdvisor.setModelRole('reasoning');
    advisorProvider = routedAdvisor;
  }
  const advisor = new Advisor({
    provider: advisorProvider,
    enabled: config.advisor.enabled,
    stages: config.advisor.stages as AdvisorStage[],
    timeoutMs: config.advisor.timeoutMs,
    maxChecksPerTurn: config.advisor.maxChecksPerTurn,
    maxInterventionsPerTurn: config.advisor.maxInterventionsPerTurn,
  });
  const memory = config.memory.enabled ? new MemoryManager({ dbPath: config.memory.path }) : undefined;
  const codeExecution = config.tools.codeExecution.enabled
    ? {
        nodeCommand: config.tools.codeExecution.nodeCommand,
        pythonCommand: config.tools.codeExecution.pythonCommand,
        timeoutMs: config.tools.codeExecution.timeoutMs,
        maxOutputBytes: config.tools.codeExecution.maxOutputBytes,
      }
    : undefined;
  const codeSessions = codeExecution ? new CodeExecutionSessionManager(codeExecution) : undefined;
  const dapSessions = config.tools.debugAdapters.length > 0 ? new DapSessionManager() : undefined;
  const browserConfig = config.tools.browserAutomation.enabled && config.tools.browserAutomation.command
    ? {
        command: config.tools.browserAutomation.command,
        args: config.tools.browserAutomation.args,
        allowedHosts: config.tools.browserAutomation.allowedHosts,
        timeoutMs: config.tools.browserAutomation.timeoutMs,
      }
    : undefined;
  const browserSessions = browserConfig ? new BrowserSessionManager() : undefined;
  let agent: Agent;
  // 后台任务：日志与任务记录与会话库同目录，避免污染工作区；
  // onEvent 通过闭包转发到 Agent 的 EventBus（Agent 在本函数末尾才创建）。
  const backgroundTasks = new BackgroundTaskManager({
    outputDir: join(dirname(config.session.dbPath), 'background'),
    onEvent: (event) => agent?.events.emit(event),
    logger,
  });
  const subagents = new SubagentManager({
    config,
    settings,
    getProvider: () => agent.currentProvider,
    approvals,
    audit,
    store,
    logger,
    onEvent: (event) => agent.events.emit(event),
    ...(options.extensions ? { extensions: options.extensions } : {}),
    createIsolatedExecutor: (root, protectedPaths) =>
      createIsolatedCommandExecutor(root, protectedPaths, config.security.windowsSandboxBackend),
  });
  const subagentDelegationEnabled = !isWindowsSrtBackend(process.platform, config.security.windowsSandboxBackend);
  // v0.2.0：根据 PolicySettings.remoteHosts 条件注册 ssh_inspect
  const registry = new ToolRegistry(createBuiltinTools({
    remoteHosts: settings.remoteHosts,
    workspaceMode: options.workspaceMode ?? 'local',
    languageServers: config.tools.languageServers,
    ...(codeExecution && codeSessions ? { codeExecution, codeSessionManager: codeSessions } : {}),
    ...(dapSessions ? { debugAdapters: config.tools.debugAdapters, dapSessionManager: dapSessions } : {}),
    ...(browserConfig && browserSessions ? { browserAutomation: browserConfig, browserSessionManager: browserSessions } : {}),
    ...(subagentDelegationEnabled ? { delegateTask: subagents.execute } : {}),
    ...(memory ? { memoryTools: memory } : {}),
    runCommand: { executeIsolated },
    backgroundTasks,
  }));
  const discoveredSkills = discoverSkills(createSkillSearchRoots(workspaceCwd, { workspaceMode: options.workspaceMode }));
  for (const warning of discoveredSkills.warnings) logger.warn('忽略无效 Skill', { warning });
  if (discoveredSkills.skills.length > 0) registry.register(createLoadSkillTool(discoveredSkills.skills));
  const mcp = new McpRuntime(registry, config.mcp.servers);

  // 工具的默认 cwd 必须是授权工作区根目录，而不是进程 cwd：
  // 否则用户在仓库外部启动 CLI 时，所有相对路径都会被判定为越界。
  agent = new Agent({
    provider: routedProvider,
    registry,
    settings,
    workspace,
    approvals,
    audit,
    store,
    advisor,
    evidenceStore,
    ...(memory ? { memory: { manager: memory, autoRecall: config.memory.autoRecall, autoSave: config.memory.autoSave } } : {}),
    autoRepositoryContext: config.agent.autoRepositoryContext,
    cwd: workspaceCwd,
    ...(config.agent.maxIterations !== undefined ? { maxIterations: config.agent.maxIterations } : {}),
    maxConcurrency: config.agent.maxConcurrency,
    ...(config.agent.taskBudget ? { defaultTaskBudget: config.agent.taskBudget } : {}),
    backgroundTasks,
    logger,
    ...(options.systemPromptSuffix ? { systemPromptSuffix: options.systemPromptSuffix } : {}),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options.deferSessionCreation ? { deferSessionCreation: true } : {}),
    ...(options.extensions ? { extensions: options.extensions } : {}),
    ...(options.loopPolicies ? { loopPolicies: options.loopPolicies } : {}),
  });

  // 上一次运行时可能留下未结束的后台任务：无法确认副作用，一律标记为 unknown，
  // 并在事件流里给出提示，避免模型误以为任务已完成或直接重试。
  const restoredUnknown = backgroundTasks.restore().filter((task) => task.status === 'unknown');
  if (restoredUnknown.length > 0) {
    agent.events.emit({
      type: 'notice',
      level: 'warn',
      message: `发现 ${restoredUnknown.length} 个上次运行时未结束的后台任务（结果未知），请先用 background_list / background_output 核对：${restoredUnknown.map((task) => task.id).join(', ')}`,
      ts: Date.now(),
    });
  }

  // 质量门禁专用调度器（见 ForgeRuntime.gateDispatcher 注释）：独立注册表，
  // 模型看不到也调不到；策略判定、审批与审计复用同一批协作者。
  const gateRegistry = new ToolRegistry(
    createBuiltinTools({ runCommand: { allowUnisolatedExecution: true } }),
  );
  const gateDispatcher = new ToolDispatcher({
    registry: gateRegistry,
    settings,
    workspace,
    approvals,
    audit,
    events: agent.events,
    cwd: workspaceCwd,
    logger,
  });

  return {
    agent,
    gateDispatcher,
    provider,
    createProvider: createConfiguredProvider,
    modelRouter,
    workers: subagents,
    backgroundTasks,
    ...(memory ? { memory } : {}),
    store,
    approvals,
    audit,
    config,
    settings,
    configPath: loaded.configPath,
    logger,
    connectMcp: () => mcp.connect(),
    close: async () => {
      const mcpClose = await mcp.close();
      if (mcpClose.failed.length > 0) {
        // 关闭失败不阻断退出，但要留下可追的告警（09·P3）
        logger.warn('MCP 服务未正常关闭', {
          failed: mcpClose.failed.map((item) => `${item.serverId}: ${item.message}`).join('; '),
        });
      }
      await backgroundTasks.close();
      await subagents.close();
      memory?.close();
      codeSessions?.closeAll();
      if (dapSessions) void dapSessions.closeAll();
      if (browserSessions) void browserSessions.closeAll();
      store.close();
      evidenceStore.close();
    },
  };
}

/**
 * 合并 SSH 授权主机：默认配置文件条目优先；`injectedPriority` 为 true 时
 * 注入条目优先（远端项目模式：项目绑定目录必须覆盖配置里的同名主机）。
 *
 * 去重键不含私钥路径：同一台机器同一账号只应有一条授权，避免模型看到
 * 两台"同名主机"却在指纹校验阶段得到不一致的行为。
 */
function mergeRemoteHosts(
  configured: readonly RemoteHostConfig[],
  injected: readonly RemoteHostConfig[],
  injectedPriority = false,
): RemoteHostConfig[] {
  const keyOf = (host: RemoteHostConfig) =>
    `${host.host.toLowerCase()}|${host.port ?? 22}|${host.username.toLowerCase()}`;
  const first = injectedPriority ? injected : configured;
  const second = injectedPriority ? configured : injected;
  const seen = new Set<string>();
  const merged: RemoteHostConfig[] = [];
  for (const host of first) {
    const key = keyOf(host);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(host);
  }
  for (const host of second) {
    const key = keyOf(host);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(host);
  }
  return merged;
}
