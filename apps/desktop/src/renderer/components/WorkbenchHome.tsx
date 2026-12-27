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
        <h1>{props.project ? '今天想推进什么？' : '有什么想做的？'}</h1>
        <p>{props.project
          ? props.project.remote
            ? `围绕 ${props.project.name} 提问或讨论。远端项目暂不支持桌面任务执行。`
            : `在 ${props.project.name} 中写下要完成的事。ForgeX 会先给出计划，等你确认后再执行和验收。`
          : '可以直接提问。选择本机项目后，也能从同一个输入安排代码任务。'}</p>
        <div className="home-composer">
          <form className="composer home-composer-form" onSubmit={submit}>
            <textarea value={props.prompt} onChange={(event) => props.onPromptChange(event.target.value)} rows={2}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder={props.project?.remote ? '输入问题或要讨论的内容…' : '输入问题或描述要完成的事…'}
              aria-label="消息或任务内容" disabled={props.busy || !props.modelConfigured} />
            <div className="composer-footer">
              <div className="composer-tools">
                <span className="home-project-context"><Icon name={props.project ? 'folder' : 'chat'} />{props.project?.name ?? '未选择项目'}</span>
                <span className="tool-divider" />
                <span className="home-task-hint">{props.project?.remote ? '远端项目仅支持对话' : props.project ? '计划确认后开始执行' : '选择本机项目可运行任务'}</span>
              </div>
              <div className="composer-submit">
                <button className="text-button home-chat-link" type="button" onClick={props.onChooseProject}>
                  {props.project ? '切换项目' : '选择项目'}
                </button>
                <span className="enter-hint">Enter 发送</span>
                <button className="send-button icon-send-button" type="submit" disabled={!props.prompt.trim() || props.busy || !props.modelConfigured}
                  aria-label="发送消息或任务"><Icon name="send" /></button>
              </div>
            </div>
          </form>
          {props.project?.remote && <p className="home-model-hint">此工作区只用于讨论，不会通过 SSH 操作远端文件或运行命令。</p>}
          <div className="suggestion-row">
            {[
              ['检查 Git 变更', '帮我检查当前项目的 Git 变更，并说明需要关注的风险。', 'git'],
              ['了解一个项目', '梳理当前项目的主要模块和关键调用关系。', 'folder'],
              ['实现一个功能', '帮我实现一个功能，并先给我看执行计划。', 'spark'],
            ].map(([label, prompt, icon]) => <button className="suggestion-chip" key={label} onClick={() => {
              props.onPromptChange(prompt);
            }}><Icon name={icon as 'git' | 'folder' | 'spark'} />{label}</button>)}
          </div>
        </div>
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
