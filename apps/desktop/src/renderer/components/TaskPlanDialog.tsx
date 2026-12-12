import type { DesktopTaskPlan } from '../../shared/desktop-api.js';

export function TaskPlanDialog(props: { plan: DesktopTaskPlan; onResolve(decision: 'approve' | 'reject'): void }) {
  return (
    <div className="modal-backdrop task-plan-backdrop">
      <section className="task-plan-dialog" role="dialog" aria-modal="true" aria-labelledby="task-plan-title">
        <div className="dialog-context">计划审批 · 批准后才会修改项目</div>
        <h2 id="task-plan-title">审阅任务计划</h2>
        <p className="task-plan-goal">{props.plan.userRequest}</p>
        <ol className="task-plan-steps">
          {props.plan.steps.map((step) => <li key={step.stepId}>
            <div><strong>{step.description}</strong><span className={`task-risk ${step.riskLevel}`}>{step.riskLevel}</span></div>
            <p>{step.stepId}{step.dependencies.length ? ` · 依赖 ${step.dependencies.join(', ')}` : ''}</p>
            <small>工具：{step.requiredTools.join(', ') || '无'} · 验收：{step.verification || '自动'}</small>
          </li>)}
        </ol>
        {props.plan.requirementDraft && <section className="task-requirements-draft">
          <h3>需求验收草案 · 待确认</h3>
          <p>{props.plan.requirementDraft.ready ? '就绪分析通过' : props.plan.requirementDraft.reasons.join('；')}</p>
          <ol>{props.plan.requirementDraft.criteria.map((criterion, index) => <li key={`${index}:${criterion.description}`}>
            <strong>{criterion.description}</strong>
            <small>{criterion.testable ? '可自动化验证' : '需人工判断'} · {criterion.verificationMethod}</small>
          </li>)}</ol>
        </section>}
        <div className="setup-actions">
          <button type="button" className="secondary-button" onClick={() => props.onResolve('reject')}>拒绝计划</button>
          <button type="button" className="send-button" onClick={() => props.onResolve('approve')}>批准并执行</button>
        </div>
      </section>
    </div>
  );
}
