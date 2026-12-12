const sessionData = {
  layout: { title: '桌面端交互重设计', subtitle: '正在执行 · 已完成 2 / 4 个步骤' },
  budget: { title: '分层预算账本边界检查', subtitle: '已完成 · 今天 10:42' },
  ssh: { title: 'SSH 诊断流程梳理', subtitle: '已完成 · 昨天' },
  readme: { title: '更新桌面端安装说明', subtitle: '已完成 · 周二' },
};

const icons = {
  spark: '<svg><use href="#i-spark"/></svg>',
  folder: '<svg><use href="#i-folder"/></svg>',
  file: '<svg><use href="#i-file"/></svg>',
  check: '<svg><use href="#i-check"/></svg>',
};
const views = ['home', 'chat', 'tasks', 'git'];
const titles = { home: '工作台', chat: '对话', tasks: '任务记录', git: 'Git 变更' };
let activeView = 'chat';
let activeSession = 'layout';
let activeMode = 'task';
let toastTimer;

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const escapeHtml = (value) => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

function showToast(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 2300);
}

function setView(view) {
  activeView = view;
  $$('.nav-item').forEach((item) => item.classList.toggle('active', item.dataset.view === view));
  $('#breadcrumbCurrent').textContent = titles[view];
  $('#chatView').hidden = view !== 'chat';
  $('#homeView').hidden = view !== 'home';
  $('#tasksView').hidden = view !== 'tasks';
  $('#gitView').hidden = view !== 'git';
  if (view === 'home') renderHome();
  if (view === 'tasks') renderTasks();
  if (view === 'git') renderGit();
  $('#detailsPanel').classList.remove('visible');
}

function renderHome() {
  $('#homeView').innerHTML = `
    <div class="home-intro"><div class="home-orbit">${icons.spark}</div><h1>下午好，今天想先推进什么？</h1><p>在 ForgeX 里描述目标，执行步骤和变更都可以随时查看。</p>
      <div class="home-composer"><form class="composer" data-home-form><textarea rows="2" placeholder="描述一个任务，或直接提问…" aria-label="描述任务或提问"></textarea><div class="composer-footer"><div class="composer-tools"><button type="button" class="attach-button" title="添加文件">${'<svg><use href="#i-clip"/></svg>'}</button><span class="tool-divider"></span><div class="mode-toggle"><button type="button" class="mode-option selected" data-mode="task">执行任务</button><button type="button" class="mode-option" data-mode="chat">只聊天</button></div></div><div class="composer-submit"><span class="enter-hint">Enter 发送</span><button class="send-button" type="submit" aria-label="发送">${'<svg><use href="#i-send"/></svg>'}</button></div></div></form>
        <div class="suggestion-row"><button class="suggestion-chip" data-prompt="帮我检查当前项目最近的 Git 变更，并说明风险">${icons.check}检查 Git 变更</button><button class="suggestion-chip" data-prompt="梳理这个项目的核心模块和调用关系">${icons.folder}了解一个项目</button><button class="suggestion-chip" data-prompt="帮我实现一个功能，并先给我看执行计划">${icons.spark}实现一个功能</button></div>
      </div>
    </div>
    <div class="home-lower"><div class="home-card"><h3>最近任务</h3>
      <button class="recent-task-row" data-open-session="layout"><span class="recent-task-mark">${icons.spark}</span><span class="recent-task-copy"><strong>桌面端交互重设计</strong><small>正在执行 · 2 / 4 个步骤</small></span><span class="recent-tag">进行中</span></button>
      <button class="recent-task-row" data-open-session="budget"><span class="recent-task-mark">${icons.check}</span><span class="recent-task-copy"><strong>分层预算账本边界检查</strong><small>今天 10:42 · 18 分钟</small></span><span class="recent-tag">已完成</span></button>
      <button class="recent-task-row" data-open-session="ssh"><span class="recent-task-mark">${icons.folder}</span><span class="recent-task-copy"><strong>SSH 诊断流程梳理</strong><small>昨天 · 6 个步骤</small></span><span class="recent-tag">已完成</span></button>
    </div><div class="home-card"><h3>当前项目</h3><div class="project-summary"><span class="summary-folder">${icons.folder}</span><span><strong>ForgeX</strong><small>E:\\ForgeX · main</small></span></div><div class="summary-stats"><span><strong>3</strong> 未提交变更</span><span><strong>4</strong> 最近会话</span><span><strong>已连接</strong> 模型</span></div></div></div>`;
  bindPageInteractions();
}

function renderTasks() {
  const items = [
    ['桌面端交互重设计', '正在执行 · 2 / 4 个步骤', '今天 14:32', '进行中'],
    ['分层预算账本边界检查', '已完成验收 · 质量门禁通过', '今天 10:42', '已完成'],
    ['SSH 诊断流程梳理', '已完成 · 4 个工具调用', '昨天 16:18', '已完成'],
    ['更新桌面端安装说明', '已完成 · 变更 2 个文件', '周二 11:06', '已完成'],
  ];
  $('#tasksView').innerHTML = `<div class="page-heading"><div><h1>任务记录</h1><p>查看执行计划、步骤验证和恢复状态。</p></div><button class="page-primary-button" id="tasksNew"><svg><use href="#i-plus"/></svg>新建任务</button></div><div class="task-table"><div class="table-head"><span>任务</span><span>状态</span><span>项目</span><span>更新时间</span></div>${items.map((item, index) => `<div class="task-table-row"><strong>${item[0]}</strong><span class="status-label ${index ? 'done' : ''}">${item[3]}</span><span>ForgeX</span><span>${item[2]}</span></div>`).join('')}</div>`;
  $('#tasksNew').addEventListener('click', () => setView('chat'));
}

function renderGit() {
  const items = [
    ['renderer/App.tsx', '已修改', '+24', '−8'],
    ['renderer/styles.css', '已修改', '+96', '−31'],
    ['renderer/theme.ts', '已修改', '+8', '−2'],
  ];
  $('#gitView').innerHTML = `<div class="page-heading"><div><h1>Git 变更</h1><p>检查当前工作区的文件差异，再决定是否暂存或提交。</p></div><button class="page-primary-button" id="gitRefresh">刷新状态</button></div><div class="git-summary"><svg><use href="#i-branch"/></svg><span>分支 <strong>main</strong></span><span>·</span><span>工作区有 <strong>3 个未提交文件</strong></span><span class="push-status">与远端同步</span></div><div class="git-list">${items.map((item) => `<div class="git-row"><div class="path"><svg><use href="#i-file"/></svg><span>${item[0]}</span></div><span>${item[1]}</span><span class="added">${item[2]}</span><span class="removed">${item[3]}</span></div>`).join('')}</div><div class="git-footer"><button class="ghost-button" id="gitStage">暂存全部</button><button class="page-primary-button" id="gitCommit">提交变更</button></div>`;
  $('#gitRefresh').addEventListener('click', () => showToast('演示页面使用的是静态 Git 示例数据'));
  $('#gitStage').addEventListener('click', () => showToast('演示页面不会修改真实 Git 索引'));
  $('#gitCommit').addEventListener('click', () => showToast('演示页面不会创建真实提交'));
}

function bindPageInteractions() {
  $$('[data-prompt]').forEach((button) => button.addEventListener('click', () => {
    const input = $('[data-home-form] textarea');
    input.value = button.dataset.prompt;
    input.focus();
  }));
  $$('[data-open-session]').forEach((button) => button.addEventListener('click', () => {
    activeSession = button.dataset.openSession;
    updateSession();
    setView('chat');
  }));
  $('[data-home-form]')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const value = $('[data-home-form] textarea').value.trim();
    if (!value) return showToast('先描述你想完成的事情');
    $('#promptInput').value = value;
    setView('chat');
    sendPrompt(value);
  });
  $$('.mode-option').forEach((button) => button.addEventListener('click', () => {
    const parent = button.closest('.mode-toggle');
    activeMode = button.dataset.mode;
    $$('.mode-option', parent).forEach((option) => option.classList.toggle('selected', option === button));
  }));
}

function updateSession() {
  const session = sessionData[activeSession];
  $('#threadTitle').textContent = session.title;
  $('#threadSubtitle').textContent = session.subtitle;
  $$('.session-item').forEach((item) => item.classList.toggle('selected', item.dataset.session === activeSession));
}

function appendMessage(role, text) {
  const message = document.createElement('article');
  message.className = `message ${role === 'user' ? 'user-message' : 'assistant-message'}`;
  message.innerHTML = role === 'user'
    ? `<div class="message-avatar user-avatar">林</div><div class="message-body"><div class="message-author">你 <time>刚刚</time></div><div class="user-bubble">${escapeHtml(text)}</div></div>`
    : `<div class="assistant-avatar">${icons.spark}</div><div class="message-body"><div class="message-author">ForgeX <time>刚刚</time><span class="model-tag">GPT-5.4</span></div><div class="assistant-copy"><p>${escapeHtml(text)}</p></div></div>`;
  $('#messages').append(message);
  $('#messages').scrollTop = $('#messages').scrollHeight;
}

function sendPrompt(value) {
  appendMessage('user', value);
  $('#promptInput').value = '';
  const response = activeMode === 'task'
    ? '收到。我会先整理任务步骤，确认风险和验证方式，再开始执行。这里是交互演示，不会调用本地 Agent。'
    : '收到，我们可以先把目标、限制条件和预期结果聊清楚。这里是交互演示，不会连接本地 Agent。';
  setTimeout(() => appendMessage('assistant', response), 220);
  showToast(activeMode === 'task' ? '演示任务已加入对话' : '演示消息已发送');
}

$$('.nav-item').forEach((item) => item.addEventListener('click', () => setView(item.dataset.view)));
$$('.session-item').forEach((item) => item.addEventListener('click', () => {
  activeSession = item.dataset.session;
  updateSession();
  setView('chat');
}));
$('#newTask').addEventListener('click', () => setView('home'));
$('#projectSwitcher').addEventListener('click', () => showToast('原型当前展示 ForgeX 项目'));
$('#toggleDetails').addEventListener('click', () => $('#detailsPanel').classList.toggle('visible'));
$('#collapseActivity').addEventListener('click', () => $('#activityBlock').classList.toggle('activity-collapsed'));
$('#permissionInfo').addEventListener('click', () => showToast('演示权限：仅允许在当前工作区内写入'));
$('#composerForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const value = $('#promptInput').value.trim();
  if (!value) return showToast('先描述你想完成的事情');
  sendPrompt(value);
});
$('#promptInput').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    $('#composerForm').requestSubmit();
  }
});
$$('.mode-option').forEach((button) => button.addEventListener('click', () => {
  activeMode = button.dataset.mode;
  $$('.mode-option').forEach((option) => option.classList.toggle('selected', option.dataset.mode === activeMode));
}));
$('#sessionSearch').addEventListener('input', (event) => {
  const query = event.target.value.trim().toLocaleLowerCase();
  let visibleCount = 0;
  $$('.session-item').forEach((item) => {
    const visible = item.textContent.toLocaleLowerCase().includes(query);
    item.hidden = !visible;
    if (visible) visibleCount += 1;
  });
  $('#sessionEmpty').style.display = visibleCount ? 'none' : 'block';
});
$$('[data-view="git"], .review-link, .file-count').forEach((button) => button.addEventListener('click', () => setView('git')));
$$('[data-view="chat"]').forEach((button) => button.addEventListener('click', () => setView('chat')));

document.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    setView('home');
  } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
    event.preventDefault();
    $('#sessionSearch').focus();
  } else if (event.key === 'Escape') {
    $('#detailsPanel').classList.remove('visible');
  }
});
