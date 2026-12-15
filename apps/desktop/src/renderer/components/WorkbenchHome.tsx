import type { FormEvent } from 'react';
import type { DesktopTaskRunSummary, ProjectSelection } from '../../shared/desktop-api.js';
import { Icon } from './Icon.js';

interface WorkbenchHomeProps {
  project: ProjectSelection | null;
  taskRuns: DesktopTaskRunSummary[];
  prompt: string;
  mode: 'task' | 'chat';
  busy: boolean;
  modelConfigured: boolean;
  onPromptChange(value: string): void;
  onModeChange(mode: 'task' | 'chat'): void;
  onSubmit(prompt: string, mode: 'task' | 'chat'): void;
  onChooseProject(): void;
  onOpenTasks(runId?: string): void;
}

const statusLabels: Record<string, string> = {
  planned: '待执行', running: '进行中', completed: '已完成', failed: '失败', blocked: '需核对',
  unverified: '待验收', aborted: '已取消', invalid_plan: '计划无效',
};

export function WorkbenchHome(props: WorkbenchHomeProps) {
  const location = props.project
    ? props.project.remote ? `${props.project.remote.hostName}:${props.project.remote.remoteRoot}` : props.project.path
    : '';
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const prompt = props.prompt.trim();
    if (prompt && !props.busy) props.onSubmit(prompt, props.mode);
  };

  return (
    <section className="home-view">
      <div className="home-intro">
        <div className="home-orbit"><Icon name="spark" /></div>
        <h1>{props.project ? '今天想先推进什么？' : '从一个项目开始'}</h1>
        <p>{props.project
          ? `在 ${props.project.name} 中描述目标，ForgeX 会先给出计划，再按步骤执行和验证。`
          : '选择本机项目文件夹，ForgeX 会在现有权限和沙箱设置下协助你工作。'}</p>
        {!props.project
          ? <button className="home-select-project" onClick={props.onChooseProject}>选择项目文件夹</button>
          : <div className="home-composer">
            <form className="composer home-composer-form" onSubmit={submit}>
              <textarea value={props.prompt} onChange={(event) => props.onPromptChange(event.target.value)} rows={2}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }}
                placeholder="描述一个任务，或直接提问…" aria-label="描述任务或提问" disabled={props.busy || !props.modelConfigured} />
              <div className="composer-footer">
                <div className="composer-tools">
                  <span className="home-project-context"><Icon name="folder" />{props.project.name}</span>
                  <span className="tool-divider" />
                  <div className="mode-toggle" role="group" aria-label="工作模式">
                    <button type="button" className={`mode-option ${props.mode === 'task' ? 'selected' : ''}`} aria-pressed={props.mode === 'task'} onClick={() => props.onModeChange('task')}>执行任务</button>
                    <button type="button" className={`mode-option ${props.mode === 'chat' ? 'selected' : ''}`} aria-pressed={props.mode === 'chat'} onClick={() => props.onModeChange('chat')}>只聊天</button>
                  </div>
                </div>
                <div className="composer-submit">
                  <span className="enter-hint">Enter 发送</span>
                  <button className="send-button" type="submit" disabled={!props.prompt.trim() || props.busy || !props.modelConfigured} aria-label={props.mode === 'task' ? '生成任务计划' : '发送消息'}><Icon name="send" /></button>
                </div>
              </div>
            </form>
            {!props.modelConfigured && <p className="home-model-hint">先在右上角连接模型，再开始对话或任务。</p>}
            <div className="suggestion-row">
              {[
                ['检查 Git 变更', '帮我检查当前项目的 Git 变更，并说明需要关注的风险。', 'git'],
                ['了解一个项目', '梳理当前项目的主要模块和关键调用关系。', 'folder'],
                ['实现一个功能', '帮我实现一个功能，并先给我看执行计划。', 'spark'],
              ].map(([label, prompt, icon]) => <button className="suggestion-chip" key={label} onClick={() => {
                props.onPromptChange(prompt);
                props.onModeChange('task');
              }}><Icon name={icon as 'git' | 'folder' | 'spark'} />{label}</button>)}
            </div>
          </div>}
      </div>

      <div className="home-lower">
        <section className="home-card">
          <div className="home-card-heading"><h2>最近任务</h2><button className="text-button" onClick={() => props.onOpenTasks()}>查看全部</button></div>
          {props.taskRuns.length === 0
            ? <div className="home-empty-task"><Icon name="clock" /><span>当前项目还没有任务记录</span></div>
            : props.taskRuns.slice(0, 3).map((run) => <button className="recent-task-row" key={run.runId} onClick={() => props.onOpenTasks(run.runId)} title={run.runId}>
              <span className={`recent-task-mark ${run.status}`}>{run.status === 'completed' ? <Icon name="check" /> : <Icon name="spark" />}</span>
              <span className="recent-task-copy"><strong>{run.prompt || run.runId}</strong><small>{new Date(run.updatedAt).toLocaleString()}</small></span>
              <span className={`recent-tag ${run.status}`}>{statusLabels[run.status] ?? run.status}</span>
            </button>)}
        </section>
        <section className="home-card project-card">
          <div className="home-card-heading"><h2>当前项目</h2>{props.project && <span className="project-ready"><i />已连接</span>}</div>
          {props.project
            ? <><div className="project-summary"><span className="summary-folder"><Icon name="folder" /></span><span><strong>{props.project.name}</strong><small title={location}>{location}</small></span></div>
              <div className="summary-stats"><span><strong>{props.taskRuns.length}</strong> 个任务</span><span><strong>{props.project.remote ? '远端 SSH' : '本地'}</strong> 工作区</span></div></>
            : <p className="project-empty-copy">选择项目后可开始对话、创建任务并查看 Git 变更。</p>}
        </section>
      </div>
    </section>
  );
}
