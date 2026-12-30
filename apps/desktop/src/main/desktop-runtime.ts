import { createHash, randomUUID } from 'node:crypto';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { createProgressGuardPolicy, createRuntime, type CreateRuntimeOptions, type ForgeRuntime } from '../../../cli/src/runtime/create-runtime.js';
import { runCommand } from '../../../cli/src/commands/run.js';
import type { ParsedArgs } from '../../../cli/src/args.js';
import { loadConfig } from '../../../cli/src/config/load-config.js';
import { VERSION } from '../../../cli/src/version.js';
import {
  PROVIDERS,
  PROVIDERS_KEYS,
  defaultConfigPath,
  persistApiKey,
  readExistingConfig,
  saveConnectionConfig,
  testConnectivity,
} from '../../../cli/src/runtime/connect-core.js';
import { redactText } from '../../../../packages/shared/src/utils/redact.js';
import type {
  ConnectModelInput,
  ConnectModelResult,
  DesktopAppState,
  DesktopEvent,
  DesktopTaskDetail,
  DesktopTaskPlan,
  DesktopTaskRunOptions,
  DesktopTaskRunSummary,
  DesktopTaskStep,
  DesktopTaskWorktreeDiff,
  DesktopWorkflowOption,
  DesktopImageAttachment,
  GitSnapshot,
  GitStatusResult,
  PermissionMode,
  ProjectSelection,
  SessionSummary,
} from '../shared/desktop-api.js';
import type { RemoteProjectBinding } from '../shared/desktop-api.js';
import { normalizeRemoteRoot } from '../../../../packages/devops/src/ssh/ssh-remote.js';
import { DesktopApprovalBroker } from './desktop-approval-broker.js';
import { DesktopGitService } from './desktop-git-service.js';
import { DesktopTaskService, toDesktopPlan } from './desktop-task-service.js';
import { RecentProjectStore } from './recent-project-store.js';

import type { RemoteDiagActionDto, SshHostOperation, SshHostProfile, SshHostProfileInput } from '../shared/desktop-api.js';
import type { RemoteHostConfig } from '../../../../packages/shared/src/types/index.js';
import type { DesktopSshService } from './desktop-ssh-service.js';
import type { SshHostStore } from './ssh-host-store.js';

export class DesktopRuntime {
  readonly approvals: DesktopApprovalBroker;
  private readonly git = new DesktopGitService();
  private runtime: ForgeRuntime | null = null;
  private projectPath: string | null = null;
  private workspaceRoot: string | null = null;
  private permissionModeOverride: { projectPath: string | null; mode: PermissionMode } | null = null;
  private authorizedProjectPaths = new Set<string>();
  private activeController: AbortController | null = null;
  private activeRun: Promise<void> | null = null;
  private activeRunKind: 'chat' | 'task' | null = null;
  private activeTaskRunId: string | null = null;
  private activeTaskPlan: DesktopTaskPlan | null = null;
  private pendingTaskPlan: ((decision: 'approve' | 'reject') => void) | null = null;
  private unsubscribeEvents: (() => void) | null = null;
  /** New desktop conversations remain drafts until Agent persists the first turn. */
  private draftSessionId: string | null = null;

  private readonly sshOperations = new Map<string, { hostId: string; controller: AbortController }>();
  private readonly probedFingerprints = new Map<string, { profile: SshHostProfile; fingerprint: string }>();
  /** 远端项目：本地占位目录 → 远端绑定。键是 resolve 后的本地路径。 */
  private readonly remoteProjects = new Map<string, RemoteProjectBinding>();
  /** Agent 运行期间改了主机配置：等本轮结束后再重建运行时应用 */
  private sshHostsDirty = false;
  private closing = false;

  constructor(
    private readonly emit: (event: DesktopEvent) => void,
    private readonly recentProjectStore: RecentProjectStore,
    private readonly sshHosts: SshHostStore,
    private readonly sshService: DesktopSshService,
    /** 远端项目占位目录的父目录（app.getPath('userData')/remote-projects） */
    private readonly remoteProjectsRoot: string,
    /** 未绑定项目的纯聊天工作区（app.getPath('userData')/chat-workspace） */
    private readonly standaloneChatRoot: string,
  ) {
    this.approvals = new DesktopApprovalBroker(emit);
    for (const project of recentProjectStore.list()) {
      this.authorizedProjectPaths.add(resolve(project.path));
      // 只有确实落在占位目录下的记录才恢复为远端项目，避免被改写的历史记录把本地目录当成远端
      if (project.remote && isInside(this.remoteProjectsRoot, project.path)) {
        this.remoteProjects.set(remoteProjectKey(project.path), project.remote);
      }
    }
  }

  listSshHosts() { return this.sshHosts.list(); }

  private requireHost(id: string): SshHostProfile {
    const profile = this.sshHosts.list().find((row) => row.id === id);
    if (!profile) throw new Error('SSH 主机不存在');
    return profile;
  }

  private invalidateHost(id: string): void {
    this.probedFingerprints.delete(id);
    for (const { hostId, controller } of this.sshOperations.values()) {
      if (id === hostId) controller.abort(new Error('主机配置已更新，请重试'));
    }
  }

  async saveSshHost(input: SshHostProfileInput & { id?: string }) {
    const old = input.id ? this.requireHost(input.id) : undefined;
    const sameIdentity = old?.host === input.host && old.port === input.port && old.username === input.username;
    const saved = this.sshHosts.upsert({ ...input, id: old?.id ?? randomUUID(),
      hostKeyFingerprint: sameIdentity ? old.hostKeyFingerprint : null });
    this.invalidateHost(saved.id);
    await this.applySshHostsChange();
    return saved;
  }

  async deleteSshHost(id: string): Promise<void> {
    this.sshHosts.remove(id);
    this.invalidateHost(id);
    await this.applySshHostsChange();
  }

  async trustSshHostKey(id: string, fingerprint: string) {
    const profile = this.requireHost(id);
    const probe = this.probedFingerprints.get(id);
    if (!probe || probe.fingerprint !== fingerprint || probe.profile.host !== profile.host
      || probe.profile.port !== profile.port || probe.profile.username !== profile.username
      || probe.profile.hostKeyFingerprint !== profile.hostKeyFingerprint) throw new Error('请重新探测并核对主机指纹');
    const saved = this.sshHosts.upsert({ ...profile, hostKeyFingerprint: fingerprint });
    this.invalidateHost(id);
    await this.applySshHostsChange();
    return saved;
  }

  /**
   * 把 SSH 面板里"已核对指纹"的主机映射为 Agent 侧授权白名单。
   *
   * 只有 hostKeyFingerprint 已确认的主机能进入这里：注册即等于授权 Agent
   * 对它执行只读诊断。指纹未核对的主机仍可被用户手动测试，但不会交给模型。
   *
   * 打开远端项目时，该项目绑定的主机用项目的远端路径覆盖 remoteRoot：
   * 项目授权边界以用户打开项目时选择的目录为准，而不是主机上的全局默认目录。
   */
  private agentRemoteHosts(binding?: RemoteProjectBinding): RemoteHostConfig[] {
    let profiles: SshHostProfile[];
    try {
      profiles = this.sshHosts.list();
    } catch (err) {
      this.emit({ type: 'notice', level: 'warn', message: `SSH 主机配置读取失败，Agent 暂时无法使用 ssh_inspect：${redactText(err instanceof Error ? err.message : String(err))}` });
      return [];
    }
    const hosts: RemoteHostConfig[] = [];
    for (const profile of profiles) {
      const fingerprint = profile.hostKeyFingerprint;
      if (!fingerprint || !profile.privateKeyPath) continue;
      const remoteRoot = binding && binding.hostId === profile.id ? binding.remoteRoot : profile.remoteRoot;
      hosts.push({
        host: profile.host,
        port: profile.port,
        username: profile.username,
        privateKeyPath: profile.privateKeyPath,
        hostKeyFingerprint: fingerprint,
        // 显示名称作为别名，Agent 可以按用户熟悉的名称指定主机
        aliases: [profile.name],
        // 填写了远端工作目录，才向 Agent 开放该主机上的命令执行与文件读写
        ...(remoteRoot ? { remoteRoot } : {}),
      });
    }
    return hosts;
  }

  /**
   * 主机配置变化后重建运行时，让 ssh_inspect 的白名单立即生效。
   * 运行中不能打断当前回合：标记 dirty，等本轮结束再重建。
   */
  private async applySshHostsChange(): Promise<void> {
    if (this.closing || !this.runtime || !this.projectPath) return;
    if (this.activeRun) {
      this.sshHostsDirty = true;
      return;
    }
    const sessionId = this.runtime.agent.sessionId;
    try {
      await this.startProject(this.projectPath, sessionId);
    } catch (err) {
      this.emit({ type: 'notice', level: 'warn', message: `SSH 主机已保存，但重建会话失败：${redactText(err instanceof Error ? err.message : String(err))}` });
    }
  }

  /** 本轮结束后补做延迟的运行时重建 */
  private refreshSshHostsAfterRun(): void {
    if (!this.sshHostsDirty) return;
    this.sshHostsDirty = false;
    void this.applySshHostsChange();
  }

  probeSshHost(input: SshHostOperation) {
    this.probedFingerprints.delete(input.id);
    return this.runSshOperation(input, async (profile, signal) => {
      const fingerprint = await this.sshService.probeHostKey(profile, signal);
      signal.throwIfAborted();
      this.probedFingerprints.set(profile.id, { profile, fingerprint });
      return { fingerprint };
    });
  }

  testSshHost(input: SshHostOperation) {
    return this.runSshOperation(input, (profile, signal) => this.sshService.testConnection(profile, signal));
  }

  runSshDiagnostic(input: SshHostOperation, action: RemoteDiagActionDto) {
    return this.runSshOperation(input, (profile, signal) => this.sshService.diagnose(profile, action, signal));
  }

  /** 列出远端目录的子目录：让用户从根目录开始自由选择远端项目路径 */
  listRemoteDirectory(input: SshHostOperation & { path: string }) {
    return this.runSshOperation(input, (profile, signal) => this.sshService.listDirectories(profile, input.path, signal));
  }

  cancelSshOperation(id: string): void {
    this.sshOperations.get(id)?.controller.abort(new Error('SSH 操作已取消'));
  }

  private async runSshOperation<T>(input: SshHostOperation, run: (p: SshHostProfile, s: AbortSignal) => Promise<T>): Promise<T> {
    if (this.closing) throw new Error('窗口正在关闭');
    if (this.sshOperations.has(input.operationId)) throw new Error('SSH 操作标识已被使用');
    if (this.sshOperations.size >= 32) throw new Error('SSH 操作过多，请稍后重试');
    const profile = this.requireHost(input.id);
    const controller = new AbortController();
    this.sshOperations.set(input.operationId, { hostId: input.id, controller });
    const timer = setTimeout(() => controller.abort(new Error('SSH 操作超时')), 45_000);
    try {
      const result = await run(profile, controller.signal);
      controller.signal.throwIfAborted();
      return result;
    } catch (err) {
      controller.signal.throwIfAborted();
      throw err;
    } finally {
      clearTimeout(timer);
      this.sshOperations.delete(input.operationId);
    }
  }

  authorizeProjectPath(path: string): void {
    this.authorizedProjectPaths.add(resolve(path));
  }

  /**
   * 把已授权主机的远端目录作为项目打开。
   *
   * 主机必须已完成指纹核对；路径由用户在 SSH 面板里浏览或输入决定，可以是任意
   * 绝对路径（不再要求落在主机默认远端工作目录内）——用户显式选定的这个目录
   * 就是该项目的授权边界，工具只会在它之内读写。模型无法自行扩大这个边界。
   * 本地只创建一个占位目录承载会话与配置；代码读写全部由 ssh_* 工具完成。
   */
  async openRemoteProject(input: { hostId: string; remoteRoot: string }): Promise<ProjectSelection> {
    if (this.closing) throw new Error('窗口正在关闭');
    const profile = this.requireHost(input.hostId);
    if (!profile.hostKeyFingerprint) {
      throw new Error('该主机尚未核对并信任主机指纹，请先在 SSH 面板完成指纹核对与连接测试');
    }
    let remoteRoot: string;
    try {
      remoteRoot = normalizeRemoteRoot(input.remoteRoot.trim());
    } catch {
      throw new Error('远端项目路径必须是绝对路径，例如 /home/pms/searxng，且不能包含 . 或 .. 段');
    }
    if (remoteRoot === '/') {
      throw new Error('请选择一个具体目录作为项目根，而不是远端根目录 /');
    }
    const placeholder = resolve(this.remoteProjectsRoot, `${profile.id}-${remoteProjectDigest(profile.id, remoteRoot)}`);
    await mkdir(placeholder, { recursive: true });
    const binding: RemoteProjectBinding = { hostId: profile.id, hostName: profile.name, remoteRoot };
    const selection: ProjectSelection = {
      path: placeholder,
      name: remoteProjectName(binding),
      remote: binding,
    };
    this.remoteProjects.set(remoteProjectKey(placeholder), binding);
    this.authorizedProjectPaths.add(resolve(placeholder));
    this.recentProjectStore.remember(selection);
    return selection;
  }

  /** 当前项目若是远端项目，返回它的远端绑定 */
  private activeRemoteBinding(): RemoteProjectBinding | null {
    return this.projectPath ? (this.remoteProjects.get(remoteProjectKey(this.projectPath)) ?? null) : null;
  }

  /**
   * 校验远端绑定仍然可用：主机被删除或指纹不再受信任时拒绝，
   * 而不是静默降级成本地项目。项目路径本身已由用户选定并持久化，
   * 主机默认远端目录的变化不再影响它。
   */
  private requireUsableRemoteBinding(binding: RemoteProjectBinding): SshHostProfile {
    const profile = this.sshHosts.list().find((row) => row.id === binding.hostId);
    if (!profile) throw new Error('远端项目绑定的 SSH 主机已被删除，请重新在 SSH 面板中打开该项目');
    if (!profile.hostKeyFingerprint) throw new Error('远端项目绑定的 SSH 主机指纹不再受信任，请重新核对主机指纹后再打开');
    return profile;
  }

  listRecentProjects() {
    return this.recentProjectStore.list();
  }

  getAppState(): DesktopAppState {
    let loaded: ReturnType<typeof loadConfig> | null = null;
    try {
      loaded = loadConfig({ cwd: this.projectPath ?? homedir() });
    } catch {
      // Invalid project-local configuration is reported when the project is opened.
    }
    return {
      version: VERSION,
      modelConfigured: loaded?.modelConfigured ?? false,
      permissionMode: this.runtime?.agent.permissionMode
        ?? (this.permissionModeOverride
          && (!this.permissionModeOverride.projectPath || (this.projectPath && isSamePath(this.permissionModeOverride.projectPath, this.projectPath)))
          ? this.permissionModeOverride.mode
          : loaded?.config.security.mode ?? 'yolo'),
      projectPath: this.projectPath,
      modelConfigPath: loaded?.configPath ?? defaultConfigPath(),
      providers: PROVIDERS_KEYS.map((id) => {
        const provider = PROVIDERS[id]!;
        return { id, name: provider.name, defaultBaseUrl: provider.defaultBaseUrl, defaultModel: provider.defaultModel, apiKeyEnv: provider.apiKeyEnv };
      }),
    };
  }

  setPermissionMode(mode: PermissionMode): PermissionMode {
    if (this.activeRun) throw new Error('Agent 正在运行，请等待或取消当前任务再切换权限模式');
    this.runtime?.agent.setPermissionMode(mode);
    this.permissionModeOverride = { projectPath: this.projectPath, mode };
    return this.runtime?.agent.permissionMode ?? mode;
  }

  async connectModel(input: ConnectModelInput): Promise<ConnectModelResult> {
    const provider = PROVIDERS[input.providerId];
    if (!provider || !PROVIDERS_KEYS.includes(input.providerId)) throw new Error('不支持的模型提供方');
    const baseUrl = input.baseUrl.trim().replace(/\/+$/, '');
    const model = input.model.trim();
    const apiKey = input.apiKey.trim();
    if (!baseUrl || !model || (!apiKey && input.providerId !== 'custom')) throw new Error('API 地址、模型名称和 API Key 都不能为空');
    if (apiKey.length > 4096 || model.length > 200 || baseUrl.length > 2048) throw new Error('模型配置字段超出长度限制');
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new Error('API 地址格式无效');
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new Error('API 地址仅支持 HTTP(S)，且不能在地址中嵌入凭据');
    }

    const connectivity = await testConnectivity({ baseUrl, apiKey, model });
    if (!connectivity.ok) throw new Error(`连接失败：${connectivity.reason}${connectivity.detail ? `（${connectivity.detail}）` : ''}`);

    const envName = provider.apiKeyEnv;
    const configPath = this.runtime?.configPath
      ?? loadConfig({ cwd: this.projectPath ?? homedir() }).configPath
      ?? defaultConfigPath();
    if (apiKey) {
      const persisted = persistApiKey(envName, apiKey);
      if (!persisted.ok) throw new Error(`凭据保存失败：${persisted.hint}`);
      process.env[envName] = apiKey;
    }
    saveConnectionConfig(configPath, readExistingConfig(configPath), {
      baseUrl,
      model,
      envName,
      contextWindow: provider.contextWindow,
      maxOutputTokens: provider.maxOutputTokens,
    });

    if (this.projectPath && this.runtime) {
      const activeSessionId = this.runtime.agent.sessionId;
      await this.startProject(this.projectPath, activeSessionId);
    }
    return { model, latencyMs: connectivity.latencyMs ?? 0 };
  }

  async startProject(projectPath: string, sessionId?: string): Promise<SessionSummary> {
    const absolutePath = await realpath(resolve(projectPath));
    if (!isAbsolute(absolutePath) || !this.authorizedProjectPaths.has(resolve(projectPath))) {
      throw new Error('请先通过项目选择器授权工作区');
    }
    if (!(await stat(absolutePath)).isDirectory()) throw new Error('所选项目路径不是文件夹');

    const binding = this.remoteProjects.get(remoteProjectKey(absolutePath)) ?? null;
    if (binding && !isInside(this.remoteProjectsRoot, absolutePath)) {
      throw new Error('远端项目必须使用桌面端创建的占位目录');
    }
    if (binding) this.requireUsableRemoteBinding(binding);

    const sameProject = this.projectPath !== null && isSamePath(this.projectPath, absolutePath);
    const continuingDraft = sameProject && sessionId !== undefined && sessionId === this.draftSessionId;
    const keepOverride = this.permissionModeOverride
      && (!this.permissionModeOverride.projectPath || (sameProject && isSamePath(this.permissionModeOverride.projectPath, absolutePath)));
    if (!keepOverride) this.permissionModeOverride = null;
    await this.closeRuntime();
    const loaded = loadConfig({ cwd: absolutePath });
    const options: CreateRuntimeOptions = {
      cwd: absolutePath,
      loaded,
      ...(sessionId ? { sessionId } : {}),
      deferSessionCreation: true,
      approvalHandler: this.approvals.handler,
      loopPolicies: [createProgressGuardPolicy({ profile: 'minimal' })],
      // 桌面 SSH 面板里已核对指纹的主机，直接成为 Agent 的 ssh_inspect 白名单
      remoteHosts: this.agentRemoteHosts(binding ?? undefined),
      // 远端项目：本地只是占位目录，不注册本地文件/命令/Git 工具
      ...(binding ? { workspaceMode: 'remote' as const, systemPromptSuffix: remoteProjectSuffix(binding) } : {}),
    };
    const runtime = createRuntime(options);
    try {
      await runtime.connectMcp();
    } catch (error) {
      await runtime.close();
      throw error;
    }
    if (this.permissionModeOverride && (!this.permissionModeOverride.projectPath || isSamePath(this.permissionModeOverride.projectPath, absolutePath))) {
      runtime.agent.setPermissionMode(this.permissionModeOverride.mode);
      this.permissionModeOverride = { projectPath: absolutePath, mode: this.permissionModeOverride.mode };
    }
    const workspaceRoot = runtime.settings.workspaceRoots[0] ?? absolutePath;
    if (sessionId) {
      const session = runtime.store.getSession(sessionId);
      if ((!session && !continuingDraft) || (session && !isSamePath(session.workspace, workspaceRoot))) {
        await runtime.close();
        throw new Error('会话不存在或不属于所选项目');
      }
    }

    this.runtime = runtime;
    this.projectPath = absolutePath;
    this.workspaceRoot = workspaceRoot;
    this.draftSessionId = runtime.store.getSession(runtime.agent.sessionId) ? null : runtime.agent.sessionId;
    this.unsubscribeEvents = runtime.agent.events.on((event) => this.forwardAgentEvent(event));
    const session = runtime.store.getSession(runtime.agent.sessionId);
    this.recentProjectStore.remember(binding
      ? { path: absolutePath, name: remoteProjectName(binding), remote: binding }
      : { path: absolutePath, name: basename(absolutePath) });
    return session ? toSessionSummary(session) : toDraftSessionSummary(runtime.agent.sessionId, workspaceRoot, runtime.provider.config.model);
  }

  async startChatSession(sessionId?: string): Promise<SessionSummary> {
    if (this.activeRun) throw new Error('Agent 正在运行，请等待或取消当前回复再开始新会话');
    await this.closeRuntime();
    const chatRoot = resolve(this.standaloneChatRoot);
    await mkdir(join(chatRoot, '.forgex'), { recursive: true });
    const loaded = loadConfig({ cwd: chatRoot });
    const runtime = createRuntime({
      cwd: chatRoot,
      loaded: {
        ...loaded,
        config: {
          ...loaded.config,
          security: { ...loaded.config.security, workspaceRoots: [chatRoot], writableRoots: [] },
          session: { ...loaded.config.session, dbPath: join(chatRoot, '.forgex', 'events.jsonl') },
          memory: { ...loaded.config.memory, enabled: false, autoRecall: false, autoSave: false },
        },
      },
      ...(sessionId ? { sessionId } : {}),
      deferSessionCreation: true,
      approvalHandler: this.approvals.handler,
      loopPolicies: [createProgressGuardPolicy({ profile: 'minimal' })],
    });
    const workspaceRoot = runtime.settings.workspaceRoots[0] ?? chatRoot;
    if (sessionId) {
      const session = runtime.store.getSession(sessionId);
      if (!session || !isSamePath(session.workspace, workspaceRoot)) {
        await runtime.close();
        throw new Error('聊天会话不存在或不属于纯聊天工作区');
      }
    }
    const session = runtime.store.getSession(runtime.agent.sessionId);

    // Chat has no project tools or MCP connections; its requests also pass an empty tool allowlist.
    this.runtime = runtime;
    this.projectPath = null;
    this.workspaceRoot = workspaceRoot;
    this.draftSessionId = session ? null : runtime.agent.sessionId;
    this.unsubscribeEvents = runtime.agent.events.on((event) => this.forwardAgentEvent(event));
    return session ? toSessionSummary(session) : toDraftSessionSummary(runtime.agent.sessionId, workspaceRoot, runtime.provider.config.model);
  }

  sendMessage(text: string, images: DesktopImageAttachment[] = []): void {
    const runtime = this.requireRuntime();
    const message = text.trim();
    if (!message && images.length === 0) throw new Error('消息不能为空');
    if (this.activeRun) throw new Error('Agent 正在运行，请等待或取消当前任务');

    const controller = new AbortController();
    this.activeController = controller;
    this.activeRunKind = 'chat';
    this.activeRun = runtime.agent
      .run(message, {
        signal: controller.signal,
        // Desktop Chat is a conversation only. Tasks use the task harness below.
        allowedTools: new Set(),
        ...(images.length > 0 ? { images: images.map((image) => ({ ...image })) } : {}),
      })
      .then(() => undefined)
      .catch((error: unknown) => {
        const message = redactText(error instanceof Error ? error.message : String(error));
        this.emit({ type: 'notice', level: 'error', message });
        this.emit({ type: 'turn:end', reason: controller.signal.aborted ? 'aborted' : 'error' });
      })
      .finally(() => {
        this.activeController = null;
        this.activeRun = null;
        this.activeRunKind = null;
        this.refreshSshHostsAfterRun();
      });
  }

  startTask(input: { prompt: string; options?: DesktopTaskRunOptions }): void {
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error('任务描述不能为空');
    if (prompt.length > 100_000) throw new Error('任务描述超出长度限制');
    if (this.activeRun) throw new Error('Agent 正在运行，请等待或取消当前任务');
    if (!this.projectPath || !this.workspaceRoot) throw new Error('任务模式需要先选择一个本机项目');
    if (this.activeRemoteBinding()) {
      throw new Error('远端项目暂不支持任务模式：任务计划、质量门禁与 worktree 都依赖本地工作区和 Git，请改用对话模式配合 ssh_* 工具。');
    }
    const options = input.options ?? {};
    if (options.workflowId && options.workflowId.length > 100) throw new Error('工作流 ID 无效');
    this.launchTaskRun(prompt, options);
  }

  async resumeTask(input: { runId: string; resetBudget?: boolean }): Promise<void> {
    if (this.activeRun) throw new Error('Agent 正在运行，请等待或取消当前任务');
    const detail = await this.taskService().detail(input.runId);
    if (detail.analysis.verdict === 'finished') throw new Error('任务已结束，无需恢复');
    if (detail.analysis.verdict === 'unrecoverable') throw new Error(`任务无法安全恢复：${detail.analysis.message}`);
    if (detail.analysis.reconcileStepIds.length > 0) throw new Error('任务有步骤需要人工核对，请先处理待核对步骤');
    if (input.resetBudget && detail.budgetSnapshotAvailable) throw new Error('该任务已有预算快照，不能重置预算');
    this.launchTaskRun('', {}, input.runId, input.resetBudget === true);
  }

  cancelTask(): void {
    if (this.activeRunKind !== 'task') return;
    this.cancelTurn();
  }

  resolveTaskPlan(decision: 'approve' | 'reject'): void {
    if (!this.pendingTaskPlan) throw new Error('当前没有等待审批的任务计划');
    const resolveDecision = this.pendingTaskPlan;
    this.pendingTaskPlan = null;
    resolveDecision(decision);
  }

  listTasks(): DesktopTaskRunSummary[] {
    // Renderer project transitions can leave a list request in flight after the
    // runtime has already switched to a remote project. An empty list is the
    // correct read-only result because remote projects have no local task store.
    if (this.activeRemoteBinding()) return [];
    return this.taskService().list();
  }

  getTaskDetail(runId: string): Promise<DesktopTaskDetail> {
    return this.taskService().detail(runId);
  }

  reconcileTask(input: { runId: string; stepId: string; decision: 'confirm_done' | 'confirm_retry' | 'block'; note?: string }): Promise<DesktopTaskDetail> {
    if (this.activeTaskRunId === input.runId) throw new Error('任务仍在运行，不能核对当前任务');
    return this.taskService().reconcile(input);
  }

  getTaskDiff(runId: string): Promise<DesktopTaskWorktreeDiff> {
    return this.taskService().diff(runId);
  }

  cleanTaskWorktree(input: { runId: string; force: boolean }): Promise<{ path: string; branch: string; branchDeleted: boolean }> {
    return this.taskService().clean(input);
  }

  listWorkflows(): DesktopWorkflowOption[] {
    if (this.activeRemoteBinding()) return [];
    return this.taskService().workflows();
  }

  cancelTurn(): void {
    this.activeController?.abort(new Error('桌面端取消当前任务'));
    if (this.pendingTaskPlan) {
      const resolveDecision = this.pendingTaskPlan;
      this.pendingTaskPlan = null;
      resolveDecision('reject');
    }
  }

  listSessions(): SessionSummary[] {
    const runtime = this.requireRuntime();
    const workspace = this.workspaceRoot;
    const sessionsWithMessages = new Set(runtime.store.listSessionsWithMessages(Number.MAX_SAFE_INTEGER)
      .filter((session) => session.workspace === workspace)
      .map((session) => session.id));
    const sessions: SessionSummary[] = [];
    const sessionTree = runtime.store.listSessionTree({ limit: Number.MAX_SAFE_INTEGER });
    const appendTree = (node: (typeof sessionTree)[number], visibleDepth: number) => {
      const isVisible = sessionsWithMessages.has(node.session.id);
      if (isVisible) {
        const relation = visibleDepth === 0 && node.relation !== 'root' ? 'orphan' : node.relation;
        sessions.push({ ...toSessionSummary(node.session), relation, depth: visibleDepth });
      }
      for (const child of node.children) appendTree(child, isVisible ? visibleDepth + 1 : visibleDepth);
    };
    for (const root of sessionTree) appendTree(root, 0);
    return sessions;
  }

  getSessionMessages(sessionId: string) {
    const runtime = this.requireRuntime();
    const session = runtime.store.getSession(sessionId);
    if (!session && sessionId === this.draftSessionId) return [];
    if (!session || session.workspace !== this.workspaceRoot) throw new Error('会话不存在或不属于当前项目');
    return runtime.store.getMessages(sessionId)
      .filter((message) => (message.role === 'user' || message.role === 'assistant') && typeof message.content === 'string')
      .map((message) => ({
        role: message.role as 'user' | 'assistant',
        content: message.content!,
        ...(message.role === 'user' && message.images && message.images.length > 0
          ? { images: message.images.map((image) => ({ ...image })) }
          : {}),
      }));
  }

  renameSession(sessionId: string, title: string): void {
    const runtime = this.requireRuntime();
    const session = runtime.store.getSession(sessionId);
    if (!session || session.workspace !== this.workspaceRoot) throw new Error('会话不存在或不属于当前项目');
    const normalizedTitle = title.trim();
    if (!normalizedTitle || normalizedTitle.length > 120) throw new Error('会话名称不能为空，且最多 120 个字符');
    runtime.store.updateSession(sessionId, { title: normalizedTitle });
  }

  deleteSession(sessionId: string): void {
    const runtime = this.requireRuntime();
    const session = runtime.store.getSession(sessionId);
    if (!session || session.workspace !== this.workspaceRoot) throw new Error('会话不存在或不属于当前项目');
    if (runtime.agent.sessionId === sessionId && this.activeRun) throw new Error('当前会话正在运行，请先取消或等待任务结束');
    if (!runtime.store.deleteSession(sessionId)) throw new Error('会话已不存在');
  }

  async getGitStatus(): Promise<GitStatusResult | null> {
    // Git status is a read-only snapshot. Returning null lets an in-flight
    // request settle cleanly if the renderer switches to a remote project.
    const binding = this.activeRemoteBinding();
    if (binding) {
      this.requireUsableRemoteBinding(binding);
      return this.runSshOperation(
        { id: binding.hostId, operationId: randomUUID() },
        (profile, signal) => this.sshService.gitStatus(profile, binding.remoteRoot, signal),
      );
    }
    try {
      return await this.git.status(await this.requireGitWorkspaceRoot());
    } catch (error) {
      // A project can switch while requireGitWorkspaceRoot awaits filesystem
      // validation. In that case the old renderer request is now obsolete.
      if (this.activeRemoteBinding()) return null;
      throw error;
    }
  }

  async getGitDiff(input: { path: string; staged: boolean }): Promise<string> {
    const binding = this.activeRemoteBinding();
    if (binding) {
      this.requireUsableRemoteBinding(binding);
      return this.runSshOperation(
        { id: binding.hostId, operationId: randomUUID() },
        (profile, signal) => this.sshService.gitDiff(profile, binding.remoteRoot, input.path, input.staged, signal),
      );
    }
    return this.git.diff(await this.requireGitWorkspaceRoot(), input.path, input.staged);
  }

  async stageGitFiles(paths: string[]): Promise<void> {
    await this.git.stage(await this.requireGitWorkspaceRoot(), paths);
  }

  async unstageGitFiles(paths: string[]): Promise<void> {
    await this.git.unstage(await this.requireGitWorkspaceRoot(), paths);
  }

  async commitGit(input: { message: string; snapshot: GitSnapshot }): Promise<{ commit: string }> {
    return this.git.commit(await this.requireGitWorkspaceRoot(), input.message, input.snapshot);
  }

  async close(): Promise<void> {
    this.closing = true;
    this.probedFingerprints.clear();
    for (const id of this.sshOperations.keys()) this.cancelSshOperation(id);
    await this.closeRuntime();
  }

  private async closeRuntime(): Promise<void> {
    this.approvals.cancelAll();
    this.cancelTurn();
    await this.activeRun;
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = null;
    const runtime = this.runtime;
    this.runtime = null;
    this.projectPath = null;
    this.workspaceRoot = null;
    this.draftSessionId = null;
    if (runtime) await runtime.close();
  }

  private requireRuntime(): ForgeRuntime {
    if (!this.runtime) throw new Error('请先选择项目并启动会话');
    return this.runtime;
  }

  private taskService(): DesktopTaskService {
    const runtime = this.requireRuntime();
    if (!this.projectPath || !this.workspaceRoot) throw new Error('请先选择本地项目并启动会话');
    if (this.activeRemoteBinding()) {
      throw new Error('远端项目不使用本地任务服务：任务记录、门禁与 worktree 只在本地项目可用，请改用对话模式。');
    }
    return new DesktopTaskService(runtime, this.projectPath, this.workspaceRoot);
  }

  private launchTaskRun(prompt: string, options: DesktopTaskRunOptions, resumeRunId?: string, resetBudget = false): void {
    const runtime = this.requireRuntime();
    const cwd = this.projectPath;
    if (!cwd) throw new Error('请先选择本地项目并启动会话');
    const controller = new AbortController();
    const flags: ParsedArgs['flags'] = { json: true };
    if (resumeRunId) flags.resume = resumeRunId;
    if (resumeRunId && resetBudget) flags['reset-budget'] = true;
    if (options.planOnly) flags.plan = true;
    if (options.workflowId) flags.workflow = options.workflowId;
    if (options.worktree) flags.worktree = true;
    if (options.requirements) flags.requirements = true;
    if (options.repair) flags.repair = true;
    if (options.budget === 'standard' || options.budget === 'extended') flags.budget = options.budget;
    flags.mode = runtime.agent.permissionMode;

    this.activeController = controller;
    this.activeRunKind = 'task';
    this.activeTaskRunId = resumeRunId ?? null;
    this.activeTaskPlan = null;
    this.emit({ type: 'task:started', ...(resumeRunId ? { runId: resumeRunId } : {}) });
    let planRejected = false;

    this.activeRun = runCommand({
      command: 'run',
      positionals: prompt ? [prompt] : [],
      flags,
    }, {
      cwd,
      runtime,
      signal: controller.signal,
      runtimeFactory: (runtimeOptions) => createRuntime({
        ...runtimeOptions,
        approvalHandler: this.approvals.handler,
        // 任务模式会因 worktree 等重建运行时，SSH 白名单必须一起带过去
        remoteHosts: this.agentRemoteHosts(),
      }),
      onPlan: (plan, requirements) => {
        const desktopPlan = toDesktopPlan(plan, requirements);
        this.activeTaskPlan = desktopPlan;
        if (options.planOnly) this.emit({ type: 'task:planned', plan: desktopPlan });
      },
      approvePlan: async (plan, requirements) => {
        const desktopPlan = toDesktopPlan(plan, requirements);
        this.activeTaskPlan = desktopPlan;
        const approved = await new Promise<'approve' | 'reject'>((resolveDecision) => {
          this.pendingTaskPlan = resolveDecision;
          this.emit({ type: 'task:plan', plan: desktopPlan });
        });
        if (approved === 'reject' && !controller.signal.aborted) planRejected = true;
        return approved === 'approve';
      },
      onRunCreated: (runId) => {
        this.activeTaskRunId = runId;
        this.emit({ type: 'task:run-created', runId });
      },
      onFileChanges: (changes) => {
        if (this.activeTaskRunId) this.emit({ type: 'task:file-changes', runId: this.activeTaskRunId, changes });
      },
      onStepResult: (result) => {
        const planned = this.activeTaskPlan?.steps.find((step) => step.stepId === result.step_id);
        const step: DesktopTaskStep = {
          stepId: result.step_id,
          description: planned?.description ?? result.step_id,
          status: result.final_status,
          attempts: result.attemptsUsed,
          verificationPassed: result.verification_result?.passed ?? false,
          ...(result.verification_result?.reason ? { verificationReason: redactText(result.verification_result.reason) } : {}),
          ...(result.execution_result?.failureReason ? { failureReason: redactText(result.execution_result.failureReason) } : {}),
          ...(result.execution_result?.summary ? { summary: redactText(result.execution_result.summary) } : {}),
          requiredTools: planned?.requiredTools ?? [],
          downstreamStepIds: [],
        };
        if (this.activeTaskRunId) this.emit({ type: 'task:step', runId: this.activeTaskRunId, step });
      },
      onHarnessEvent: (event) => this.emit({
        type: 'task:phase',
        phase: event.phase,
        kind: event.kind,
        message: redactText(event.message),
      }),
    }).then(async (exitCode) => {
      const runId = this.activeTaskRunId ?? undefined;
      const detail = runId ? await this.taskService().detail(runId).catch(() => null) : null;
      const status = detail?.run.status ?? (planRejected ? 'rejected' : options.planOnly && exitCode === 0 ? 'planned' : exitCode === 0 ? 'completed' : 'failed');
      const message = detail?.run.finalMessage ?? (planRejected ? '用户拒绝执行计划' : options.planOnly && exitCode === 0 ? '计划已生成，未执行' : status === 'completed' ? '任务完成' : '任务已结束');
      this.emit({ type: 'task:finished', ...(runId ? { runId } : {}), status, message: redactText(message) });
    }).catch((error: unknown) => {
      const message = redactText(error instanceof Error ? error.message : String(error));
      if (!controller.signal.aborted) this.emit({ type: 'notice', level: 'error', message });
      const runId = this.activeTaskRunId ?? undefined;
      const detail = runId ? this.taskService().detail(runId).catch(() => null) : Promise.resolve(null);
      void detail.then((current) => this.emit({
        type: 'task:finished',
        ...(runId ? { runId } : {}),
        status: current?.run.status ?? (planRejected ? 'rejected' : controller.signal.aborted ? 'aborted' : 'failed'),
        message: current?.run.finalMessage ? redactText(current.run.finalMessage) : message,
      }));
    }).finally(() => {
      this.activeController = null;
      this.activeRun = null;
      this.activeRunKind = null;
      this.activeTaskRunId = null;
      this.activeTaskPlan = null;
      this.pendingTaskPlan = null;
      this.refreshSshHostsAfterRun();
    });
  }

  private async requireGitWorkspaceRoot(): Promise<string> {
    const { runtime, projectPath, workspaceRoot } = this;
    if (!runtime || !projectPath || !workspaceRoot) {
      throw new Error('请先选择本地项目并启动会话');
    }
    const binding = this.activeRemoteBinding();
    if (binding) {
      throw new Error(`远端项目没有本地 Git 工作区：请让 Agent 在 ${binding.hostName}:${binding.remoteRoot} 上用 ssh_exec 执行 git 命令。`);
    }
    const root = await realpath(workspaceRoot).catch(() => {
      throw new Error('无法访问当前项目的工作区');
    });
    if (projectPath !== root || this.runtime !== runtime) {
      throw new Error('Git 工作区必须是当前已授权的项目目录');
    }
    return root;
  }

  private forwardAgentEvent(event: Parameters<ForgeRuntime['agent']['events']['on']>[0] extends (value: infer E) => void ? E : never): void {
    if (event.type === 'session:start' && event.sessionId === this.draftSessionId) this.draftSessionId = null;
    // Task progress is forwarded through runCommand's harness callbacks. Do not
    // mix its model/tool output into the chat transcript; keep approval cleanup.
    if (this.activeRunKind === 'task' && event.type !== 'approval:resolved') return;
    switch (event.type) {
      case 'assistant:delta':
      case 'assistant:message':
        this.emit(event.type === 'assistant:delta' ? { type: event.type, text: event.text } : { type: event.type, text: event.text });
        break;
      case 'tool:start':
        this.emit({ type: 'tool:start', callId: event.callId, name: event.name });
        break;
      case 'tool:end':
        this.emit({
          type: 'tool:end',
          callId: event.callId,
          name: event.name,
          ok: event.result.ok,
          summary: redactText(event.result.summary),
          ...(event.result.ok && event.fileChanges?.length ? { fileChanges: event.fileChanges } : {}),
          ...(event.result.error ? { error: redactText(event.result.error.message) } : {}),
          durationMs: event.result.durationMs,
        });
        break;
      case 'approval:required':
        // ApprovalBroker emits the renderer DTO after redacting input and preview.
        // Never forward the raw agent event through the desktop event channel.
        break;
      case 'notice':
        this.emit({ type: 'notice', level: event.level, message: redactText(event.message) });
        break;
      case 'metrics':
        this.emit({ type: 'metrics', totalTokens: event.metrics.totalTokens, totalMs: event.metrics.totalMs, toolCalls: event.metrics.toolCalls });
        break;
      case 'turn:end':
        if (this.activeRunKind !== 'task') this.emit({ type: 'turn:end', reason: event.reason });
        break;
      case 'approval:resolved':
        this.approvals.dismiss(event.id);
        this.emit({ type: 'approval:resolved', id: event.id });
        break;
    }
  }
}

function toSessionSummary(session: { id: string; title: string | null; workspace: string; model: string; updatedAt: string; status: string }): SessionSummary {
  return {
    id: session.id,
    title: session.title,
    workspace: session.workspace,
    model: session.model,
    updatedAt: session.updatedAt,
    status: session.status,
  };
}

function toDraftSessionSummary(id: string, workspace: string, model: string): SessionSummary {
  return { id, title: null, workspace, model, updatedAt: new Date().toISOString(), status: 'active' };
}

function isSamePath(left: string, right: string): boolean {
  return resolve(left).toLocaleLowerCase() === resolve(right).toLocaleLowerCase();
}

/** 远端项目映射的键：本地占位路径（Windows 下大小写不敏感） */
function remoteProjectKey(path: string): string {
  return resolve(path).toLocaleLowerCase();
}

/** 占位目录名后缀：同一主机同一远端路径始终映射到同一个占位目录，会话才能复用 */
function remoteProjectDigest(hostId: string, remoteRoot: string): string {
  return createHash('sha256').update(`${hostId}\n${remoteRoot}`).digest('hex').slice(0, 16);
}

/** 远端项目在界面上的名称：远端目录名，根目录退化为主机名 */
function remoteProjectName(binding: RemoteProjectBinding): string {
  const segments = binding.remoteRoot.split('/').filter(Boolean);
  return segments.at(-1) ?? binding.hostName;
}

/** child 是否等于 root 或位于其下（按平台分隔符判断） */
function isInside(root: string, child: string): boolean {
  const base = resolve(root);
  const target = resolve(child);
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  return target.toLocaleLowerCase() === base.toLocaleLowerCase()
    || target.toLocaleLowerCase().startsWith(prefix.toLocaleLowerCase());
}

/** 远端项目的系统提示补充：说明项目在远端、本地只有占位目录、该用哪些工具 */
function remoteProjectSuffix(binding: RemoteProjectBinding): string {
  return [
    '## 远端项目',
    `- 当前项目的代码在远端主机「${binding.hostName}」的 ${binding.remoteRoot}，不在本机。`,
    '- 本地工作区只是一个空占位目录：没有项目文件，也没有可用的本地 Git 仓库。',
    `- 读取、搜索、修改代码和执行命令都必须使用 ssh_* 工具，host 参数填「${binding.hostName}」，远端路径相对该远端工作目录。`,
    '- 本机未注册 read_file / list_directory / grep_search / edit_file / write_file / run_command / git_status 等本地工具；不要尝试用它们访问项目。',
    '- 需要 Git 状态或差异时用 ssh_exec 执行 git，例如 program="git", args=["status", "--porcelain"]。',
    '- 远端命令没有本地 OS 沙箱：只在该远端工作目录内操作，破坏性命令在所有权限模式下都会被拒绝。',
  ].join('\n');
}
