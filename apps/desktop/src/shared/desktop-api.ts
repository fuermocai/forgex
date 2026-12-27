import type { RemoteDiagAction } from '../../../../packages/devops/src/ssh/types.js';
import type { ChatImageAttachment, FileChangePreview, PermissionMode } from '../../../../packages/shared/src/types/index.js';

export type { ChatImageAttachment, FileChangePreview, PermissionMode } from '../../../../packages/shared/src/types/index.js';

/** 桌面端消息携带的图片附件（与共享层 ChatImageAttachment 同构） */
export type DesktopImageAttachment = ChatImageAttachment;

/** sendMessage 的结构化入参：text 可为空，images 非空时仍可发送 */
export interface DesktopSendMessageInput {
  text: string;
  images?: DesktopImageAttachment[];
}

export const IPC_CHANNELS = {
  appState: 'forgex:app-state',
  setPermissionMode: 'forgex:set-permission-mode',
  setTitleBarOverlay: 'forgex:set-title-bar-overlay',
  recentProjects: 'forgex:recent-projects',
  selectProject: 'forgex:select-project',
  openRemoteProject: 'forgex:open-remote-project',
  connectModel: 'forgex:connect-model',
  startSession: 'forgex:start-session',
  startChatSession: 'forgex:start-chat-session',
  sendMessage: 'forgex:send-message',
  cancelTurn: 'forgex:cancel-turn',
  startTask: 'forgex:start-task',
  cancelTask: 'forgex:cancel-task',
  resolveTaskPlan: 'forgex:resolve-task-plan',
  listTasks: 'forgex:list-tasks',
  taskDetail: 'forgex:task-detail',
  resumeTask: 'forgex:resume-task',
  reconcileTask: 'forgex:reconcile-task',
  taskDiff: 'forgex:task-diff',
  cleanTask: 'forgex:clean-task',
  workflows: 'forgex:workflows',
  listSessions: 'forgex:list-sessions',
  sessionMessages: 'forgex:session-messages',
  renameSession: 'forgex:rename-session',
  deleteSession: 'forgex:delete-session',
  resolveApproval: 'forgex:resolve-approval',
  openExternal: 'forgex:open-external',
  gitStatus: 'forgex:git-status',
  gitDiff: 'forgex:git-diff',
  gitStage: 'forgex:git-stage',
  gitUnstage: 'forgex:git-unstage',
  gitCommit: 'forgex:git-commit',
  listSshHosts: 'forgex:list-ssh-hosts',
  saveSshHost: 'forgex:save-ssh-host',
  deleteSshHost: 'forgex:delete-ssh-host',
  probeSshHost: 'forgex:probe-ssh-host',
  trustSshHostKey: 'forgex:trust-ssh-host-key',
  testSshHost: 'forgex:test-ssh-host',
  runSshDiagnostic: 'forgex:run-ssh-diagnostic',
  listRemoteDirectory: 'forgex:list-remote-directory',
  cancelSshOperation: 'forgex:cancel-ssh-operation',
  event: 'forgex:event',
} as const;

/**
 * 远端项目绑定：把已授权 SSH 主机上的远端目录当作项目打开。
 *
 * 本地只用一个占位目录承载会话与配置（ForgeX 的会话库、审计都需要本地路径），
 * 真正的代码读写全部经 ssh_* 工具在远端完成。`path` 是占位目录，不是远端路径。
 */
export interface RemoteProjectBinding {
  /** ssh-hosts.json 中的主机 id；主机被删除或身份变化后需要重新打开项目 */
  hostId: string;
  /** 主机显示名，用于界面与提示词 */
  hostName: string;
  /** 该项目的远端根目录（绝对 POSIX 路径） */
  remoteRoot: string;
}

export interface ProjectSelection {
  path: string;
  name: string;
  /** 存在则该项目是远端项目 */
  remote?: RemoteProjectBinding;
}

export interface SessionSummary {
  id: string;
  title: string | null;
  workspace: string;
  model: string;
  updatedAt: string;
  status: string;
  relation?: 'root' | 'rotation' | 'fork' | 'child' | 'orphan';
  depth?: number;
}

export interface DesktopMessage {
  role: 'user' | 'assistant';
  content: string;
  images?: DesktopImageAttachment[];
}

export type DesktopTaskStatus = 'planned' | 'running' | 'completed' | 'failed' | 'blocked' | 'unverified' | 'aborted' | 'invalid_plan';

export interface DesktopTaskRunSummary {
  runId: string;
  createdAt: string;
  updatedAt: string;
  prompt: string;
  status: DesktopTaskStatus;
  workspace: string;
  model: string;
  exitCode: number | null;
  finalMessage: string | null;
  durationMs: number | null;
  toolCalls: number;
  modelCalls: number;
  totalTokens: number;
  metricsSource: 'recorded' | 'partial' | 'backfilled_estimate' | 'unavailable';
  isolation: 'in_place' | 'worktree';
  worktreePath: string | null;
  worktreeBranch: string | null;
  baseCommit: string | null;
}

export interface DesktopTaskPlanStep {
  stepId: string;
  description: string;
  dependencies: string[];
  requiredTools: string[];
  riskLevel: string;
  verification: string;
}

export interface DesktopTaskRequirementDraft {
  ready: boolean;
  reasons: string[];
  criteria: Array<{ description: string; verificationMethod: string; testable: boolean }>;
}

export interface DesktopTaskPlan {
  planId: string;
  userRequest: string;
  steps: DesktopTaskPlanStep[];
  requirementDraft?: DesktopTaskRequirementDraft;
}

export interface DesktopTaskRunOptions {
  planOnly?: boolean;
  workflowId?: string;
  worktree?: boolean;
  requirements?: boolean;
  repair?: boolean;
  budget?: 'default' | 'standard' | 'extended';
}

export interface DesktopTaskStep {
  stepId: string;
  description: string;
  status: string;
  classification?: string;
  attempts: number;
  verificationPassed: boolean;
  verificationReason?: string;
  failureReason?: string;
  summary?: string;
  requiredTools: string[];
  downstreamStepIds: string[];
  verifiedBy?: string;
}

export interface DesktopTaskAnalysis {
  verdict: 'finished' | 'resumable' | 'needs_reconciliation' | 'unrecoverable';
  message: string;
  willRunStepIds: string[];
  skipStepIds: string[];
  reconcileStepIds: string[];
  blockers: string[];
  nextActions: string[];
}

export interface DesktopTaskGateStage {
  name: string;
  passed: boolean;
  durationMs: number;
  note?: string;
  failureSummary?: string;
}

export interface DesktopTaskDetail {
  run: DesktopTaskRunSummary;
  steps: DesktopTaskStep[];
  budgetSnapshotAvailable: boolean;
  worktreeAvailable: boolean;
  plan?: DesktopTaskPlan;
  analysis: DesktopTaskAnalysis;
  gates: Array<{ kind: string; passed: boolean; finalMessage: string; stages: DesktopTaskGateStage[] }>;
}

export interface DesktopTaskWorktreeDiff {
  runId: string;
  path: string;
  branch: string;
  baseCommit: string;
  head: string;
  files: Array<{ path: string; status: string; code: string }>;
  stat: string;
  patch: string;
  patchTruncated: boolean;
  untrackedCount: number;
}

export interface DesktopWorkflowOption {
  id: string;
  name: string;
  description: string;
}

export interface DesktopAppState {
  version: string;
  modelConfigured: boolean;
  permissionMode: PermissionMode;
  projectPath: string | null;
  modelConfigPath: string;
  providers: ProviderOption[];
}

export interface ProviderOption {
  id: string;
  name: string;
  defaultBaseUrl: string;
  defaultModel: string;
  apiKeyEnv: string;
}

export interface ConnectModelInput {
  providerId: string;
  baseUrl: string;
  model: string;
  apiKey: string;
}

export interface ConnectModelResult {
  model: string;
  latencyMs: number;
}

export interface DesktopApprovalRequest {
  id: string;
  tool: string;
  riskLevel: string;
  reason: string;
  input: unknown;
  preview?: string;
  previewMustBeReviewed?: boolean;
}

/** A Git status entry with independent index and working tree codes. */
export interface GitFileEntry {
  path: string;
  originalPath?: string;
  indexStatus: string;
  worktreeStatus: string;
  conflicted: boolean;
}

/** Immutable tree and expected parent. An empty head denotes an unborn branch. */
export interface GitSnapshot {
  head: string;
  /** Immediate symbolic HEAD target, or null when detached. */
  headRef: string | null;
  tree: string;
}

/** Status for the active local repository and its upstream comparison. */
export interface GitStatusResult {
  snapshot?: GitSnapshot;
  root: string;
  branch: string;
  ahead: number;
  behind: number;
  entries: GitFileEntry[];
}

export type DesktopEvent =
  | { type: 'assistant:delta'; text: string }
  | { type: 'assistant:message'; text: string }
  | { type: 'tool:start'; callId: string; name: string }
  | { type: 'tool:end'; callId: string; name: string; ok: boolean; summary: string; error?: string; durationMs: number; fileChanges?: FileChangePreview[] }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; message: string }
  | { type: 'metrics'; totalTokens: number; totalMs: number; toolCalls: number }
  | { type: 'turn:end'; reason: string }
  | { type: 'task:started'; runId?: string }
  | { type: 'task:plan'; plan: DesktopTaskPlan }
  | { type: 'task:planned'; plan: DesktopTaskPlan }
  | { type: 'task:run-created'; runId: string }
  | { type: 'task:file-changes'; runId: string; changes: FileChangePreview[] }
  | { type: 'task:step'; runId: string; step: DesktopTaskStep }
  | { type: 'task:phase'; phase: string; kind: string; message: string }
  | { type: 'task:finished'; runId?: string; status: DesktopTaskStatus | 'rejected'; message: string }
  | { type: 'approval:resolved'; id: string }
  | { type: 'approval:request'; request: DesktopApprovalRequest };

export interface SshHostProfileInput {
  name: string;
  host: string;
  port: number;
  username: string;
  privateKeyPath: string;
  /** 远端工作目录（绝对路径）；空字符串表示只开放只读诊断 */
  remoteRoot: string;
}

export interface SshHostProfile extends SshHostProfileInput {
  id: string;
  hostKeyFingerprint: string | null;
}

export interface SshHostOperation {
  id: string;
  operationId: string;
}

/** 远端目录浏览结果：只列子目录，供"作为项目打开"选择远端路径 */
export interface RemoteDirectoryListing {
  path: string;
  /** 上一级目录；根目录为 null */
  parent: string | null;
  entries: Array<{ name: string; path: string }>;
}

export type RemoteDiagActionDto = RemoteDiagAction;

export interface SshDiagnosticResult {
  action: RemoteDiagActionDto['action'];
  stdout: string;
  stderr: string;
  exitCode: number | null;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

export interface DesktopApi {
  setTitleBarOverlay(colors: { color: string; symbolColor: string }): Promise<void>;
  listSshHosts(): Promise<SshHostProfile[]>;
  saveSshHost(input: SshHostProfileInput & { id?: string }): Promise<SshHostProfile>;
  deleteSshHost(id: string): Promise<void>;
  probeSshHost(input: SshHostOperation): Promise<{ fingerprint: string }>;
  trustSshHostKey(input: { id: string; fingerprint: string }): Promise<SshHostProfile>;
  testSshHost(input: SshHostOperation): Promise<{ ok: true }>;
  runSshDiagnostic(input: SshHostOperation & { action: RemoteDiagActionDto }): Promise<SshDiagnosticResult>;
  /** 列出远端某一层目录的子目录（只读，用于选择远端项目路径） */
  listRemoteDirectory(input: SshHostOperation & { path: string }): Promise<RemoteDirectoryListing>;
  cancelSshOperation(operationId: string): Promise<void>;
  getAppState(): Promise<DesktopAppState>;
  setPermissionMode(mode: PermissionMode): Promise<PermissionMode>;
  getRecentProjects(): Promise<ProjectSelection[]>;
  selectProject(): Promise<ProjectSelection | null>;
  /** 把已授权主机的远端目录作为项目打开并加入最近项目 */
  openRemoteProject(input: { hostId: string; remoteRoot: string }): Promise<ProjectSelection>;
  connectModel(input: ConnectModelInput): Promise<ConnectModelResult>;
  startSession(input: { projectPath: string; sessionId?: string }): Promise<SessionSummary>;
  startChatSession(input?: { sessionId?: string }): Promise<SessionSummary>;
  sendMessage(input: string | DesktopSendMessageInput): Promise<void>;
  cancelTurn(): Promise<void>;
  startTask(input: { prompt: string; options?: DesktopTaskRunOptions }): Promise<void>;
  cancelTask(): Promise<void>;
  resolveTaskPlan(decision: 'approve' | 'reject'): Promise<void>;
  listTasks(): Promise<DesktopTaskRunSummary[]>;
  getTaskDetail(runId: string): Promise<DesktopTaskDetail>;
  resumeTask(input: { runId: string; resetBudget?: boolean }): Promise<void>;
  reconcileTask(input: { runId: string; stepId: string; decision: 'confirm_done' | 'confirm_retry' | 'block'; note?: string }): Promise<DesktopTaskDetail>;
  getTaskDiff(runId: string): Promise<DesktopTaskWorktreeDiff>;
  cleanTaskWorktree(input: { runId: string; force: boolean }): Promise<{ path: string; branch: string; branchDeleted: boolean }>;
  listWorkflows(): Promise<DesktopWorkflowOption[]>;
  listSessions(): Promise<SessionSummary[]>;
  getSessionMessages(sessionId: string): Promise<DesktopMessage[]>;
  renameSession(input: { sessionId: string; title: string }): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;
  resolveApproval(input: { approvalId: string; decision: 'approve' | 'reject' }): Promise<void>;
  openExternal(url: string): Promise<void>;
  getGitStatus(): Promise<GitStatusResult | null>;
  getGitDiff(input: { path: string; staged: boolean }): Promise<string>;
  stageGitFiles(paths: string[]): Promise<void>;
  unstageGitFiles(paths: string[]): Promise<void>;
  commitGit(input: { message: string; snapshot: GitSnapshot }): Promise<{ commit: string }>;
  onEvent(listener: (event: DesktopEvent) => void): () => void;
}

declare global {
  interface Window {
    forgex: DesktopApi;
  }
}
