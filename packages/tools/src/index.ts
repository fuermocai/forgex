/**
 * @forgex/tools：内置工具集合。
 *
 * 工具本身只负责"做什么"，权限/审批/超时/审计由 Core 的 ToolDispatcher 统一负责。
 */
import type { RegisteredTool } from './registry/tool-registry.js';
import { createReadFileTool } from './coding/read-file.js';
import { createListDirectoryTool } from './coding/list-directory.js';
import { createGrepSearchTool } from './coding/grep-search.js';
import { createEditFileTool } from './coding/edit-file.js';
import { createHashlineEditTool } from './coding/hashline-edit.js';
import { createWriteFileTool } from './coding/write-file.js';
import { createGitStatusTool } from './coding/git-status.js';
import { createGitDiffTool } from './coding/git-diff.js';
import { createInspectProcessTool } from './system/inspect-process.js';
import { createInspectPortTool } from './system/inspect-port.js';
import { createInspectDiskTool } from './system/inspect-disk.js';
import { createInspectMemoryTool } from './system/inspect-memory.js';
import { createReadLogsTool } from './system/read-logs.js';
import { createRunCommandTool, type RunCommandToolOptions } from './execution/run-command.js';
import { createSshInspectTool } from './system/ssh-inspect.js';
import {
  createSshEditFileTool,
  createSshExecTool,
  createSshListDirTool,
  createSshReadFileTool,
  createSshWriteFileTool,
} from './system/ssh-remote-tools.js';
import { hasRemoteWorkHost } from './system/ssh-host.js';
import { createCorrelateCodeRuntimeTool } from './system/correlate-code-runtime.js';
import { createHybridSearchTool } from './search/hybrid-search-tool.js';
import { createLspTool } from './lsp/lsp-tool.js';
import type { LspServerConfig } from './lsp/lsp-client.js';
import { WorkspaceEditPreviewStore } from './lsp/workspace-edit.js';
import { createApplyWorkspaceEditTool } from './lsp/apply-workspace-edit-tool.js';
import { CodeExecutionSessionManager } from './execution/code-session.js';
import { createCodeSessionTool, type CodeExecutionToolOptions } from './execution/code-session-tool.js';
import { DapSessionManager, type DebugAdapterConfig } from './debug/dap-client.js';
import { createDapTool } from './debug/dap-tool.js';
import { createWebSearchTool, createGitHubQueryTool } from './web/web-query.js';
import { BrowserSessionManager, type BrowserAutomationConfig } from './browser/browser-session.js';
import { createBrowserTool } from './browser/browser-tool.js';
import { createDelegateTaskTool, type DelegateTaskExecutor } from './delegation/delegate-task.js';
import { createMemoryTools, type MemoryToolService } from './memory/memory-tools.js';
import { createBackgroundTools } from './execution/background-tools.js';
import type { BackgroundTaskService } from '@forgex/shared';

export { createDelegateTaskTool } from './delegation/delegate-task.js';
export { createMemoryTools } from './memory/memory-tools.js';
export type { MemoryToolEntry, MemoryToolService } from './memory/memory-tools.js';
export {
  createBackgroundTools,
  createBackgroundListTool,
  createBackgroundOutputTool,
  createBackgroundWaitTool,
  createBackgroundStopTool,
} from './execution/background-tools.js';
export type { DelegateTaskInput, DelegateTaskResult, DelegateTaskBatchResult, DelegateTaskExecutor } from './delegation/delegate-task.js';

export * from './registry/tool-registry.js';
export { runProcess, killTree, resolveLaunch } from './execution/process-runner.js';
export { CodeExecutionSessionManager } from './execution/code-session.js';
export type { CodeLanguage, CodeSessionExecutionInput, CodeSessionExecutionResult, CodeSessionManagerOptions } from './execution/code-session.js';
export { createCodeSessionTool } from './execution/code-session-tool.js';
export type { CodeExecutionToolOptions } from './execution/code-session-tool.js';
export { DapSessionManager, createDapTool } from './debug/index.js';
export type { DebugAdapterConfig, DebugBreakpoint } from './debug/dap-client.js';
export { createWebSearchTool, createGitHubQueryTool } from './web/web-query.js';
export type { WebQueryToolOptions, GitHubQueryToolOptions } from './web/web-query.js';
export { BrowserSessionManager, createBrowserTool } from './browser/index.js';
export type { BrowserAutomationConfig } from './browser/browser-session.js';
export type { ProcessSpec, ProcessResult, ProcessLaunch } from './execution/process-runner.js';
export type { RunCommandToolOptions } from './execution/run-command.js';
export { runViaExecutor, resolveExecutorBinary } from './execution/executor-client.js';
export type { ExecutorSpec, ExecutorResult } from './execution/executor-client.js';
export { createReadFileTool } from './coding/read-file.js';
export { createListDirectoryTool } from './coding/list-directory.js';
export { createGrepSearchTool } from './coding/grep-search.js';
export { createEditFileTool } from './coding/edit-file.js';
export { createHashlineEditTool } from './coding/hashline-edit.js';
export { createWriteFileTool } from './coding/write-file.js';
export { createGitStatusTool } from './coding/git-status.js';
export { createGitDiffTool } from './coding/git-diff.js';
export { createInspectProcessTool } from './system/inspect-process.js';
export { createInspectPortTool } from './system/inspect-port.js';
export { createInspectDiskTool } from './system/inspect-disk.js';
export { createInspectMemoryTool } from './system/inspect-memory.js';
export { createReadLogsTool } from './system/read-logs.js';
export { createRunCommandTool } from './execution/run-command.js';
export { createSshInspectTool } from './system/ssh-inspect.js';
export {
  createSshEditFileTool,
  createSshExecTool,
  createSshListDirTool,
  createSshReadFileTool,
  createSshWriteFileTool,
} from './system/ssh-remote-tools.js';
export { createCorrelateCodeRuntimeTool } from './system/correlate-code-runtime.js';
export { createHybridSearchTool } from './search/hybrid-search-tool.js';
export { createLspTool } from './lsp/lsp-tool.js';
export { createApplyWorkspaceEditTool } from './lsp/apply-workspace-edit-tool.js';
export { WorkspaceEditPreviewStore } from './lsp/workspace-edit.js';
export type { WorkspaceEditPreview, WorkspaceEditFilePreview, WorkspaceEditSnapshot, WorkspaceEditPreviewStoreOptions } from './lsp/workspace-edit.js';
export { LspClient, type LspServerConfig, type LspPosition } from './lsp/lsp-client.js';
export { hybridSearch } from './search/hybrid-search.js';
export { walkTextFiles } from './search/walk.js';
export type {
  HybridSearchQuery,
  HybridSearchResult,
  FusedHit,
  SearchHit,
  SearchLayer,
  SymbolKind,
} from './search/types.js';
export { SEARCH_LAYERS, tokenizeQuery } from './search/types.js';

import type { RemoteHostConfig } from '@forgex/shared';

/**
 * 创建第一版全部内置工具。
 *
 * SSH 远程诊断（v0.2.0 新增）采用**条件注册**：
 *   只有当 options.remoteHosts 非空时才注册 ssh_inspect，
 *   否则不把它的 JSON Schema 发给模型——避免浪费 token 并诱导模型反复尝试未配置的功能。
 */
export function createBuiltinTools(options?: {
  remoteHosts?: readonly RemoteHostConfig[];
  /**
   * 工作区模式：'remote' 表示当前项目的代码在远端主机上，本地 cwd 只是占位目录。
   *
   * 此时不注册任何本地文件/命令/Git 工具，只保留 ssh_* 与联网、记忆等通用工具：
   * 占位目录里没有任何项目内容，注册本地工具只会诱导模型读错目录；
   * 同时避免在不受 OS 沙箱约束的占位目录里产生本地副作用。
   */
  workspaceMode?: 'local' | 'remote';
  languageServers?: readonly LspServerConfig[];
  codeExecution?: CodeExecutionToolOptions;
  codeSessionManager?: CodeExecutionSessionManager;
  debugAdapters?: readonly DebugAdapterConfig[];
  dapSessionManager?: DapSessionManager;
  browserAutomation?: BrowserAutomationConfig;
  browserSessionManager?: BrowserSessionManager;
  delegateTask?: DelegateTaskExecutor;
  memoryTools?: MemoryToolService;
  runCommand?: RunCommandToolOptions;
  /** 后台任务服务；不传则不注册 background_* 工具，run_command 也拒绝 runInBackground */
  backgroundTasks?: BackgroundTaskService;
}): RegisteredTool[] {
  const hasRemoteHosts = (options?.remoteHosts?.length ?? 0) > 0;
  const remoteWorkspace = options?.workspaceMode === 'remote';
  const languageServers = options?.languageServers ?? [];
  const hasLanguageServers = languageServers.length > 0;
  const debugAdapters = options?.debugAdapters ?? [];
  const hasDebugAdapters = debugAdapters.length > 0;
  const workspaceEdits = new WorkspaceEditPreviewStore();
  // v0.2.0：SSH 远程只读诊断（条件注册；主机列表写进描述，模型才知道能连哪台）
  const sshTools: RegisteredTool[] = [
    ...(hasRemoteHosts ? [createSshInspectTool(options?.remoteHosts ?? [])] : []),
    // 远端工作能力：只有配置了 remoteRoot 的主机才开放执行/读写工具
    ...(hasRemoteWorkHost(options?.remoteHosts)
      ? [createSshExecTool(), createSshReadFileTool(), createSshListDirTool(), createSshWriteFileTool(), createSshEditFileTool()]
      : []),
  ];
  if (remoteWorkspace) {
    return [
      ...sshTools,
      createWebSearchTool(),
      createGitHubQueryTool(),
      ...(options?.memoryTools ? createMemoryTools(options.memoryTools) : []),
    ] as unknown as RegisteredTool[];
  }
  const tools: RegisteredTool[] = [
    createReadFileTool(),
    createListDirectoryTool(),
    createGrepSearchTool(),
    createEditFileTool(),
    createHashlineEditTool(),
    createWriteFileTool(),
    createGitStatusTool(),
    createGitDiffTool(),
    createInspectProcessTool(),
    createInspectPortTool(),
    createInspectDiskTool(),
    createInspectMemoryTool(),
    createReadLogsTool(),
    createRunCommandTool({
      ...(options?.runCommand ?? {}),
      ...(options?.backgroundTasks ? { background: options.backgroundTasks } : {}),
    }),
    // v0.2.0：SSH 远程只读诊断与远端工作工具（条件注册；主机列表写进描述，模型才知道能连哪台）
    ...sshTools,    // v0.2.0：代码+运行环境关联分析（纯确定性，无条件注册）
    createCorrelateCodeRuntimeTool(),
    // v0.3.0：三层混合检索（关键词+结构+语义，全离线，无条件注册）
    createHybridSearchTool(),
    createWebSearchTool(),
    createGitHubQueryTool(),
    ...(hasLanguageServers ? [createLspTool(languageServers, workspaceEdits), createApplyWorkspaceEditTool(workspaceEdits)] : []),
    ...(options?.codeExecution
      ? [createCodeSessionTool(options.codeExecution, options.codeSessionManager ?? new CodeExecutionSessionManager(options.codeExecution))]
      : []),
    ...(hasDebugAdapters ? [createDapTool(debugAdapters, options?.dapSessionManager ?? new DapSessionManager())] : []),
    ...(options?.browserAutomation
      ? [createBrowserTool(options.browserAutomation, options.browserSessionManager ?? new BrowserSessionManager())]
      : []),
    ...(options?.delegateTask ? [createDelegateTaskTool(options.delegateTask)] : []),
    ...(options?.memoryTools ? createMemoryTools(options.memoryTools) : []),
    ...(options?.backgroundTasks ? createBackgroundTools(options.backgroundTasks) : []),
  ];
  return tools as unknown as RegisteredTool[];
}
