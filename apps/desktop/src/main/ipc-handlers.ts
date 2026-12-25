import { app, dialog, ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { pathToFileURL } from 'node:url';
import { basename, join } from 'node:path';
import { IPC_CHANNELS, type ProjectSelection } from '../shared/desktop-api.js';
import { isGitCommitMessage, isGitPath, isGitPathList } from './desktop-git-service.js';
import type { DesktopRuntime } from './desktop-runtime.js';
import { parseSendMessageInput } from './image-attachments.js';
import { isPermissionMode } from '../../../cli/src/config/permission-mode.js';

import { parseRemoteDiagAction } from '../../../../packages/devops/src/ssh/ssh-guard.js';
import { parseSshHostInput, sshFingerprint, sshId, sshRecord } from './ssh-host-store.js';

function parseOperation(row: Record<string, unknown>) {
  return { id: sshId(row.id), operationId: sshId(row.operationId) };
}

function assertTrustedSender(event: IpcMainInvokeEvent, owner: BrowserWindow): void {
  if (event.sender !== owner.webContents || event.senderFrame !== owner.webContents.mainFrame) {
    throw new Error('拒绝来自非主窗口的 IPC 请求');
  }

  const senderUrl = event.senderFrame.url;
  const devUrl = !app.isPackaged && process.env.ELECTRON_RENDERER_URL;
  if (devUrl) {
    if (new URL(senderUrl).origin !== new URL(devUrl).origin) throw new Error('拒绝来自非本地渲染器的 IPC 请求');
  } else if (senderUrl.split(/[?#]/, 1)[0] !== pathToFileURL(join(import.meta.dirname, '../renderer/index.html')).href) {
    throw new Error('拒绝来自非打包界面的 IPC 请求');
  }
}

export function registerShellIpcHandlers(owner: BrowserWindow, runtime: DesktopRuntime): () => void {
  const appState = (event: IpcMainInvokeEvent) => {
    assertTrustedSender(event, owner);
    return { ...runtime.getAppState(), version: app.getVersion() };
  };

  const recentProjects = (event: IpcMainInvokeEvent) => {
    assertTrustedSender(event, owner);
    return runtime.listRecentProjects();
  };

  const setPermissionMode = (event: IpcMainInvokeEvent, mode: unknown) => {
    assertTrustedSender(event, owner);
    if (!isPermissionMode(mode)) throw new Error('权限模式无效');
    return runtime.setPermissionMode(mode);
  };

  const setTitleBarOverlay = (event: IpcMainInvokeEvent, input: unknown) => {
    assertTrustedSender(event, owner);
    if (process.platform !== 'win32' || !isRecord(input)) return;
    const { color, symbolColor } = input;
    if (typeof color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(color)
      || typeof symbolColor !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(symbolColor)) {
      throw new Error('标题栏配色无效');
    }
    owner.setTitleBarOverlay({ color, symbolColor, height: 54 });
  };

  const selectProject = async (event: IpcMainInvokeEvent): Promise<ProjectSelection | null> => {
    assertTrustedSender(event, owner);
    const result = await dialog.showOpenDialog(owner, {
      title: '选择 ForgeX 项目',
      properties: ['openDirectory'],
    });
    const path = result.filePaths[0];
    if (result.canceled || !path) return null;
    runtime.authorizeProjectPath(path);
    return { path, name: basename(path) };
  };

  const openRemoteProject = async (event: IpcMainInvokeEvent, input: unknown): Promise<ProjectSelection> => {
    assertTrustedSender(event, owner);
    if (!isRecord(input) || Object.keys(input).some((key) => key !== 'hostId' && key !== 'remoteRoot')
      || typeof input.hostId !== 'string' || typeof input.remoteRoot !== 'string'
      || input.remoteRoot.length === 0 || input.remoteRoot.length > 4096) {
      throw new Error('远端项目参数无效');
    }
    return runtime.openRemoteProject({ hostId: sshId(input.hostId), remoteRoot: input.remoteRoot });
  };

  const connectModel = async (event: IpcMainInvokeEvent, input: unknown) => {
    assertTrustedSender(event, owner);
    if (!isRecord(input) || typeof input.providerId !== 'string' || typeof input.baseUrl !== 'string'
      || typeof input.model !== 'string' || typeof input.apiKey !== 'string') {
      throw new Error('模型配置参数无效');
    }
    return runtime.connectModel({ providerId: input.providerId, baseUrl: input.baseUrl, model: input.model, apiKey: input.apiKey });
  };

  const startSession = async (event: IpcMainInvokeEvent, input: unknown) => {
    assertTrustedSender(event, owner);
    if (!isRecord(input) || typeof input.projectPath !== 'string'
      || (input.sessionId !== undefined && typeof input.sessionId !== 'string')) {
      throw new Error('项目会话参数无效');
    }
    return runtime.startProject(input.projectPath, input.sessionId);
  };

  const startChatSession = async (event: IpcMainInvokeEvent, input: unknown) => {
    assertTrustedSender(event, owner);
    if (input !== undefined && (!isRecord(input)
      || (input.sessionId !== undefined && typeof input.sessionId !== 'string'))) {
      throw new Error('聊天会话参数无效');
    }
    return runtime.startChatSession(input && isRecord(input) ? input.sessionId as string | undefined : undefined);
  };

  const sendMessage = (event: IpcMainInvokeEvent, input: unknown) => {
    assertTrustedSender(event, owner);
    const parsed = parseSendMessageInput(input);
    runtime.sendMessage(parsed.text, parsed.images);
  };

  const cancelTurn = (event: IpcMainInvokeEvent) => {
    assertTrustedSender(event, owner);
    runtime.cancelTurn();
  };

  const startTask = (event: IpcMainInvokeEvent, input: unknown) => {
    assertTrustedSender(event, owner);
    if (!isRecord(input) || typeof input.prompt !== 'string') throw new Error('任务参数无效');
    if (input.prompt.length > 100_000) throw new Error('任务描述超出长度限制');
    let options: {
      planOnly?: boolean;
      workflowId?: string;
      worktree?: boolean;
      requirements?: boolean;
      repair?: boolean;
      budget?: 'default' | 'standard' | 'extended';
    } | undefined;
    if (input.options !== undefined) {
      if (!isRecord(input.options)) throw new Error('任务选项无效');
      const value = input.options;
      if (value.planOnly !== undefined && typeof value.planOnly !== 'boolean') throw new Error('仅生成计划选项无效');
      if (value.workflowId !== undefined && (typeof value.workflowId !== 'string' || value.workflowId.length > 100)) throw new Error('工作流 ID 无效');
      if (value.worktree !== undefined && typeof value.worktree !== 'boolean') throw new Error('worktree 选项无效');
      if (value.requirements !== undefined && typeof value.requirements !== 'boolean') throw new Error('需求跟踪选项无效');
      if (value.repair !== undefined && typeof value.repair !== 'boolean') throw new Error('门禁修复选项无效');
      if (value.budget !== undefined && !['default', 'standard', 'extended'].includes(String(value.budget))) throw new Error('预算选项无效');
      options = {
        ...(typeof value.planOnly === 'boolean' ? { planOnly: value.planOnly } : {}),
        ...(typeof value.workflowId === 'string' ? { workflowId: value.workflowId } : {}),
        ...(typeof value.worktree === 'boolean' ? { worktree: value.worktree } : {}),
        ...(typeof value.requirements === 'boolean' ? { requirements: value.requirements } : {}),
        ...(typeof value.repair === 'boolean' ? { repair: value.repair } : {}),
        ...(typeof value.budget === 'string' ? { budget: value.budget as 'default' | 'standard' | 'extended' } : {}),
      };
    }
    runtime.startTask({ prompt: input.prompt, ...(options ? { options } : {}) });
  };

  const cancelTask = (event: IpcMainInvokeEvent) => {
    assertTrustedSender(event, owner);
    runtime.cancelTask();
  };

  const resolveTaskPlan = (event: IpcMainInvokeEvent, decision: unknown) => {
    assertTrustedSender(event, owner);
    if (decision !== 'approve' && decision !== 'reject') throw new Error('计划审批决定无效');
    runtime.resolveTaskPlan(decision);
  };

  const listTasks = (event: IpcMainInvokeEvent) => {
    assertTrustedSender(event, owner);
    return runtime.listTasks();
  };

  const taskDetail = (event: IpcMainInvokeEvent, runId: unknown) => {
    assertTrustedSender(event, owner);
    if (typeof runId !== 'string' || runId.length > 120) throw new Error('任务 ID 无效');
    return runtime.getTaskDetail(runId);
  };

  const resumeTask = (event: IpcMainInvokeEvent, input: unknown) => {
    assertTrustedSender(event, owner);
    if (!isRecord(input) || typeof input.runId !== 'string' || input.runId.length > 120
      || (input.resetBudget !== undefined && typeof input.resetBudget !== 'boolean')) throw new Error('恢复任务参数无效');
    return runtime.resumeTask({ runId: input.runId, resetBudget: input.resetBudget === true });
  };

  const reconcileTask = (event: IpcMainInvokeEvent, input: unknown) => {
    assertTrustedSender(event, owner);
    if (!isRecord(input) || typeof input.runId !== 'string' || typeof input.stepId !== 'string'
      || input.runId.length > 120 || input.stepId.length > 120
      || !['confirm_done', 'confirm_retry', 'block'].includes(String(input.decision))
      || (input.note !== undefined && typeof input.note !== 'string')) throw new Error('任务核对参数无效');
    return runtime.reconcileTask({
      runId: input.runId,
      stepId: input.stepId,
      decision: input.decision as 'confirm_done' | 'confirm_retry' | 'block',
      ...(typeof input.note === 'string' ? { note: input.note } : {}),
    });
  };

  const taskDiff = (event: IpcMainInvokeEvent, runId: unknown) => {
    assertTrustedSender(event, owner);
    if (typeof runId !== 'string' || runId.length > 120) throw new Error('任务 ID 无效');
    return runtime.getTaskDiff(runId);
  };

  const cleanTask = (event: IpcMainInvokeEvent, input: unknown) => {
    assertTrustedSender(event, owner);
    if (!isRecord(input) || typeof input.runId !== 'string' || input.runId.length > 120
      || typeof input.force !== 'boolean') throw new Error('worktree 清理参数无效');
    return runtime.cleanTaskWorktree({ runId: input.runId, force: input.force });
  };

  const workflows = (event: IpcMainInvokeEvent) => {
    assertTrustedSender(event, owner);
    return runtime.listWorkflows();
  };

  const listSessions = (event: IpcMainInvokeEvent) => {
    assertTrustedSender(event, owner);
    return runtime.listSessions();
  };

  const sessionMessages = (event: IpcMainInvokeEvent, sessionId: unknown) => {
    assertTrustedSender(event, owner);
    if (typeof sessionId !== 'string' || sessionId.length > 200) throw new Error('会话 id 无效');
    return runtime.getSessionMessages(sessionId);
  };

  const renameSession = (event: IpcMainInvokeEvent, input: unknown): void => {
    assertTrustedSender(event, owner);
    if (!isRecord(input) || typeof input.sessionId !== 'string' || typeof input.title !== 'string') {
      throw new Error('会话重命名参数无效');
    }
    runtime.renameSession(input.sessionId, input.title);
  };

  const deleteSession = (event: IpcMainInvokeEvent, sessionId: unknown): void => {
    assertTrustedSender(event, owner);
    if (typeof sessionId !== 'string' || sessionId.length > 200) throw new Error('会话 id 无效');
    runtime.deleteSession(sessionId);
  };

  const resolveApproval = (event: IpcMainInvokeEvent, input: unknown): void => {
    assertTrustedSender(event, owner);
    if (!isRecord(input) || typeof input.approvalId !== 'string'
      || (input.decision !== 'approve' && input.decision !== 'reject')) {
      throw new Error('审批操作参数无效');
    }
    if (!runtime.approvals.resolve(input.approvalId, input.decision)) throw new Error('该审批已结束或不存在');
  };

  const openExternal = async (event: IpcMainInvokeEvent, url: unknown): Promise<void> => {
    assertTrustedSender(event, owner);
    if (typeof url !== 'string') throw new Error('链接格式无效');
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('仅允许打开 HTTP 或 HTTPS 链接');
    await shell.openExternal(parsed.toString());
  };

  const gitStatus = (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    assertTrustedSender(event, owner);
    if (args.length !== 0) {
      throw new Error('Git 状态请求不接受参数');
    }
    return runtime.getGitStatus();
  };

  const gitDiff = (event: IpcMainInvokeEvent, input: unknown) => {
    assertTrustedSender(event, owner);
    if (!isRecord(input) || !isGitPath(input.path) || typeof input.staged !== 'boolean') {
      throw new Error('Git 差异请求参数无效');
    }
    return runtime.getGitDiff({ path: input.path, staged: input.staged });
  };

  const gitStage = (event: IpcMainInvokeEvent, paths: unknown) => {
    assertTrustedSender(event, owner);
    if (!isGitPathList(paths)) {
      throw new Error('Git 暂存文件列表无效');
    }
    return runtime.stageGitFiles(paths);
  };

  const gitUnstage = (event: IpcMainInvokeEvent, paths: unknown) => {
    assertTrustedSender(event, owner);
    if (!isGitPathList(paths)) {
      throw new Error('Git 取消暂存文件列表无效');
    }
    return runtime.unstageGitFiles(paths);
  };

  const gitCommit = (event: IpcMainInvokeEvent, input: unknown) => {
    assertTrustedSender(event, owner);
    if (!isRecord(input) || !isGitCommitMessage(input.message)) {
      throw new Error('提交说明不能为空、包含空字符或超出长度限制');
    }
    const snapshot = input.snapshot;
    const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
    if (!isRecord(snapshot) || typeof snapshot.tree !== 'string' || !oid.test(snapshot.tree)
      || typeof snapshot.head !== 'string' || (snapshot.head !== '' && !oid.test(snapshot.head))
      || (snapshot.headRef !== null && (typeof snapshot.headRef !== 'string'
        || !snapshot.headRef.startsWith('refs/heads/') || snapshot.headRef.length > 4096))) {
      throw new Error('提交快照无效，请刷新后重试');
    }
    return runtime.commitGit({ message: input.message, snapshot: { head: snapshot.head, headRef: snapshot.headRef, tree: snapshot.tree } });
  };

  const sshHandlers = new Map<string, (input: unknown) => unknown>([
    [IPC_CHANNELS.listSshHosts, () => runtime.listSshHosts()],
    [IPC_CHANNELS.saveSshHost, (value) => runtime.saveSshHost(parseSshHostInput(value))],
    [IPC_CHANNELS.deleteSshHost, (value) => runtime.deleteSshHost(sshId(value))],
    [IPC_CHANNELS.probeSshHost, (value) => runtime.probeSshHost(parseOperation(sshRecord(value, ['id', 'operationId'])))],
    [IPC_CHANNELS.testSshHost, (value) => runtime.testSshHost(parseOperation(sshRecord(value, ['id', 'operationId'])))],
    [IPC_CHANNELS.trustSshHostKey, (value) => {
      const row = sshRecord(value, ['id', 'fingerprint']);
      return runtime.trustSshHostKey(sshId(row.id), sshFingerprint(row.fingerprint));
    }],
    [IPC_CHANNELS.runSshDiagnostic, (value) => {
      const row = sshRecord(value, ['id', 'operationId', 'action']);
      return runtime.runSshDiagnostic(parseOperation(row), parseRemoteDiagAction(row.action));
    }],
    [IPC_CHANNELS.cancelSshOperation, (value) => runtime.cancelSshOperation(sshId(value))],
    [IPC_CHANNELS.listRemoteDirectory, (value) => {
      const row = sshRecord(value, ['id', 'operationId', 'path']);
      if (typeof row.path !== 'string' || row.path.length === 0 || row.path.length > 4096) throw new Error('远端目录路径无效');
      return runtime.listRemoteDirectory({ ...parseOperation(row), path: row.path });
    }],
  ]);
  for (const [channel, handle] of sshHandlers) {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      assertTrustedSender(event, owner);
      if (args.length !== (channel === IPC_CHANNELS.listSshHosts ? 0 : 1)) throw new Error('SSH 请求参数数量无效');
      return handle(args[0]);
    });
  }

  ipcMain.handle(IPC_CHANNELS.appState, appState);
  ipcMain.handle(IPC_CHANNELS.setPermissionMode, setPermissionMode);
  ipcMain.handle(IPC_CHANNELS.setTitleBarOverlay, setTitleBarOverlay);
  ipcMain.handle(IPC_CHANNELS.recentProjects, recentProjects);
  ipcMain.handle(IPC_CHANNELS.selectProject, selectProject);
  ipcMain.handle(IPC_CHANNELS.openRemoteProject, openRemoteProject);
  ipcMain.handle(IPC_CHANNELS.connectModel, connectModel);
  ipcMain.handle(IPC_CHANNELS.startSession, startSession);
  ipcMain.handle(IPC_CHANNELS.startChatSession, startChatSession);
  ipcMain.handle(IPC_CHANNELS.sendMessage, sendMessage);
  ipcMain.handle(IPC_CHANNELS.cancelTurn, cancelTurn);
  ipcMain.handle(IPC_CHANNELS.startTask, startTask);
  ipcMain.handle(IPC_CHANNELS.cancelTask, cancelTask);
  ipcMain.handle(IPC_CHANNELS.resolveTaskPlan, resolveTaskPlan);
  ipcMain.handle(IPC_CHANNELS.listTasks, listTasks);
  ipcMain.handle(IPC_CHANNELS.taskDetail, taskDetail);
  ipcMain.handle(IPC_CHANNELS.resumeTask, resumeTask);
  ipcMain.handle(IPC_CHANNELS.reconcileTask, reconcileTask);
  ipcMain.handle(IPC_CHANNELS.taskDiff, taskDiff);
  ipcMain.handle(IPC_CHANNELS.cleanTask, cleanTask);
  ipcMain.handle(IPC_CHANNELS.workflows, workflows);
  ipcMain.handle(IPC_CHANNELS.listSessions, listSessions);
  ipcMain.handle(IPC_CHANNELS.sessionMessages, sessionMessages);
  ipcMain.handle(IPC_CHANNELS.renameSession, renameSession);
  ipcMain.handle(IPC_CHANNELS.deleteSession, deleteSession);
  ipcMain.handle(IPC_CHANNELS.resolveApproval, resolveApproval);
  ipcMain.handle(IPC_CHANNELS.openExternal, openExternal);
  ipcMain.handle(IPC_CHANNELS.gitStatus, gitStatus);
  ipcMain.handle(IPC_CHANNELS.gitDiff, gitDiff);
  ipcMain.handle(IPC_CHANNELS.gitStage, gitStage);
  ipcMain.handle(IPC_CHANNELS.gitUnstage, gitUnstage);
  ipcMain.handle(IPC_CHANNELS.gitCommit, gitCommit);

  return () => {
    for (const channel of sshHandlers.keys()) ipcMain.removeHandler(channel);
    for (const channel of [IPC_CHANNELS.appState, IPC_CHANNELS.setPermissionMode, IPC_CHANNELS.setTitleBarOverlay, IPC_CHANNELS.recentProjects, IPC_CHANNELS.selectProject, IPC_CHANNELS.openRemoteProject, IPC_CHANNELS.connectModel,
      IPC_CHANNELS.startSession, IPC_CHANNELS.startChatSession, IPC_CHANNELS.sendMessage, IPC_CHANNELS.cancelTurn, IPC_CHANNELS.startTask,
      IPC_CHANNELS.cancelTask, IPC_CHANNELS.resolveTaskPlan, IPC_CHANNELS.listTasks, IPC_CHANNELS.taskDetail,
      IPC_CHANNELS.resumeTask, IPC_CHANNELS.reconcileTask, IPC_CHANNELS.taskDiff, IPC_CHANNELS.cleanTask,
      IPC_CHANNELS.workflows, IPC_CHANNELS.listSessions,
      IPC_CHANNELS.sessionMessages, IPC_CHANNELS.renameSession, IPC_CHANNELS.deleteSession,
      IPC_CHANNELS.resolveApproval, IPC_CHANNELS.openExternal, IPC_CHANNELS.gitStatus,
      IPC_CHANNELS.gitDiff, IPC_CHANNELS.gitStage, IPC_CHANNELS.gitUnstage, IPC_CHANNELS.gitCommit]) {
      ipcMain.removeHandler(channel);
    }
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
