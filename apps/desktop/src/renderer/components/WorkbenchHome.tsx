import type { FormEvent } from 'react';
import type { DesktopTaskRunSummary, ProjectSelection } from '../../shared/desktop-api.js';
import { Icon } from './Icon.js';

interface WorkbenchHomeProps {
  project: ProjectSelection | null;
  taskRuns: DesktopTaskRunSummary[];
  prompt: string;
  busy: boolean;
  modelConfigured: boolean;
  onPromptChange(value: string): void;
  onSubmit(prompt: string): void;
  onOpenChat(): void;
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
    if (prompt && !props.busy) props.onSubmit(prompt);
  };

  return (
    <section className="home-view">
      <div className="home-intro">
        <div className="home-orbit"><Icon name="spark" /></div>
        <h1>{props.project ? '今天想先推进什么？' : '想聊点什么？'}</h1>
        <p>{props.project
          ? `在 ${props.project.name} 中写下要完成的事。ForgeX 会先给出计划，等你确认后再执行和验收。`
          : '纯聊天不需要选项目。要读取或修改代码时，再选择项目并新建任务。'}</p>
        {!props.project
          ? <div className="home-empty-actions">
            <button className="home-start-chat" onClick={props.onOpenChat}>开始纯聊天</button>
            <button className="home-select-project" onClick={props.onChooseProject}>选择项目文件夹</button>
          </div>
          : <div className="home-composer">
            <form className="composer home-composer-form" onSubmit={submit}>
              <textarea value={props.prompt} onChange={(event) => props.onPromptChange(event.target.value)} rows={2}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }}
                placeholder="输入要完成的事…" aria-label="任务内容" disabled={props.busy || !props.modelConfigured || Boolean(props.project.remote)} />
              <div className="composer-footer">
                <div className="composer-tools">
                  <span className="home-project-context"><Icon name="folder" />{props.project.name}</span>
                  <span className="tool-divider" />
                  <span className="home-task-hint">生成计划后等待确认</span>
                </div>
                <div className="composer-submit">
                  <button className="text-button home-chat-link" type="button" onClick={props.onOpenChat}>去聊天</button>
                  <span className="enter-hint">Enter 开始</span>
                  <button className="send-button" type="submit" disabled={!props.prompt.trim() || props.busy || !props.modelConfigured || Boolean(props.project.remote)} aria-label="开始任务"><Icon name="send" /></button>
                </div>
              </div>
            </form>
            {!props.modelConfigured && <p className="home-model-hint">先在右上角连接模型，再开始聊天或任务。</p>}
            {props.project.remote && <p className="home-model-hint">远端项目暂不支持任务执行；纯聊天不会操作项目。</p>}
            <div className="suggestion-row">
              {[
                ['检查 Git 变更', '帮我检查当前项目的 Git 变更，并说明需要关注的风险。', 'git'],
                ['了解一个项目', '梳理当前项目的主要模块和关键调用关系。', 'folder'],
                ['实现一个功能', '帮我实现一个功能，并先给我看执行计划。', 'spark'],
              ].map(([label, prompt, icon]) => <button className="suggestion-chip" key={label} onClick={() => {
                props.onPromptChange(prompt);
              }}><Icon name={icon as 'git' | 'folder' | 'spark'} />{label}</button>)}
            </div>
          </div>}
      </div>

      <div className="home-lower">
        <section className="home-card">
          <div className="home-card-heading"><h2>最近任务</h2>{props.project && <button className="text-button" onClick={() => props.onOpenTasks()}>查看全部</button>}</div>
          {props.taskRuns.length === 0
            ? <div className="home-empty-task"><Icon name="clock" /><span>{props.project ? '当前项目还没有任务记录' : '选择项目后，任务记录会显示在这里。'}</span></div>
            : props.taskRuns.slice(0, 3).map((run) => <button className="recent-task-row" key={run.runId} onClick={() => props.onOpenTasks(run.runId)} title={run.runId}>
              <span className={`recent-task-mark ${run.status}`}>{run.status === 'completed' ? <Icon name="check" /> : <Icon name="spark" />}</span>
              <span className="recent-task-copy"><strong>{run.prompt || run.runId}</strong><small>{new Date(run.updatedAt).toLocaleString()}</small></span>
              <span className={`recent-tag ${run.status}`}>{statusLabels[run.status] ?? run.status}</span>
            </button>)}
        </section>
        <section className="home-card project-card">
          <div className="home-card-heading"><h2>{props.project ? '当前项目' : '项目工作区'}</h2>{props.project && <span className="project-ready"><i />已连接</span>}</div>
          {props.project
            ? <><div className="project-summary"><span className="summary-folder"><Icon name="folder" /></span><span><strong>{props.project.name}</strong><small title={location}>{location}</small></span></div>
              <div className="summary-stats"><span><strong>{props.taskRuns.length}</strong> 个任务</span><span><strong>{props.project.remote ? '远端 SSH' : '本地'}</strong> 工作区</span></div></>
            : <p className="project-empty-copy">选择项目后，可在这里查看工作区信息和 Git 变更。</p>}
        </section>
      </div>
    </section>
  );
}
