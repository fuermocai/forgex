import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopAppState, DesktopApprovalRequest, DesktopEvent, DesktopImageAttachment, DesktopTaskPlan, DesktopTaskRunSummary, DesktopTaskStep, GitStatusResult, PermissionMode, ProjectSelection, SessionSummary } from '../shared/desktop-api.js';
import { ProjectPicker } from './components/ProjectPicker.js';
import { SessionList } from './components/SessionList.js';
import { SetupScreen } from './components/SetupScreen.js';
import { ChatView, type ChatMessage } from './components/ChatView.js';
import { GitPanel } from './components/GitPanel.js';
import { SshHostPanel } from './components/SshHostPanel.js';
import { ApprovalDialog } from './components/ApprovalDialog.js';
import { TaskPlanDialog } from './components/TaskPlanDialog.js';
import { TaskPanel } from './components/TaskPanel.js';
import { AppearancePicker } from './components/AppearancePicker.js';
import { Icon } from './components/Icon.js';
import { WorkbenchHome } from './components/WorkbenchHome.js';
import { PermissionModePicker } from './components/PermissionModePicker.js';
import { applyTheme, readSavedTheme, saveTheme, type ThemeId } from './theme.js';

interface PendingNavigation {
  project: ProjectSelection;
  sessionId?: string;
}

export default function App() {
  const [state, setState] = useState<DesktopAppState | null>(null);
  const [recentProjects, setRecentProjects] = useState<ProjectSelection[]>([]);
  const [project, setProject] = useState<ProjectSelection | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [session, setSession] = useState<SessionSummary | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [approvalQueue, setApprovalQueue] = useState<DesktopApprovalRequest[]>([]);
  const approval = approvalQueue[0] ?? null;
  const [busy, setBusy] = useState(false);
  const [starting, setStarting] = useState(false);
  const [showSetup, setShowSetup] = useState(false);
  const [showSshHosts, setShowSshHosts] = useState(false);
  const [sshMismatches, setSshMismatches] = useState<ReadonlySet<string>>(() => new Set());
  const sshLauncherRef = useRef<HTMLButtonElement>(null);
  const sessionSearchRef = useRef<HTMLInputElement>(null);
  const projectSectionRef = useRef<HTMLDivElement>(null);
  const [workspaceView, setWorkspaceView] = useState<'home' | 'chat' | 'tasks' | 'git'>('home');
  const [showProjectMenu, setShowProjectMenu] = useState(false);
  const [showDetailsPanel, setShowDetailsPanel] = useState(false);
  const [sessionQuery, setSessionQuery] = useState('');
  const [homePrompt, setHomePrompt] = useState('');
  const [taskPromptDraft, setTaskPromptDraft] = useState('');
  const [focusTaskComposer, setFocusTaskComposer] = useState(false);
  const [taskRuns, setTaskRuns] = useState<DesktopTaskRunSummary[]>([]);
  const [selectedTaskRunId, setSelectedTaskRunId] = useState<string | null>(null);
  const [taskPhase, setTaskPhase] = useState('');
  const [taskSteps, setTaskSteps] = useState<DesktopTaskStep[]>([]);
  const [taskChanges, setTaskChanges] = useState<Extract<DesktopEvent, { type: 'task:file-changes' }> | null>(null);
  const [gitStatus, setGitStatus] = useState<GitStatusResult | null>(null);
  const [pendingTaskPlan, setPendingTaskPlan] = useState<DesktopTaskPlan | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [themeId, setThemeId] = useState<ThemeId>(() => readSavedTheme());
  const busyRef = useRef(false);
  const navigationLockRef = useRef(false);
  const projectTransitionRef = useRef(false);
  const gitStatusRequestRef = useRef(0);
  const [pendingNavigation, setPendingNavigation] = useState<PendingNavigation | null>(null);

  const syncTitleBarOverlay = useCallback(() => {
    const styles = getComputedStyle(document.documentElement);
    const color = styles.getPropertyValue('--ui-surface').trim();
    const symbolColor = styles.getPropertyValue('--ui-muted').trim();
    if (/^#[0-9a-fA-F]{6}$/.test(color) && /^#[0-9a-fA-F]{6}$/.test(symbolColor)) {
      void window.forgex.setTitleBarOverlay({ color, symbolColor }).catch(() => {});
    }
  }, []);

  useEffect(() => {
    syncTitleBarOverlay();
  }, [syncTitleBarOverlay]);

  const selectTheme = (nextTheme: ThemeId) => {
    setThemeId(nextTheme);
    applyTheme(nextTheme);
    saveTheme(nextTheme);
    syncTitleBarOverlay();
  };

  const refreshState = useCallback(async () => {
    const [nextState, projects] = await Promise.all([window.forgex.getAppState(), window.forgex.getRecentProjects()]);
    setState(nextState);
    setRecentProjects(projects);
  }, []);

  const refreshSessions = useCallback(async () => {
    if (!project && !session) return [];
    const nextSessions = await window.forgex.listSessions();
    setSessions(nextSessions);
    setSession((current) => {
      if (!current) return current;
      const latest = nextSessions.find((item) => item.id === current.id);
      if (!latest) return current;
      return current.title === latest.title
        && current.workspace === latest.workspace
        && current.model === latest.model
        && current.updatedAt === latest.updatedAt
        && current.status === latest.status
        ? current
        : latest;
    });
    return nextSessions;
  }, [project, session]);

  const refreshTaskRuns = useCallback(async () => {
    if (projectTransitionRef.current || starting || !project || project.remote) {
      // 远端项目没有本地任务记录与 Git 工作区
      setTaskRuns([]);
      return;
    }
    setTaskRuns(await window.forgex.listTasks());
  }, [project, starting]);

  const refreshGitStatus = useCallback(async () => {
    if (projectTransitionRef.current || starting || !project) {
      gitStatusRequestRef.current += 1;
      setGitStatus(null);
      return;
    }
    const requestId = ++gitStatusRequestRef.current;
    try {
      const status = await window.forgex.getGitStatus();
      if (requestId === gitStatusRequestRef.current && !projectTransitionRef.current) setGitStatus(status);
    } catch {
      if (requestId === gitStatusRequestRef.current && !projectTransitionRef.current) setGitStatus(null);
    }
  }, [project, starting]);

  useEffect(() => {
    void refreshState().catch((reason: unknown) => setError(messageOf(reason)));
    return window.forgex.onEvent((event) => handleEvent(event));
  }, [refreshState, refreshTaskRuns, refreshSessions]);

  useEffect(() => {
    if (project || session) void refreshSessions().catch((reason: unknown) => setError(messageOf(reason)));
  }, [project, session, refreshSessions]);

  useEffect(() => {
    if (!project) {
      setTaskRuns([]);
      setTaskSteps([]);
      setTaskPhase('');
      setGitStatus(null);
      return;
    }
    void refreshTaskRuns().catch((reason: unknown) => setError(messageOf(reason)));
  }, [project, refreshTaskRuns]);

  useEffect(() => {
    if (workspaceView === 'git') return;
    void refreshGitStatus();
  }, [refreshGitStatus, workspaceView]);

  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      if (event.key.toLowerCase() === 'k' && !(event.target instanceof HTMLInputElement) && !(event.target instanceof HTMLTextAreaElement)) {
        event.preventDefault();
        createNewRequest();
      } else if (event.key.toLowerCase() === 'f') {
        event.preventDefault();
        sessionSearchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  }, [project]);

  useEffect(() => {
    if (!showProjectMenu) return undefined;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !projectSectionRef.current?.contains(event.target)) setShowProjectMenu(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowProjectMenu(false);
    };
    window.addEventListener('pointerdown', closeOnOutsidePointer);
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      window.removeEventListener('pointerdown', closeOnOutsidePointer);
      window.removeEventListener('keydown', closeOnEscape);
    };
  }, [showProjectMenu]);

  const handleEvent = (event: DesktopEvent) => {
    switch (event.type) {
      case 'assistant:delta':
        setStreamingText((text) => text + event.text);
        break;
      case 'assistant:message':
        if (event.text.trim()) {
          setMessages((current) => [...current, { id: crypto.randomUUID(), role: 'assistant', content: event.text }]);
        }
        setStreamingText('');
        break;
      case 'approval:request':
        setApprovalQueue((current) => current.some((item) => item.id === event.request.id) ? current : [...current, event.request]);
        break;
      case 'approval:resolved':
        setApprovalQueue((current) => current.filter((item) => item.id !== event.id));
        break;
      case 'notice':
        if (event.level === 'error') setError(event.message);
        else setNotice(event.message);
        break;
      case 'turn:end':
        busyRef.current = false;
        setBusy(false);
        if (event.reason !== 'completed') setNotice(`本轮结束：${event.reason}`);
        void refreshSessions().catch((reason: unknown) => setError(messageOf(reason)));
        break;
      case 'metrics':
        setNotice(`本轮 ${event.totalTokens} tokens · ${Math.round(event.totalMs)} ms · ${event.toolCalls} 个工具调用`);
        break;
      case 'task:started':
        busyRef.current = true;
        setBusy(true);
        setTaskPhase('正在生成计划');
        setTaskSteps([]);
        setTaskChanges(null);
        setPendingTaskPlan(null);
        setError('');
        break;
      case 'task:plan':
        setPendingTaskPlan(event.plan);
        break;
      case 'task:phase':
        setTaskPhase(event.message);
        setNotice(event.message);
        break;
      case 'task:step':
        setTaskSteps((current) => [...current.filter((step) => step.stepId !== event.step.stepId), event.step].slice(-6));
        break;
      case 'task:file-changes':
        setTaskChanges((current) => current?.runId === event.runId
          ? { ...event, changes: [...current.changes, ...event.changes] }
          : event);
        break;
      case 'task:run-created':
        setSelectedTaskRunId(event.runId);
        void refreshTaskRuns().catch((reason: unknown) => setError(messageOf(reason)));
        break;
      case 'task:finished':
        busyRef.current = false;
        setBusy(false);
        setTaskPhase(event.message);
        setPendingTaskPlan(null);
        setNotice(event.message);
        void refreshTaskRuns().catch((reason: unknown) => setError(messageOf(reason)));
        break;
      default:
        break;
    }
  };

  const openProject = async (selected: ProjectSelection, sessionId?: string) => {
    if (navigationLockRef.current) return;
    navigationLockRef.current = true;
    projectTransitionRef.current = true;
    gitStatusRequestRef.current += 1;
    setStarting(true);
    setError('');
    try {
      const opened = await window.forgex.startSession({ projectPath: selected.path, ...(sessionId ? { sessionId } : {}) });
      if (project?.path !== selected.path) setSelectedTaskRunId(null);
      setProject(selected);
      setWorkspaceView('chat');
      setSession(opened);
      setTaskChanges(null);
      setMessages((await window.forgex.getSessionMessages(opened.id)).map((message, index) => ({ ...message, id: `${opened.id}:${index}` })));
      setStreamingText('');
      setSessions(await window.forgex.listSessions());
      setShowSetup(false);
      await refreshState();
    } catch (reason) {
      setSession(null);
      setMessages([]);
      setStreamingText('');
      setFocusTaskComposer(false);
      setError(messageOf(reason));
    } finally {
      navigationLockRef.current = false;
      projectTransitionRef.current = false;
      setStarting(false);
    }
  };

  const requestOpenProject = (selected: ProjectSelection, sessionId?: string) => {
    if (navigationLockRef.current) return;
    if (busyRef.current) {
      setPendingNavigation({ project: selected, ...(sessionId ? { sessionId } : {}) });
      return;
    }
    void openProject(selected, sessionId);
  };

  const openStandaloneChat = async (sessionId?: string): Promise<SessionSummary | null> => {
    if (navigationLockRef.current) return null;
    if (busyRef.current) {
      setError('请先等待当前回复完成，再开始新的请求。');
      return null;
    }
    navigationLockRef.current = true;
    projectTransitionRef.current = true;
    setStarting(true);
    setError('');
    try {
      const opened = await window.forgex.startChatSession(sessionId ? { sessionId } : undefined);
      setProject(null);
      setSession(opened);
      setWorkspaceView('chat');
      setSelectedTaskRunId(null);
      setTaskRuns([]);
      setTaskSteps([]);
      setTaskChanges(null);
      setMessages((await window.forgex.getSessionMessages(opened.id)).map((message, index) => ({ ...message, id: `${opened.id}:${index}` })));
      setStreamingText('');
      setSessions(await window.forgex.listSessions());
      setShowSetup(false);
      await refreshState();
      return opened;
    } catch (reason) {
      setSession(null);
      setMessages([]);
      setStreamingText('');
      setError(messageOf(reason));
      return null;
    } finally {
      navigationLockRef.current = false;
      projectTransitionRef.current = false;
      setStarting(false);
    }
  };

  const openChatView = () => {
    if (busyRef.current && project && !project.remote) {
      setWorkspaceView('tasks');
      return;
    }
    if (session) {
      setWorkspaceView('chat');
      return;
    }
    if (project) void openProject(project);
    else void openStandaloneChat();
  };

  const createNewChat = () => {
    if (project) requestOpenProject(project);
    else void openStandaloneChat();
  };

  const confirmNavigation = () => {
    const pending = pendingNavigation;
    if (!pending) return;
    setPendingNavigation(null);
    void window.forgex.cancelTurn();
    void openProject(pending.project, pending.sessionId);
  };

  const chooseProject = async () => {
    setError('');
    try {
      const selected = await window.forgex.selectProject();
      if (selected) requestOpenProject(selected);
      else {
        setFocusTaskComposer(false);
      }
    } catch (reason) {
      setFocusTaskComposer(false);
      setError(messageOf(reason));
    }
  };

  const sendMessage = async (text: string, sessionReady = false, images: DesktopImageAttachment[] = []) => {
    const content = text.trim();
    if (starting || (!content && images.length === 0) || busyRef.current || (!session && !sessionReady)) return;
    setError('');
    busyRef.current = true;
    const outgoingImages = images.map((image) => ({ ...image }));
    setMessages((current) => [
      ...current,
      { id: crypto.randomUUID(), role: 'user', content, ...(outgoingImages.length > 0 ? { images: outgoingImages } : {}) },
    ]);
    setBusy(true);
    try {
      await window.forgex.sendMessage(outgoingImages.length > 0 ? { text: content, images: outgoingImages } : content);
    } catch (reason) {
      busyRef.current = false;
      setBusy(false);
      setError(messageOf(reason));
    }
  };

  const resolveApproval = async (decision: 'approve' | 'reject') => {
    if (!approval) return;
    try {
      await window.forgex.resolveApproval({ approvalId: approval.id, decision });
      setApprovalQueue((current) => current.filter((item) => item.id !== approval.id));
    } catch (reason) {
      setError(messageOf(reason));
    }
  };

  const resolveTaskPlan = async (decision: 'approve' | 'reject') => {
    setPendingTaskPlan(null);
    try {
      await window.forgex.resolveTaskPlan(decision);
    } catch (reason) {
      setError(messageOf(reason));
    }
  };

  const renameSession = async (item: SessionSummary, title: string): Promise<boolean> => {
    setError('');
    try {
      await window.forgex.renameSession({ sessionId: item.id, title });
      await refreshSessions();
      setSession((current) => current?.id === item.id ? { ...current, title } : current);
      setNotice('会话名称已更新');
      return true;
    } catch (reason) {
      setError(messageOf(reason));
      return false;
    }
  };

  const deleteSession = async (item: SessionSummary): Promise<boolean> => {
    setError('');
    try {
      await window.forgex.deleteSession(item.id);
      const remaining = await window.forgex.listSessions();
      setSessions(remaining);
      if (session?.id === item.id) {
        setSession(null);
        setMessages([]);
        setStreamingText('');
        const nextSession = remaining[0];
        if (project && nextSession) await openProject(project, nextSession.id);
        else if (!project) await openStandaloneChat(nextSession?.id);
      }
      setNotice('会话已删除');
      return true;
    } catch (reason) {
      setError(messageOf(reason));
      return false;
    }
  };

  const onModelConnected = async () => {
    await refreshState();
    setShowSetup(false);
    if (project) {
      await refreshSessions();
      if (session) setMessages((await window.forgex.getSessionMessages(session.id)).map((message, index) => ({ ...message, id: `${session.id}:${index}` })));
    } else if (workspaceView === 'chat') await openStandaloneChat();
    setNotice('模型已连接');
  };

  const startTaskFromPrompt = (prompt: string): boolean => {
    const content = prompt.trim();
    if (!content || busyRef.current) return false;
    if (!project) {
      setError('请先选择一个项目文件夹。');
      return false;
    }
    if (project.remote) {
      setError('远端项目暂不支持任务执行。当前输入会作为对话发送。');
      return false;
    }
    if (!state?.modelConfigured) {
      setShowSetup(true);
      return false;
    }
    setError('');
    setHomePrompt('');
    setSelectedTaskRunId(null);
    setTaskPromptDraft(content);
    setFocusTaskComposer(true);
    setWorkspaceView('tasks');
    return true;
  };

  const submitHomePrompt = (prompt: string) => {
    const content = prompt.trim();
    if (!content || busyRef.current) return;
    if (project && !project.remote) {
      startTaskFromPrompt(content);
      return;
    }
    setHomePrompt('');
    setWorkspaceView('chat');
    if (session) {
      void sendMessage(content, true);
      return;
    }
    void openStandaloneChat().then((opened) => {
      if (opened) void sendMessage(content, true);
    });
  };

  const clearTaskPromptDraft = useCallback(() => setTaskPromptDraft(''), []);
  const clearTaskComposerFocus = useCallback(() => setFocusTaskComposer(false), []);
  const createNewRequest = () => {
    if (busyRef.current) {
      setError('请先等待当前任务结束，再发起新请求。');
      return;
    }
    if (project?.remote) {
      createNewChat();
      return;
    }
    if (!project) {
      void openStandaloneChat();
      return;
    }
    setSelectedTaskRunId(null);
    setFocusTaskComposer(true);
    setWorkspaceView('tasks');
  };
  const openTaskRun = (runId?: string) => {
    if (runId) setSelectedTaskRunId(runId);
    setWorkspaceView('tasks');
  };

  const setupVisible = showSetup || state?.modelConfigured === false;
  const remoteProject = project?.remote ?? null;
  const gitVisible = workspaceView === 'git' && project !== null && !starting;
  const visibleSessions = sessions.filter((item) => `${item.title ?? ''} ${item.model}`.toLocaleLowerCase().includes(sessionQuery.trim().toLocaleLowerCase()));
  const activeTask = taskRuns.find((run) => run.status === 'running' || run.status === 'planned') ?? null;
  const viewLabels = { home: '对话', chat: '对话', tasks: '对话', git: 'Git 变更' } as const;
  const mainContent = setupVisible
    ? <SetupScreen state={state} onConnected={() => void onModelConnected()} onCancel={() => setShowSetup(false)} />
    : starting
      ? <section className="empty-state session-opening" role="status" aria-live="polite">
          <div className="home-orbit"><Icon name="chat" /></div>
          <h1>正在打开会话</h1>
          <p>载入完成后会显示这段会话自己的消息。</p>
        </section>
    : session
      ? <ChatView key={session.id} messages={messages} streamingText={streamingText} busy={busy} error={error} notice={notice}
          onSend={(text, images) => {
            if (starting || busyRef.current || !session) return false;
            if (project && !project.remote) {
              if (images && images.length > 0) {
                setError('项目任务暂不支持图片附件，请移除图片后发送。');
                return false;
              }
              return startTaskFromPrompt(text);
            }
            void sendMessage(text, false, images);
            return true;
          }} onCancel={() => void window.forgex.cancelTurn()} />
      : <section className="empty-state">
          <div className="home-orbit"><Icon name={project ? 'chat' : 'folder'} /></div>
          <h1>{project ? '开始一个新的项目会话' : '从一个项目开始'}</h1>
          <p>{project ? '创建一个干净的会话，继续在当前项目中工作。' : '选取本机项目文件夹，ForgeX 会在现有权限和沙箱设置下协助你工作。'}</p>
          <button className="project-button" onClick={() => project ? requestOpenProject(project) : void chooseProject()} disabled={starting}>{starting ? '正在打开…' : project ? '新建会话' : '选择项目文件夹'}</button>
          {error && <div className="inline-error">{error}</div>}
        </section>;

  return (
    <main className="app-shell redesigned-app-shell">
      <aside className="sidebar">
        <div className="brand-row">
          <div className="brand-mark" aria-hidden="true"><span>F</span></div>
          <div className="brand-name">Forge<span>X</span><small>LOCAL AGENT</small></div>
          <span className="sidebar-brand-note">桌面端</span>
        </div>
        <button className="new-task-button" onClick={createNewRequest} disabled={starting}>
          <Icon name="plus" /><span>新建请求</span><kbd>Ctrl K</kbd>
        </button>
        <label className="search-box"><Icon name="search" /><input ref={sessionSearchRef} value={sessionQuery} onChange={(event) => setSessionQuery(event.target.value)} placeholder="搜索会话" aria-label="搜索会话" /><kbd>Ctrl F</kbd></label>

        <div className="nav-section-label">工作区</div>
        <nav className="primary-nav" aria-label="工作区导航">
          <button className={`nav-item ${workspaceView !== 'git' ? 'active' : ''}`} aria-current={workspaceView !== 'git' ? 'page' : undefined} onClick={openChatView}><Icon name="chat" /><span>对话</span><span className="nav-count">{sessions.length}</span></button>
          <button className={`nav-item ${workspaceView === 'git' ? 'active' : ''}`} aria-current={workspaceView === 'git' ? 'page' : undefined} onClick={() => setWorkspaceView('git')} disabled={!project || starting} title={remoteProject ? '远端 Git 变更只读' : undefined}><Icon name="git" /><span>Git 变更</span>{gitStatus && gitStatus.entries.length > 0 && <span className="change-count">{gitStatus.entries.length}</span>}</button>
        </nav>

        <div className="project-section" ref={projectSectionRef}>
          <div className="project-heading"><div className="nav-section-label">项目</div><button className="small-icon-button" aria-label="选择其他项目" title="选择其他项目" onClick={() => void chooseProject()}><Icon name="plus" /></button></div>
          <button className="project-switcher" onClick={() => setShowProjectMenu((open) => !open)} aria-expanded={showProjectMenu}>
            <span className="project-icon"><Icon name="folder" /></span><span className="project-label"><strong>{project?.name ?? '选择项目'}</strong><small title={project ? projectLocation(project) : undefined}>{project ? projectLocation(project) : '打开本机工作区'}</small></span><Icon name="chevronDown" className="chevron" />
          </button>
          {showProjectMenu && <div className="project-menu"><ProjectPicker projects={recentProjects} activePath={project?.path ?? null} disabled={starting} onOpen={(item) => { setShowProjectMenu(false); requestOpenProject(item); }} /></div>}
        </div>

        <div className="session-heading"><span>{project ? '当前项目会话' : '个人聊天会话'}</span><button className="small-icon-button" aria-label="新建会话" title="新建会话" onClick={createNewChat} disabled={starting}><Icon name="plus" /></button></div>
        <div className="session-list">
          {(project || session) && sessions.length > 0 && visibleSessions.length > 0 && <SessionList sessions={visibleSessions} activeId={session?.id ?? null} busy={busy} opening={starting}
            onOpen={(item) => project
              ? requestOpenProject({ path: project.path, name: project.name }, item.id)
              : void openStandaloneChat(item.id)} onRename={renameSession} onDelete={deleteSession} />}
          {(project || session) && sessions.length === 0 && <div className="sidebar-empty">还没有会话</div>}
          {(project || session) && sessions.length > 0 && visibleSessions.length === 0 && <div className="sidebar-empty">没有匹配的会话</div>}
          {!project && !session && <div className="sidebar-empty">开始对话后会显示在这里</div>}
        </div>

        <div className="sidebar-bottom">
          <button className="connection-card" onClick={() => {
            setWorkspaceView('chat');
            setShowSetup(true);
          }} title="打开模型设置"><span className={`connection-orb ${state?.modelConfigured ? 'ready' : ''}`} /><span className="connection-copy"><strong>{state?.modelConfigured ? 'Agent 已就绪' : '连接模型'}</strong><small>{session?.model ?? (state?.modelConfigured ? '已连接模型' : '设置模型后开始')}</small></span><Icon name="settings" className="connection-settings" /></button>
          <div className="profile-row"><span className="avatar">F</span><span><strong>本地工作空间</strong><small>{permissionModeLabel(state?.permissionMode)}</small></span><span className="profile-version">{state ? `v${state.version}` : ''}</span></div>
        </div>
      </aside>

      <section className="main-shell">
        <header className="topbar">
          <div className="breadcrumbs"><span className="crumb-muted">ForgeX</span><Icon name="chevron" /><span className="crumb-current">{project?.name ?? (session ? '个人对话' : '未选择项目')}</span><Icon name="chevron" /><span className="crumb-current">{viewLabels[workspaceView]}</span>
            {gitStatus && <span className="branch-pill"><Icon name="branch" />{gitStatus.branch}</span>}
          </div>
          <div className="topbar-actions">
            {project && <PermissionModePicker mode={state?.permissionMode ?? 'yolo'} />}
            <span className="topbar-divider" />
            <AppearancePicker themeId={themeId} onSelect={selectTheme} />
            <button className="settings-button icon-only" type="button" aria-haspopup="dialog" aria-label="SSH 主机" title="SSH 主机" ref={sshLauncherRef} onClick={() => setShowSshHosts(true)}><Icon name="terminal" /></button>
            <button className="settings-button icon-only" aria-label="模型设置" title="模型设置" onClick={() => {
              setWorkspaceView('chat');
              setShowSetup(true);
            }}><Icon name="settings" /></button>
            {project && <button className="icon-button details-toggle" type="button" aria-pressed={showDetailsPanel} aria-label={showDetailsPanel ? '隐藏详情面板' : '显示详情面板'} title={showDetailsPanel ? '隐藏详情面板' : '显示详情面板'} onClick={() => setShowDetailsPanel((visible) => !visible)}><Icon name="panel" /></button>}
          </div>
        </header>

        {setupVisible
          ? <div className="setup-stage"><SetupScreen state={state} onConnected={() => void onModelConnected()} onCancel={() => setShowSetup(false)} /></div>
          : workspaceView === 'home'
            ? <WorkbenchHome project={project} taskRuns={taskRuns} prompt={homePrompt} busy={busy} modelConfigured={state?.modelConfigured === true}
                onPromptChange={setHomePrompt} onSubmit={submitHomePrompt}
                onChooseProject={() => void chooseProject()} onOpenTasks={openTaskRun} />
            : workspaceView === 'chat'
              ? <section className="workspace chat-workspace">
                  <div className="conversation-column">
                    <div className="conversation-header">
                      <div className="conversation-title"><div className="thread-mark"><Icon name="spark" /></div><div><h1>{session?.title || session?.model || (project ? '新对话' : 'ForgeX')}</h1><p><span className={`active-indicator ${busy ? 'busy' : ''}`} />{busy ? '正在处理' : project?.remote ? '远端项目 · 仅对话' : project ? '项目任务会先生成计划' : '对话与任务'}</p></div></div>
                      <div className="conversation-actions"><button className="icon-button" type="button" title="新建会话" aria-label="新建会话" onClick={createNewChat} disabled={starting}><Icon name="plus" /></button>{project && <button className="icon-button" type="button" title="显示或隐藏详情" aria-label="显示或隐藏详情" onClick={() => setShowDetailsPanel((visible) => !visible)}><Icon name="panel" /></button>}</div>
                    </div>
                    <div className="conversation-content">{mainContent}</div>
                  </div>
                  {showDetailsPanel && project && <aside className="details-panel">
                    <div className="details-header"><div><span className="details-eyebrow">{activeTask ? '正在执行' : '当前项目'}</span><h2>{activeTask?.prompt ?? project.name}</h2></div><span className={`task-status ${activeTask?.status ?? (busy ? 'running' : 'completed')}`}>{activeTask ? taskStatusLabel(activeTask.status) : busy ? '运行中' : '就绪'}</span></div>
                    <div className="context-card"><div className="context-line"><span className="context-icon"><Icon name="folder" /></span><span><strong>{project.name}</strong><small title={projectLocation(project)}>{projectLocation(project)}</small></span></div>
                      <div className="context-meta"><span>模型</span><strong>{session?.model ?? '已连接'}</strong></div><div className="context-meta"><span>分支</span><strong>{gitStatus?.branch ?? (remoteProject ? '读取远端中' : '暂不可用')}</strong></div>
                    </div>
                    {activeTask && <section className="detail-section"><div className="section-heading"><h3>任务进度</h3><span className="activity-live"><i />进行中</span></div><div className="progress-track indeterminate"><span /></div><p className="task-phase-copy">{taskPhase || '正在准备执行'}</p>
                      {taskSteps.length > 0 && <div className="mini-steps">{taskSteps.slice(-4).map((step) => <div className={`mini-step ${step.status === 'completed' ? 'done' : step.status === 'running' ? 'active' : ''}`} key={step.stepId}><span className="mini-step-icon">{step.status === 'completed' ? <Icon name="check" /> : step.status === 'running' ? <i /> : null}</span><span>{step.description}</span></div>)}</div>}
                    </section>}
                    <section className="detail-section"><div className="section-heading"><h3>最近任务</h3><button className="text-button" onClick={() => setWorkspaceView('tasks')}>查看全部</button></div>
                      {taskRuns.length === 0 ? <p className="details-empty">此项目还没有任务记录。</p> : taskRuns.slice(0, 3).map((run) => <button className="details-task-row" key={run.runId} onClick={() => openTaskRun(run.runId)} title={run.runId}><span className={`task-state-dot ${run.status}`} /><span>{run.prompt || run.runId}</span><small>{taskStatusLabel(run.status)}</small></button>)}
                    </section>
                    <section className="detail-section"><div className="section-heading"><h3>工作方式</h3></div><p className="details-empty">{remoteProject ? '此远端项目只支持对话，不会通过 SSH 执行操作。' : '发送任务后先检查执行计划，确认后才会开始。'}</p></section>
                    <section className="detail-section files-section"><div className="section-heading"><h3>Git 变更</h3><button className="file-count" onClick={() => setWorkspaceView('git')}>{gitStatus ? `${gitStatus.entries.length} 个文件` : '查看'}</button></div>
                      {gitStatus?.entries.slice(0, 3).map((entry) => <div className="file-row" key={entry.path}><span className="file-type">{entry.path.split('.').at(-1)?.toUpperCase() ?? 'FILE'}</span><span className="file-name" title={entry.path}>{entry.path}</span><span className="git-file-state">{entry.conflicted ? '冲突' : '修改'}</span></div>)}
                      {gitStatus && gitStatus.entries.length === 0 && <p className="details-empty">工作区干净。</p>}
                    </section>
                    <div className="details-bottom"><div className="detail-meta"><span>权限模式</span><strong>{permissionModeLabel(state?.permissionMode)}</strong></div><p className="isolation-note">工具调用不逐项审批；硬拒绝规则、工作区限制和沙箱校验仍生效。</p></div>
                  </aside>}
                </section>
              : workspaceView === 'tasks'
                ? project
                  ? remoteProject
                    ? <div className="workspace-view"><section className="empty-state"><h1>这个项目暂不支持本机任务执行</h1><p>你可以继续在对话中讨论，ForgeX 不会通过 SSH 操作远端项目。</p><button className="project-button" onClick={() => setWorkspaceView('chat')}>返回对话</button></section></div>
                    : starting
                      ? <div className="workspace-view"><section className="empty-state"><h1>正在切换项目</h1><p>ForgeX 正在准备工作区。</p></section></div>
                    : <div className="workspace task-workspace"><TaskPanel key={project.path} projectPath={project.path} busy={busy} fileChanges={taskChanges} initialPrompt={taskPromptDraft} onInitialPromptConsumed={clearTaskPromptDraft} focusComposer={focusTaskComposer} onFocusComposerConsumed={clearTaskComposerFocus} selectedRunId={selectedTaskRunId} onSelectedRunIdChange={setSelectedTaskRunId} /></div>
                  : <div className="workspace-view"><section className="empty-state"><h1>先选择一个项目</h1><p>选择本机项目后，ForgeX 会在对话中生成任务计划和历史记录。</p><button className="project-button" onClick={() => void chooseProject()}>选择项目文件夹</button></section></div>
                : project
                  ? starting
                      ? <div className="workspace-view"><section className="empty-state"><h1>正在切换项目</h1><p>ForgeX 正在准备工作区。</p></section></div>
                    : <div className="workspace git-workspace"><GitPanel key={project.path} projectPath={project.path} visible={gitVisible} suspended={approval !== null} readOnly={Boolean(remoteProject)} api={window.forgex} /></div>
                  : <div className="workspace-view"><section className="empty-state"><h1>先选择一个项目</h1><p>选择本机项目后，可查看 Git 状态和文件差异。</p><button className="project-button" onClick={() => void chooseProject()}>选择项目文件夹</button></section></div>}
      </section>
      {showSshHosts && <SshHostPanel api={window.forgex} suspended={approval !== null} mismatches={sshMismatches}
        setMismatches={setSshMismatches}
        onOpenProject={(selection) => {
          setShowSshHosts(false);
          requestOpenProject(selection);
        }}
        onClose={() => {
          setShowSshHosts(false);
          sshLauncherRef.current?.focus();
        }} />}
      {approval && <ApprovalDialog key={approval.id} request={approval} queueLength={approvalQueue.length} onResolve={(decision) => void resolveApproval(decision)} />}
      {pendingTaskPlan && <TaskPlanDialog plan={pendingTaskPlan} onResolve={(decision) => void resolveTaskPlan(decision)} />}
      {pendingNavigation && <div className="modal-backdrop navigation-backdrop">
        <section className="navigation-dialog" role="alertdialog" aria-modal="true" aria-labelledby="navigation-title">
          <div className="dialog-context">{busy ? '任务仍在运行' : '切换目标'}</div>
          <h2 id="navigation-title">{busy ? '切换后会取消当前任务' : '要切换到此目标吗？'}</h2>
          <p>目标：{pendingNavigation.sessionId ? '打开另一个会话' : pendingNavigation.project.name}</p>
          <div className="setup-actions">
            <button className="secondary-button" onClick={() => setPendingNavigation(null)}>取消切换</button>
            <button className="cancel-button" onClick={confirmNavigation}>{busy ? '取消任务并切换' : '切换'}</button>
          </div>
        </section>
      </div>}
    </main>
  );
}

/** 项目位置展示：远端项目显示 host:远端路径，本地项目显示本地路径 */
function projectLocation(project: ProjectSelection): string {
  return project.remote ? `${project.remote.hostName}:${project.remote.remoteRoot}` : project.path;
}

function permissionModeLabel(mode: PermissionMode | undefined): string {
  void mode;
  return '放开';
}

function taskStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    planned: '待执行', running: '进行中', completed: '已完成', failed: '失败', blocked: '需核对',
    unverified: '待验收', aborted: '已取消', invalid_plan: '计划无效',
  };
  return labels[status] ?? status;
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}
