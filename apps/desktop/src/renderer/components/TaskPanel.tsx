import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { DesktopEvent, DesktopTaskDetail, DesktopTaskPlan, DesktopTaskRunOptions, DesktopTaskRunSummary, DesktopTaskWorktreeDiff, DesktopWorkflowOption } from '../../shared/desktop-api.js';
import { FileChanges } from './FileChanges.js';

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
  const [workflows, setWorkflows] = useState<DesktopWorkflowOption[]>([]);
  const [detail, setDetail] = useState<DesktopTaskDetail | null>(null);
  const [prompt, setPrompt] = useState('');
  const [workflowId, setWorkflowId] = useState('');
  const [worktree, setWorktree] = useState(false);
  const [requirements, setRequirements] = useState(false);
  const [repair, setRepair] = useState(false);
  const [budget, setBudget] = useState<DesktopTaskRunOptions['budget']>('default');
  const [planOnly, setPlanOnly] = useState(false);
  const [draftPlan, setDraftPlan] = useState<DesktopTaskPlan | null>(null);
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
    if (!props.busy) promptRef.current?.focus();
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
    void Promise.all([window.forgex.listTasks(), window.forgex.listWorkflows()])
      .then(([nextRuns, nextWorkflows]) => {
        setRuns(nextRuns);
        setWorkflows(nextWorkflows);
      })
      .catch((reason: unknown) => setError(messageOf(reason)));

    return window.forgex.onEvent((event) => {
      switch (event.type) {
        case 'task:started':
          setPhase(event.runId ? `正在恢复 ${event.runId}` : '正在生成计划');
          setActivity([]);
          setDraftPlan(null);
          setError('');
          if (event.runId) props.onSelectedRunIdChange(event.runId);
          break;
        case 'task:run-created':
          props.onSelectedRunIdChange(event.runId);
          void refreshRuns().catch((reason: unknown) => setError(messageOf(reason)));
          break;
        case 'task:planned':
          setDraftPlan(event.plan);
          setPhase('计划已生成，未执行');
          break;
        case 'task:plan':
          setDraftPlan(event.plan);
          break;
        case 'task:phase':
          setPhase(event.message);
          setActivity((current) => [...current.slice(-10), `${event.phase} · ${event.message}`]);
          break;
        case 'task:step':
          setActivity((current) => [...current.slice(-10), `步骤 ${event.step.stepId} · ${event.step.status}${event.step.verificationPassed ? ' · 验收通过' : ''}`]);
          void refreshDetail(event.runId).catch(() => undefined);
          break;
        case 'task:finished':
          setPhase(event.message);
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
      return;
    }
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
    const options: DesktopTaskRunOptions = {
      ...(planOnly ? { planOnly: true } : {}),
      ...(workflowId ? { workflowId } : {}),
      ...(worktree ? { worktree: true } : {}),
      ...(requirements ? { requirements: true } : {}),
      ...(repair ? { repair: true } : {}),
      ...(budget ? { budget } : {}),
    };
    try {
      await window.forgex.startTask({ prompt: goal, options });
      setPrompt('');
    } catch (reason) {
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

  return (
    <section className="task-panel">
      <div className="task-main">
        <form className="task-create" onSubmit={(event) => void start(event)}>
          <div className="task-kicker">任务执行</div>
          <h1>写下目标，先审阅计划，再开始执行</h1>
          <textarea ref={promptRef} value={prompt} onChange={(event) => setPrompt(event.target.value)} rows={4}
            placeholder="描述想完成的结果。ForgeX 会先整理步骤和验收方式，等你确认后再执行。" disabled={props.busy || loading} />
          <div className="task-options">
            <div className="task-select-options">
              <label className="task-option-field">工作流
                <select value={workflowId} onChange={(event) => setWorkflowId(event.target.value)} disabled={props.busy || loading}>
                  <option value="">自动规划</option>
                  {workflows.map((workflow) => <option key={workflow.id} value={workflow.id}>{workflow.name}</option>)}
                </select>
              </label>
              <label className="task-option-field">预算
                <select value={budget} onChange={(event) => setBudget(event.target.value as DesktopTaskRunOptions['budget'])} disabled={props.busy || loading}>
                  <option value="default">配置默认值</option>
                  <option value="standard">标准</option>
                  <option value="extended">扩展</option>
                </select>
              </label>
            </div>
            <div className="task-check-options" role="group" aria-label="执行选项">
              <label className="task-check"><input type="checkbox" checked={requirements} onChange={(event) => setRequirements(event.target.checked)} disabled={props.busy || loading} />需求验收草案</label>
              <label className="task-check"><input type="checkbox" checked={repair} onChange={(event) => setRepair(event.target.checked)} disabled={props.busy || loading} />启用一次门禁修复</label>
              <label className="task-check"><input type="checkbox" checked={worktree} onChange={(event) => setWorktree(event.target.checked)} disabled={props.busy || loading} />使用 Git worktree</label>
              <label className="task-check"><input type="checkbox" checked={planOnly} onChange={(event) => setPlanOnly(event.target.checked)} disabled={props.busy || loading} />只生成计划</label>
            </div>
          </div>
          {worktree && <p className="task-caveat">worktree 要求 Git 工作区干净，只隔离文件修改和分支，不替代 OS 沙箱。</p>}
          <div className="task-submit-row">
            <span>{props.busy ? phase : '计划获批后才会开始执行'}</span>
            {props.busy
              ? <button type="button" className="cancel-button" onClick={() => void window.forgex.cancelTask()}>取消任务</button>
              : <button className="send-button" type="submit" disabled={!prompt.trim() || loading}>{loading ? '提交中…' : '生成计划'}</button>}
          </div>
        </form>

        {activity.length > 0 && <section className="task-activity" aria-live="polite">
          <h2>运行进度</h2>
          <ol>{activity.map((item, index) => <li key={`${index}:${item}`}>{item}</li>)}</ol>
        </section>}
        {props.fileChanges && (!props.selectedRunId || props.selectedRunId === props.fileChanges.runId) &&
          <FileChanges key={props.fileChanges.runId} changes={props.fileChanges.changes} />}
        {draftPlan && <section className="task-detail task-plan-preview">
          <div className="task-kicker">计划预览</div><h2>{draftPlan.userRequest}</h2>
          <ol>{draftPlan.steps.map((step) => <li key={step.stepId}>
            <strong>{step.description}</strong><p>{step.stepId} · 风险 {step.riskLevel} · 验收 {step.verification || '自动'}</p>
          </li>)}</ol>
          {draftPlan.requirementDraft && <div className="task-requirements-draft">
            <h3>需求验收草案 · 待确认</h3>
            <p>{draftPlan.requirementDraft.ready ? '就绪分析通过' : draftPlan.requirementDraft.reasons.join('；')}</p>
            <ol>{draftPlan.requirementDraft.criteria.map((criterion, index) => <li key={`${index}:${criterion.description}`}>
              <strong>{criterion.description}</strong><small>{criterion.testable ? '可自动化验证' : '需人工判断'} · {criterion.verificationMethod}</small>
            </li>)}</ol>
          </div>}
        </section>}
        {error && <p className="inline-error task-error">{error}</p>}

        {detail && <TaskDetailView detail={detail} busy={props.busy} note={note} onNote={setNote}
          resetBudget={resetBudget} onResetBudget={setResetBudget}
          onResume={() => void resume()} onReconcile={(id, decision) => void reconcile(id, decision)}
          onDiff={() => void showDiff()} onClean={() => void cleanWorktree(false)} />}
        {diff && <section className="task-diff">
          <header><div><strong>{diff.branch}</strong><span>{diff.path}</span></div><button type="button" className="secondary-button" onClick={() => setDiff(null)}>关闭</button></header>
          <p>{diff.files.length} 个文件 · {diff.untrackedCount} 个未跟踪文件{diff.patchTruncated ? ' · 差异已截断' : ''}</p>
          <ul className="task-diff-files">{diff.files.map((file) => <li key={file.path}><code>{file.code}</code> {file.path}</li>)}</ul>
          <pre>{diff.patch || '没有已跟踪文件的差异；未跟踪文件只显示在文件列表中。'}</pre>
          {diff.files.length > 0 && <button type="button" className="danger-action task-force-clean" onClick={() => void cleanWorktree(true)}>丢弃 worktree 改动并清理</button>}
        </section>}
      </div>

      <aside className="task-history">
        <div className="task-history-heading"><h2>任务记录</h2><button type="button" className="secondary-button" onClick={() => void refreshRuns()}>刷新</button></div>
        {runs.length === 0 ? <p className="sidebar-empty">当前项目还没有任务记录</p> : runs.map((run) => (
          <button key={run.runId} type="button" className={`task-run-row ${props.selectedRunId === run.runId ? 'selected' : ''}`}
            onClick={() => props.onSelectedRunIdChange(run.runId)} title={run.runId}>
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
        <div><span className={`task-status ${run.status}`}>{run.status}</span><h2>{run.prompt || run.runId}</h2><code>{run.runId}</code></div>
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
