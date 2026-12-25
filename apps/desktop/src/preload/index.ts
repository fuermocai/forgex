import { contextBridge } from 'electron';

import { ipcRenderer } from 'electron';
import { IPC_CHANNELS, type DesktopApi, type DesktopEvent } from '../shared/desktop-api.js';

const api: DesktopApi = {
  setTitleBarOverlay: (colors) => ipcRenderer.invoke(IPC_CHANNELS.setTitleBarOverlay, colors),
  listSshHosts: () => ipcRenderer.invoke(IPC_CHANNELS.listSshHosts),
  saveSshHost: (input) => ipcRenderer.invoke(IPC_CHANNELS.saveSshHost, input),
  deleteSshHost: (input) => ipcRenderer.invoke(IPC_CHANNELS.deleteSshHost, input),
  probeSshHost: (input) => ipcRenderer.invoke(IPC_CHANNELS.probeSshHost, input),
  trustSshHostKey: (input) => ipcRenderer.invoke(IPC_CHANNELS.trustSshHostKey, input),
  testSshHost: (input) => ipcRenderer.invoke(IPC_CHANNELS.testSshHost, input),
  runSshDiagnostic: (input) => ipcRenderer.invoke(IPC_CHANNELS.runSshDiagnostic, input),
  listRemoteDirectory: (input) => ipcRenderer.invoke(IPC_CHANNELS.listRemoteDirectory, input),
  cancelSshOperation: (input) => ipcRenderer.invoke(IPC_CHANNELS.cancelSshOperation, input),
  getAppState: () => ipcRenderer.invoke(IPC_CHANNELS.appState),
  setPermissionMode: (mode) => ipcRenderer.invoke(IPC_CHANNELS.setPermissionMode, mode),
  getRecentProjects: () => ipcRenderer.invoke(IPC_CHANNELS.recentProjects),
  selectProject: () => ipcRenderer.invoke(IPC_CHANNELS.selectProject),
  openRemoteProject: (input) => ipcRenderer.invoke(IPC_CHANNELS.openRemoteProject, input),
  connectModel: (input) => ipcRenderer.invoke(IPC_CHANNELS.connectModel, input),
  startSession: (input) => ipcRenderer.invoke(IPC_CHANNELS.startSession, input),
  startChatSession: (input) => ipcRenderer.invoke(IPC_CHANNELS.startChatSession, input),
  sendMessage: (text) => ipcRenderer.invoke(IPC_CHANNELS.sendMessage, text),
  cancelTurn: () => ipcRenderer.invoke(IPC_CHANNELS.cancelTurn),
  startTask: (input) => ipcRenderer.invoke(IPC_CHANNELS.startTask, input),
  cancelTask: () => ipcRenderer.invoke(IPC_CHANNELS.cancelTask),
  resolveTaskPlan: (decision) => ipcRenderer.invoke(IPC_CHANNELS.resolveTaskPlan, decision),
  listTasks: () => ipcRenderer.invoke(IPC_CHANNELS.listTasks),
  getTaskDetail: (runId) => ipcRenderer.invoke(IPC_CHANNELS.taskDetail, runId),
  resumeTask: (input) => ipcRenderer.invoke(IPC_CHANNELS.resumeTask, input),
  reconcileTask: (input) => ipcRenderer.invoke(IPC_CHANNELS.reconcileTask, input),
  getTaskDiff: (runId) => ipcRenderer.invoke(IPC_CHANNELS.taskDiff, runId),
  cleanTaskWorktree: (input) => ipcRenderer.invoke(IPC_CHANNELS.cleanTask, input),
  listWorkflows: () => ipcRenderer.invoke(IPC_CHANNELS.workflows),
  listSessions: () => ipcRenderer.invoke(IPC_CHANNELS.listSessions),
  getSessionMessages: (sessionId) => ipcRenderer.invoke(IPC_CHANNELS.sessionMessages, sessionId),
  renameSession: (input) => ipcRenderer.invoke(IPC_CHANNELS.renameSession, input),
  deleteSession: (sessionId) => ipcRenderer.invoke(IPC_CHANNELS.deleteSession, sessionId),
  resolveApproval: (input) => ipcRenderer.invoke(IPC_CHANNELS.resolveApproval, input),
  openExternal: (url) => ipcRenderer.invoke(IPC_CHANNELS.openExternal, url),
  getGitStatus: () => ipcRenderer.invoke(IPC_CHANNELS.gitStatus),
  getGitDiff: (input) => ipcRenderer.invoke(IPC_CHANNELS.gitDiff, input),
  stageGitFiles: (paths) => ipcRenderer.invoke(IPC_CHANNELS.gitStage, paths),
  unstageGitFiles: (paths) => ipcRenderer.invoke(IPC_CHANNELS.gitUnstage, paths),
  commitGit: (input) => ipcRenderer.invoke(IPC_CHANNELS.gitCommit, input),
  onEvent: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: DesktopEvent) => listener(payload);
    ipcRenderer.on(IPC_CHANNELS.event, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.event, handler);
  },
};

contextBridge.exposeInMainWorld('forgex', api);
