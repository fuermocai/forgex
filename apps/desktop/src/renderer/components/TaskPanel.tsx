import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { DesktopEvent, DesktopTaskDetail, DesktopTaskPlan, DesktopTaskRunSummary, DesktopTaskStatus, DesktopTaskWorktreeDiff } from '../../shared/desktop-api.js';
import { FileChanges } from './FileChanges.js';
import { Icon } from './Icon.js';

export function TaskPanel(props: {
  projectPath: string;
  busy: boolean;
  fileChanges: Extract<DesktopEvent, { type: 'task:file-changes' }> | null;
  initialPrompt?: string;
  onInitialPromptConsumed?(): void;
  focusComposer: boolean;
  onFocusComposerConsumed(): void;
  selectedRunId: string | null;
  onSelectedRunIdChange(runId: string | null): void;
}) {
  const [runs, setRuns] = useState<DesktopTaskRunSummary[]>([]);
  const [detail, setDetail] = useState<DesktopTaskDetail | null>(null);
  const [prompt, setPrompt] = useState('');
  const [taskGoal, setTaskGoal] = useState('');
  const [draftPlan, setDraftPlan] = useState<DesktopTaskPlan | null>(null);
  const [resultMessage, setResultMessage] = useState('');
  const [resultStatus, setResultStatus] = useState<DesktopTaskStatus | 'rejected' | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [planPendingApproval, setPlanPendingApproval] = useState(false);
  const [resetBudget, setResetBudget] = useState(false);
  const [phase, setPhase] = useState('就绪');
  const [activity, setActivity] = useState<string[]>([]);
  const [note, setNote] = useState('');
  const [diff, setDiff] = useState<DesktopTaskWorktreeDiff | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const promptRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!props.initialPrompt) return;
    setPrompt(props.initialPrompt);
    props.onInitialPromptConsumed?.();
  }, [props.initialPrompt, props.onInitialPromptConsumed]);

  useEffect(() => {
    if (!props.focusComposer) return;
    if (!props.busy) {
      promptRef.current?.focus();
      setTaskGoal('');
      setDetail(null);
      setDraftPlan(null);
      setResultMessage('');
      setResultStatus(null);
      setDetailsOpen(false);
    }
    props.onFocusComposerConsumed();
  }, [props.busy, props.focusComposer, props.onFocusComposerConsumed]);

  const refreshRuns = useCallback(async () => {
    setRuns(await window.forgex.listTasks());
  }, []);

  const refreshDetail = useCallback(async (runId: string) => {
    setDetail(await window.forgex.getTaskDetail(runId));
  }, []);

  useEffect(() => {
    setError('');
    setDetail(null);
    void window.forgex.listTasks()
      .then((nextRuns) => {
        setRuns(nextRuns);
      })
      .catch((reason: unknown) => setError(messageOf(reason)));

    return window.forgex.onEvent((event) => {
      switch (event.type) {
        case 'task:started':
          setPhase(event.runId ? `正在恢复 ${event.runId}` : '正在生成计划');
          setActivity([]);
          setDraftPlan(null);
          setPlanPendingApproval(false);
          setResultMessage('');
          setResultStatus(null);
          setDetailsOpen(false);
          setError('');
          if (event.runId) props.onSelectedRunIdChange(event.runId);
          break;
        case 'task:run-created':
          props.onSelectedRunIdChange(event.runId);
          void refreshRuns().catch((reason: unknown) => setError(messageOf(reason)));
          break;
        case 'task:planned':
          setDraftPlan(event.plan);
          setPlanPendingApproval(false);
          setPhase('计划已生成，未执行');
          break;
        case 'task:plan':
          setDraftPlan(event.plan);
          setPlanPendingApproval(true);
          setPhase('等待你确认执行计划');
          break;
        case 'task:phase':
          setPhase(event.message);
          setPlanPendingApproval(false);
          break;
        case 'task:step':
          setActivity((current) => [...current.slice(-10), `${event.step.description} · ${event.step.status}${event.step.verificationPassed ? ' · 验收通过' : ''}`]);
          void refreshDetail(event.runId).catch(() => undefined);
          break;
        case 'task:finished':
          setPhase(event.message);
          setPlanPendingApproval(false);
          setResultMessage(event.message);
          setResultStatus(event.status);
          if (event.runId) {
            props.onSelectedRunIdChange(event.runId);
            void refreshDetail(event.runId).catch((reason: unknown) => setError(messageOf(reason)));
          }
          void refreshRuns().catch((reason: unknown) => setError(messageOf(reason)));
          break;
        default:
          break;
      }
    });
  }, [props.onSelectedRunIdChange, props.projectPath, refreshDetail, refreshRuns]);

  useEffect(() => {
    if (!props.selectedRunId) {
      setDetail(null);
      setTaskGoal('');
      return;
    }
    setDetail(null);
    void refreshDetail(props.selectedRunId).catch((reason: unknown) => setError(messageOf(reason)));
  }, [props.selectedRunId, refreshDetail]);

  useEffect(() => {
    setResetBudget(false);
  }, [props.selectedRunId]);

  const start = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const goal = prompt.trim();
    if (!goal || props.busy || loading) return;
    setLoading(true);
    setError('');
    setTaskGoal(goal);
    setActivity([]);
    setDraftPlan(null);
    setPlanPendingApproval(false);
    setResultMessage('');
    setResultStatus(null);
    setDetailsOpen(false);
    setDetail(null);
    setDiff(null);
    try {
      await window.forgex.startTask({ prompt: goal });
      setPrompt('');
    } catch (reason) {
      setTaskGoal('');
      if (props.selectedRunId) void refreshDetail(props.selectedRunId).catch(() => undefined);
      setError(messageOf(reason));
    } finally {
      setLoading(false);
    }
  };

  const resume = async () => {
    if (!detail || props.busy) return;
    setError('');
    try {
      await window.forgex.resumeTask({ runId: detail.run.runId, resetBudget });
      setResetBudget(false);
    } catch (reason) {
      setError(messageOf(reason));
    }
  };

  const reconcile = async (stepId: string, decision: 'confirm_done' | 'confirm_retry' | 'block') => {
    if (!detail || props.busy) return;
    setError('');
    try {
      const next = await window.forgex.reconcileTask({
        runId: detail.run.runId,
        stepId,
        decision,
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      setDetail(next);
      setNote('');
      await refreshRuns();
    } catch (reason) {
      setError(messageOf(reason));
    }
  };

  const showDiff = async () => {
    if (!detail) return;
    setError('');
    try {
      setDiff(await window.forgex.getTaskDiff(detail.run.runId));
    } catch (reason) {
      setError(messageOf(reason));
    }
  };

  const cleanWorktree = async (force: boolean) => {
    if (!detail || props.busy) return;
    if (force && !window.confirm('这会永久删除 worktree 中尚未提交的改动。确认继续？')) return;
    setError('');
    try {
      await window.forgex.cleanTaskWorktree({ runId: detail.run.runId, force });
      setDiff(null);
      await refreshRuns();
      await refreshDetail(detail.run.runId);
    } catch (reason) {
      setError(messageOf(reason));
    }
  };

  const displayedGoal = taskGoal || detail?.run.prompt || '';
  const detailIsFinished = detail !== null && detail.run.status !== 'running' && detail.run.status !== 'planned';
  const displayedResult = resultMessage || (detailIsFinished ? detail?.run.finalMessage ?? '' : '');
  const displayedStatus = resultStatus ?? (detailIsFinished ? detail?.run.status ?? null : null);
  const planRejected = displayedStatus === 'rejected';
  const statusLabel: Record<DesktopTaskStatus | 'rejected', string> = {
    planned: '等待执行', running: '执行中', completed: '已完成', failed: '未完成', blocked: '等待核对',
    unverified: '验收未通过', aborted: '已取消', invalid_plan: '计划无效', rejected: '计划已拒绝',
  };

  return (
    <section className="task-panel">
      <div className="task-main">
        <div className="task-conversation">
          <div className="task-conversation-feed">
            {!displayedGoal && !draftPlan && activity.length === 0 && <div className="task-empty"><div className="home-orbit"><Icon name="spark" /></div><h1>要完成什么？</h1><p>在下面写一句话。ForgeX 会先生成计划，等你确认后执行和验收。</p></div>}
            {displayedGoal && <article className="message user-message"><div className="message-avatar user-avatar">你</div><div className="message-body"><div className="message-author">你</div><div className="user-bubble">{displayedGoal}</div></div></article>}
            {props.busy && <article className="message assistant-message task-progress-message" aria-live="polite">
              <div className="message-avatar assistant-avatar"><Icon name="spark" /></div>
              <div className="message-body"><div className="message-author">ForgeX</div><div className="assistant-copy">
                <p className="task-progress-copy">{phase}</p>
                {activity.length > 0 && <ol className="task-progress-list">{activity.slice(-5).map((item, index) => <li key={`${index}:${item}`}>{item}</li>)}</ol>}
              </div></div>
            </article>}
            {props.fileChanges && (!props.selectedRunId || props.selectedRunId === props.fileChanges.runId) &&
              <FileChanges key={props.fileChanges.runId} changes={props.fileChanges.changes} />}
            {draftPlan && <article className="message assistant-message task-plan-message">
              <div className="message-avatar assistant-avatar"><Icon name="spark" /></div>
              <div className="message-body"><div className="message-author">ForgeX</div><div className="assistant-copy">
                <p className="task-plan-intro">{planRejected ? '这份计划已拒绝，步骤没有执行。' : planPendingApproval ? '计划已整理好，请在确认窗口查看步骤并决定是否执行。' : '任务会按这份计划执行，结果会显示在这里。'}</p>
                <section className="task-plan-card" aria-label="任务计划">
                  <div className="task-plan-heading"><strong>{draftPlan.steps.length} 个执行步骤</strong><span>{planRejected ? '已拒绝' : planPendingApproval ? '等待确认' : '计划已生成'}</span></div>
                  <ol>{draftPlan.steps.map((step) => <li key={step.stepId}><span>{step.description}</span><small>{step.verification || '自动验收'}</small></li>)}</ol>
                  {draftPlan.requirementDraft && <details className="task-plan-requirements">
                    <summary>验收条件</summary>
                    <p>{draftPlan.requirementDraft.ready ? '验收条件已就绪' : draftPlan.requirementDraft.reasons.join('；')}</p>
                    <ul>{draftPlan.requirementDraft.criteria.map((criterion) => <li key={criterion.description}>{criterion.description} · {criterion.verificationMethod}</li>)}</ul>
                  </details>}
                </section>
              </div></div>
            </article>}
            {(displayedResult || displayedStatus) && <article className="message assistant-message task-result-message">
              <div className="message-avatar assistant-avatar"><Icon name={displayedStatus === 'completed' ? 'check' : 'spark'} /></div>
              <div className="message-body"><div className="message-author">ForgeX</div><div className="assistant-copy">
                {displayedStatus && <p className={`task-result-status ${displayedStatus}`}>{statusLabel[displayedStatus]}</p>}
                <p>{displayedResult || '任务已结束。'}</p>
              </div></div>
            </article>}
            {error && <p className="inline-error task-error">{error}</p>}

            {detail && <div className="task-details-area">
              <button type="button" className="task-details-toggle" aria-expanded={detailsOpen} onClick={() => setDetailsOpen((open) => !open)}>
                {detailsOpen ? '收起执行详情' : '查看执行详情'}
              </button>
              {detailsOpen && <div className="task-details-content">
                <TaskDetailView detail={detail} busy={props.busy} note={note} onNote={setNote}
                  resetBudget={resetBudget} onResetBudget={setResetBudget}
                  onResume={() => void resume()} onReconcile={(id, decision) => void reconcile(id, decision)}
                  onDiff={() => void showDiff()} onClean={() => void cleanWorktree(false)} />
                {diff && <section className="task-diff">
                  <header><div><strong>{diff.branch}</strong><span>{diff.path}</span></div><button type="button" className="secondary-button" onClick={() => setDiff(null)}>关闭</button></header>
                  <p>{diff.files.length} 个文件 · {diff.untrackedCount} 个未跟踪文件{diff.patchTruncated ? ' · 差异已截断' : ''}</p>
                  <ul className="task-diff-files">{diff.files.map((file) => <li key={file.path}><code>{file.code}</code> {file.path}</li>)}</ul>
                  <pre>{diff.patch || '没有已跟踪文件的差异；未跟踪文件只显示在文件列表中。'}</pre>
                  {diff.files.length > 0 && <button type="button" className="danger-action task-force-clean" onClick={() => void cleanWorktree(true)}>丢弃 worktree 改动并清理</button>}
                </section>}
              </div>}
            </div>}
          </div>
          <form className="task-chat-composer" onSubmit={(event) => void start(event)}>
            <textarea ref={promptRef} value={prompt} onChange={(event) => setPrompt(event.target.value)} rows={2}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder="输入要完成的事…" aria-label="任务内容" disabled={props.busy || loading} />
            <div className="task-chat-composer-footer">
              <span>{props.busy ? phase : '输入内容即创建任务'}</span>
              {props.busy
                ? <button type="button" className="cancel-button" onClick={() => void window.forgex.cancelTask()}>取消任务</button>
                : <button className="send-button icon-send-button" type="submit" disabled={!prompt.trim() || loading} aria-label="开始任务">{loading ? '提交中…' : <Icon name="send" />}</button>}
            </div>
          </form>
        </div>
      </div>

      <aside className="task-history">
        <div className="task-history-heading"><h2>任务记录</h2><button type="button" className="secondary-button" onClick={() => void refreshRuns()}>刷新</button></div>
        {runs.length === 0 ? <p className="sidebar-empty">当前项目还没有任务记录</p> : runs.map((run) => (
          <button key={run.runId} type="button" className={`task-run-row ${props.selectedRunId === run.runId ? 'selected' : ''}`}
            onClick={() => { setTaskGoal(''); setResultMessage(''); setResultStatus(null); setDetailsOpen(false); setDiff(null); props.onSelectedRunIdChange(run.runId); }} title={run.runId}>
            <span className={`task-status ${run.status}`}>{run.status}</span>
            <strong>{run.prompt || run.runId}</strong>
            <small>{run.createdAt.replace('T', ' ').slice(0, 16)} · {run.isolation === 'worktree' ? 'worktree' : '原地'}</small>
          </button>
        ))}
      </aside>
    </section>
  );
}

function TaskDetailView(props: {
  detail: DesktopTaskDetail;
  busy: boolean;
  note: string;
  onNote(value: string): void;
  resetBudget: boolean;
  onResetBudget(value: boolean): void;
  onResume(): void;
  onReconcile(stepId: string, decision: 'confirm_done' | 'confirm_retry' | 'block'): void;
  onDiff(): void;
  onClean(): void;
}) {
  const { run, analysis } = props.detail;
  const canResume = analysis.verdict === 'resumable' && !props.busy;
  return (
    <section className="task-detail">
      <header className="task-detail-header">
        <div><span className={`task-status ${run.status}`}>{run.status}</span><code>{run.runId}</code></div>
        {canResume && <div className="task-resume-actions">
          {!props.detail.budgetSnapshotAvailable && <label title="仅用于没有预算快照的旧任务；恢复前请先核对已记录用量。">
            <input type="checkbox" checked={props.resetBudget} onChange={(event) => props.onResetBudget(event.target.checked)} />重置预算
          </label>}
          <button type="button" className="send-button" onClick={props.onResume}>安全恢复</button>
        </div>}
      </header>
      <p className="task-diagnosis">{analysis.message}</p>
      <div className="task-metrics">
        <span>{run.modelCalls} 次模型调用</span><span>{run.toolCalls} 次工具调用</span><span>{run.totalTokens.toLocaleString()} tokens</span>
        <span>{run.durationMs === null ? '耗时未记录' : `${Math.round(run.durationMs / 1000)} 秒`}</span>
        <span>用量：{run.metricsSource}</span>
      </div>
      {analysis.blockers.length > 0 && <ul className="task-blockers">{analysis.blockers.map((blocker) => <li key={blocker}>{blocker}</li>)}</ul>}
      {props.detail.plan && <ol className="task-steps">
        {props.detail.plan.steps.map((planned) => {
          const step = props.detail.steps.find((item) => item.stepId === planned.stepId);
          const needsReview = analysis.reconcileStepIds.includes(planned.stepId);
          return <li key={planned.stepId}>
            <div className="task-step-heading"><span className={`task-step-state ${step?.status ?? 'pending'}`} /><strong>{planned.description}</strong><code>{step?.status ?? 'pending'}</code></div>
            <p>{planned.stepId} · 风险 {planned.riskLevel} · 验收 {planned.verification || '自动'}</p>
            <small>工具：{planned.requiredTools.join(', ') || '无'}{planned.dependencies.length ? ` · 依赖：${planned.dependencies.join(', ')}` : ''}</small>
            {step?.verificationReason && <small>验收记录：{step.verificationReason}</small>}
            {step?.failureReason && <small className="task-failure">失败：{step.failureReason}</small>}
            {needsReview && <div className="task-reconcile">
              <label>核对说明<input value={props.note} onChange={(event) => props.onNote(event.target.value)} maxLength={2000} placeholder="记录你检查过的外部状态（可选）" /></label>
              <div>
                <button type="button" onClick={() => props.onReconcile(planned.stepId, 'confirm_done')} disabled={props.busy}>已检查：确认完成</button>
                <button type="button" onClick={() => props.onReconcile(planned.stepId, 'confirm_retry')} disabled={props.busy}>已检查：允许重试</button>
                <button type="button" className="secondary-button" onClick={() => props.onReconcile(planned.stepId, 'block')} disabled={props.busy}>保持阻塞</button>
              </div>
            </div>}
          </li>;
        })}
      </ol>}
      {props.detail.gates.map((gate, index) => <section className="task-gate" key={`${gate.kind}:${index}`}>
        <h3>质量门禁：{gate.finalMessage}</h3>
        {gate.stages.map((stage) => <div key={stage.name} className={`task-gate-stage ${stage.note ? 'skipped' : stage.passed ? 'passed' : 'failed'}`}>
          <span>{stage.note ? '跳过' : stage.passed ? '通过' : '未通过'}</span><strong>{stage.name}</strong><small>{Math.round(stage.durationMs)} ms</small>
          {stage.note && <pre>{stage.note}</pre>}
          {stage.failureSummary && <pre>{stage.failureSummary}</pre>}
        </div>)}
      </section>)}
      {props.detail.worktreeAvailable && run.worktreePath && <div className="task-worktree-actions">
        <p>产物：<code>{run.worktreePath}</code> · 分支 <code>{run.worktreeBranch}</code></p>
        <button type="button" className="secondary-button" onClick={props.onDiff}>查看差异</button>
        {run.status !== 'running' && <button type="button" className="secondary-button" onClick={props.onClean} disabled={props.busy}>清理空 worktree</button>}
      </div>}
    </section>
  );
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}
