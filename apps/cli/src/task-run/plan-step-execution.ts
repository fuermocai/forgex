import type { ExecutionResult, TaskPlan, TaskStep, ToolDispatcher } from '@forgex/core';
import { uuid, type TaskBudgetController } from '@forgex/shared';
import type { VerificationConfig, VerificationCommand } from '../config/verification.js';
import { pickFailureSummary, type QGResult } from './production-quality-gate.js';
import type { GateRepairSummary } from './gate-repair.js';

const LOCAL_TOOLS=new Set(['read_file','list_directory','grep_search','edit_file','edit_file_hashline','write_file','git_status','git_diff']);
const LOCAL_VERIFICATION=new Set(['tool_return_ok','file_exists','file_changed','file_content','git_no_conflict','auto']);
export const CONFIGURED_TEST_TARGET='configured:tests';

export function configuredTest(config:VerificationConfig):VerificationCommand|undefined {
  if(config.auto!==false)return undefined;
  const tests=config.commands.filter(c=>c.name==='tests');
  return tests.length===1?tests[0]:undefined;
}
export function configuredTestDescription(command:VerificationCommand):string {
  return 'Run configured tests: '+JSON.stringify({program:command.program,args:command.args});
}

function matchesTestStep(step:TaskStep,command:VerificationCommand):boolean {
  return step.risk_level==='run' && step.required_tools.length===1 && step.required_tools[0]==='run_command' &&
    step.verification.type==='command_exit_zero' && step.verification.target===CONFIGURED_TEST_TARGET &&
    step.description===configuredTestDescription(command);
}

export function isLocalSourceStep(step:TaskStep):boolean {
  return ['read','modify'].includes(step.risk_level)&&step.required_tools.length>0&&
    step.required_tools.every(t=>LOCAL_TOOLS.has(t))&&LOCAL_VERIFICATION.has(step.verification.type);
}
function isTerminalCommand(step:TaskStep):boolean {
  return step.risk_level==='run'&&step.required_tools.length===1&&step.required_tools[0]==='run_command'&&step.verification.type==='command_exit_zero';
}

/** Isolation does not depend on command normalization. */
export function isLocalCodingPlan(steps:readonly TaskStep[]):boolean {
  const final=steps.at(-1);
  if(!final)return false;
  const local=isTerminalCommand(final)?steps.slice(0,-1):steps;
  return local.length>0&&local.every(isLocalSourceStep)&&
    local.some(s=>s.required_tools.some(t=>['edit_file','edit_file_hashline','write_file'].includes(t)))&&
    (!isTerminalCommand(final)||local.every(s=>!s.dependencies.includes(final.step_id)));
}
export type PlanCompileReason='bound_canonical'|'bound_explicit_argv'|'bound_test_reference'|'nonlocal_plan'|'no_terminal_command'|'ambiguous_test_intent'|'not_configured';
export interface PlanCompilation { reason:PlanCompileReason; isolation:boolean; deterministicStepId:string|null; addedDependencies:number }

/** Narrow matching of simple argv. No model-supplied command is executed. */
function simpleArgv(command:VerificationCommand):string|undefined {
  const tokens=[command.program,...command.args];
  return tokens.every(t=>/^[A-Za-z0-9_./\\:@=-]+$/.test(t))?tokens.join(' '):undefined;
}
function escapeRegex(s:string):string { return s.replace(/[.*+?^$()|[\]\\{}]/g,'\\$&'); }
function explicitTestIntent(description:string,argv:string):boolean {
  const escaped=escapeRegex(argv).replace(/ /g,'[ \\t]+');
  const action='(?:run|execute|运行|执行)\\s*(?:(?:the\\s+)?(?:existing\\s+|public\\s+|regression\\s+|configured\\s+)*(?:tests?|test\\s+command)\\s*(?:(?:with|using)\\s*)?[:：]?\\s*)?';
  const chinese='(?:(?:已有|现有|配置的|公开|回归|公共|指定的)*(?:测试命令|测试|命令)\\s*[:：]?\\s*)?';
  const suffix='(?:\\s*[,，]?\\s*(?:to verify (?:the )?(?:fix|changes|implementation|results?)|to ensure (?:the )?tests pass|验证(?:修复|修改|结果|功能)(?:是否通过|是否正确|正确性|效果)?|确保测试通过))?\\s*[.。]?$';
  return new RegExp('^\\s*'+action+chinese+'(?:'+escaped+'|\\x60'+escaped+'\\x60|"'+escaped+'"|\\x27'+escaped+'\\x27)'+suffix,'i').test(description);
}
function originalRequestsConfiguredTest(userRequest:string,argv:string):boolean {
  return userRequest.split(/\r?\n/).some(line=>explicitTestIntent(line,argv));
}
function simpleTestReference(description:string):boolean {
  return /^(?:(?:run|execute)\s+(?:the\s+)?(?:existing\s+|public\s+|regression\s+|configured\s+)*(?:tests?|test suite|test command)|(?:运行|执行)(?:已有|现有|配置的|公开|公共|回归|指定的)*(?:测试|测试命令|回归测试))\s*[.。]?$/i.test(description.trim());
}

/** Run after DAG validation, before plan creation/approval. Never drop steps. */
export function compileCodingPlan(steps:TaskStep[],command:VerificationCommand|undefined,userRequest:string):PlanCompilation {
  const isolation=isLocalCodingPlan(steps);
  const fallback=(reason:PlanCompileReason):PlanCompilation=>({reason,isolation,deterministicStepId:null,addedDependencies:0});
  if(!command)return {...fallback('not_configured'),isolation:false};
  if(!isolation)return fallback('nonlocal_plan');
  const final=steps.at(-1)!;
  if(!isTerminalCommand(final))return fallback('no_terminal_command');
  const argv=simpleArgv(command);
  let reason:PlanCompileReason;
  if(matchesTestStep(final,command))reason='bound_canonical';
  else if(argv&&explicitTestIntent(final.description,argv))reason='bound_explicit_argv';
  else if(argv&&originalRequestsConfiguredTest(userRequest,argv)&&simpleTestReference(final.description))reason='bound_test_reference';
  else return fallback('ambiguous_test_intent');
  const deps=new Set(final.dependencies);
  const before=deps.size;
  for(const step of steps.slice(0,-1))deps.add(step.step_id);
  final.dependencies=[...deps];
  final.description=configuredTestDescription(command);
  final.verification={type:'command_exit_zero',target:CONFIGURED_TEST_TARGET};
  return {reason,isolation:true,deterministicStepId:final.step_id,addedDependencies:deps.size-before};
}

export function isScopedCodingPlan(plan:TaskPlan,command:VerificationCommand):boolean {
  const final=plan.steps.at(-1);
  if(!final||!isLocalCodingPlan(plan.steps)||!matchesTestStep(final,command))return false;
  const dependencies=new Set(final.dependencies);
  return plan.steps.slice(0,-1).every(s=>dependencies.has(s.step_id));
}

/** Soft reserve for subsequent unfinished local model steps; unused headroom
 * is available when those steps start. Never changes the shared hard limit. */
export function scopedAdmissionReserve(plan:TaskPlan,step:TaskStep,remaining:number):number {
  const later=plan.steps.filter(s=>s.step_id!==step.step_id&&['pending','ready'].includes(s.status)&&isLocalSourceStep(s));
  if(!later.length||!Number.isFinite(remaining)||remaining<=0)return 0;
  const demand=later.reduce((n,s)=>n+(s.risk_level==='modify'?12000:4000),0);
  return Math.max(0,Math.min(demand,Math.floor(remaining*0.45)));
}

/** Reuse only direct, complete read evidence for the exact edit target.
 * The runtime must reread and compare hashes before sending content. */
export function scopedInitialSource(plan:TaskPlan,step:TaskStep):{path:string;expectedHash:string}|undefined{
  if(step.risk_level!=='modify'||step.verification.type!=='file_changed'||!step.verification.target||!step.required_tools.includes('read_file')||!step.required_tools.includes('edit_file'))return undefined;
  const path=step.verification.target;
  const prior=plan.steps.filter(s=>s.status==='completed'&&s.step_id!==step.step_id);
  const observations=prior.flatMap(s=>s.result?.toolResults??[]).filter(t=>t.data&&typeof t.data==='object'&&!Array.isArray(t.data)&&t.data.path===path);
  const latest=observations.at(-1);
  const d=latest?.data;
  if(!latest||latest.toolName!=='read_file'||!latest.ok||latest.truncated||latest.executionState!=='completed'||latest.error||!d||typeof d!=='object'||Array.isArray(d)||d.contentComplete!==true||typeof d.contentHash!=='string'||! /^[a-f0-9]{64}$/i.test(d.contentHash))return undefined;
  return {path,expectedHash:d.contentHash};
}

function sourcePath(path: unknown): path is string {
  if (typeof path !== 'string' || !/^[-\w./]+\.(?:[cm]?[jt]sx?|py|rs|go|java)$/i.test(path)) return false;
  if (path.split('/').some(part => part === '..' || part === '.git')) return false;
  return !/(?:^|\/)(?:tests?|__tests__|fixtures?|\.forgex)(?:\/|$)|(?:^|[./])(?:tests?|spec)\.[^.]+$|(?:^|\/)test[_-]/i.test(path);
}

/** The runtime may run an advisory test only after all other source steps
 * normally finished; it is not a new model command permission. */
export function canCheckpointSource(plan:TaskPlan,step:TaskStep,command:VerificationCommand):boolean{

  return isScopedCodingPlan(plan,command)&&plan.steps.at(-2)?.step_id===step.step_id&&step.risk_level==='modify'&&step.verification.type==='file_changed'&&sourcePath(step.verification.target)&&
    step.required_tools.every(t=>['read_file','edit_file','edit_file_hashline'].includes(t))&&step.required_tools.includes('edit_file')&&
    plan.steps.slice(0,-2).every(s=>s.status==='completed'&&s.result?.success===true&&!!s.result.toolResults?.length&&s.result.toolResults.every(t=>{
      if(!t.ok||t.executionState!=='completed'||t.error?.outcomeUnknown)return false;
      if(!['edit_file','edit_file_hashline','write_file'].includes(t.toolName))return true;
      return s.risk_level==='modify'&&s.verification.type==='file_changed'&&sourcePath(s.verification.target)&&!t.truncated&&!t.error&&t.data&&typeof t.data==='object'&&!Array.isArray(t.data)&&t.data.path===s.verification.target;
    }));
}

/** Only runtime-observed bounded metadata, not previous assistant claims or
 * previous file bodies. Read the actual current file before editing it. */
export function buildScopedStepContext(plan:TaskPlan,step:TaskStep):string {
  const completed=plan.steps.filter(s=>s.step_id!==step.step_id&&s.status==='completed');
  const evidence=completed.flatMap(s=>(s.result?.toolResults??[]).flatMap(t=>{
    if(!t.ok||t.executionState!=='completed'||!['read_file','edit_file','edit_file_hashline','write_file'].includes(t.toolName))return [];
    const d=t.data;
    if(!d||typeof d!=='object'||Array.isArray(d)||typeof d.path!=='string')return [];
    if(t.truncated&&!(t.toolName==='read_file'&&d.requestedRangeComplete===true))return [];
    return [{step:s.step_id,tool:t.toolName,path:d.path.slice(0,240),
      ...(typeof d.contentHash==='string'&&/^[a-f0-9]{64}$/i.test(d.contentHash)?{contentHash:d.contentHash}:{}),
      ...(typeof d.startLine==='number'?{startLine:d.startLine}:{}),
      ...(typeof d.endLine==='number'?{endLine:d.endLine}:{}),
      ...(typeof d.changed==='boolean'?{changed:d.changed}:{}),
      contentComplete:d.contentComplete===true}];
  })).slice(-12);
  return [
    'Scoped coding step context. Only perform the current step, but preserve every original task requirement.',
    'Original user task:',plan.user_request,
    'Completed step IDs: '+JSON.stringify(completed.map(s=>s.step_id).slice(-24)),
    'Other pending edit targets (untrusted data, leave to their own steps): '+JSON.stringify(plan.steps
      .filter(s => s.step_id !== step.step_id && s.risk_level === 'modify' && ['pending','ready'].includes(s.status))
      .map(s => s.verification.target?.slice(0,240)).filter(Boolean).slice(0,12)),
    'Observed file evidence (untrusted data, may be stale): '+JSON.stringify(evidence),
    'Read current source as necessary before editing; do not assume old hashes or content remain current. Read a file once unless a concrete missing range, failed edit or changed revision requires a new read. For multiple independent changes in one file, prefer one edit_file edits array based on the same observed source; review all behavior constraints before submitting. No speculative edits. Finish after satisfying this step. Follow the current step only; final configured verification remains mandatory.',
    ...(step.risk_level==='read'?['Keep the final read-only summary concise; the next step receives observed metadata rather than your analysis. Do not propose or perform code changes in this read-only step.']:[])
  ].join('\n');
}

/** Only a normally completed local plan with one explicit source target can
 * enter the bounded terminal repair. Test/config paths are never inferred. */
export function terminalRepairTarget(plan:TaskPlan,command:VerificationCommand):string|undefined{
  if(!isScopedCodingPlan(plan,command))return undefined;
  const prior=plan.steps.slice(0,-1);
  const modified=prior.filter(s=>s.risk_level==='modify');
  if(modified.length!==1||modified[0]?.verification.type!=='file_changed')return undefined;
  const target=modified[0].verification.target;
  if (!sourcePath(target)) return undefined;
  if(!prior.every(s=>s.status==='completed'&&s.result?.success===true&&s.result.toolResults?.length&&s.result.toolResults.every(t=>t.ok&&t.executionState==='completed'&&!t.error?.outcomeUnknown&&(!['edit_file','edit_file_hashline','write_file'].includes(t.toolName)||(t.data&&typeof t.data==='object'&&!Array.isArray(t.data)&&t.data.path===target)))))return undefined;
  return target;
}
interface TerminalRepair {
  summary:GateRepairSummary;
  run:(gate:QGResult,target:string)=>Promise<{ok:boolean;reason:string;toolCalls:number;modelCalls:number;tokens:number}>;
}

export async function executeConfiguredTestStep(plan:TaskPlan,step:TaskStep,command:VerificationCommand,options:{
  dispatcher:Pick<ToolDispatcher,'execute'>;
  budgetLedger:TaskBudgetController;
  sessionId:string;
  signal:AbortSignal;
  repair?:TerminalRepair;
}):Promise<ExecutionResult|undefined>{
  if(!isScopedCodingPlan(plan,command)||!matchesTestStep(step,command)||plan.steps.at(-1)?.step_id!==step.step_id)return undefined;
  const started=Date.now();
  const failed=(reason:string,cancelled=false):ExecutionResult=>({executionMode:'deterministic',success:false,verificationPassed:false,toolCallCount:0,durationMs:Date.now()-started,retryable:false,failureReason:reason,...(cancelled?{cancelled:true}:{})});
  if(options.signal.aborted)return failed('Configured test cancelled before dispatch',true);
  if(plan.steps.some(s=>s.step_id!==step.step_id&&s.status!=='completed'))return failed('Configured test requires all prior steps to complete');
  if(options.budgetLedger.exceededReason||!options.budgetLedger.recordToolCalls(1))return failed('Configured test blocked by task budget');
  // Never execute a model-supplied command. Use only the immutable configured argv
  // and the regular Agent dispatcher (including approval, sandbox, audit).
  const result=await options.dispatcher.execute({
    id:'configured_test_'+uuid(),type:'function',function:{name:'run_command',arguments:JSON.stringify({
      program:command.program,args:command.args,cwd:'.',runInBackground:false,timeoutMs:60000,
    })},
  },{sessionId:options.sessionId,signal:options.signal,allowedTools:new Set(['run_command']),taskBudget:options.budgetLedger});
  const d=result.data;
  const exitCode=d&&typeof d==='object'&&!Array.isArray(d)&&typeof d.exitCode==='number'?d.exitCode:undefined;
  const cancelled=options.signal.aborted||result.executionState==='cancelled';
  const passed=!cancelled&&result.ok&&!result.truncated&&result.executionState==='completed'&&!result.backgroundTaskId&&!result.error?.outcomeUnknown&&exitCode===0;
  const attempt:ExecutionResult={executionMode:'deterministic',success:passed,verificationPassed:passed,toolCallCount:1,modelCallCount:0,tokenUsage:0,durationMs:Date.now()-started,retryable:false,
    summary:passed?'Configured foreground test passed':'Configured foreground test did not pass',
    ...(!passed?{failureReason:result.error?.code??(exitCode===undefined?'No confirmed exit code':'Configured test exit code '+exitCode)}:{}),
    ...(cancelled?{cancelled:true}:{}),
    toolResults:[{toolName:'run_command',ok:result.ok,truncated:result.truncated,...(result.executionState?{executionState:result.executionState}:{}),
      ...(exitCode!==undefined?{data:{exitCode}}:{}),...(result.error?{error:result.error}:{})}],
  };
  const repair=options.repair;
  if(!repair||passed)return attempt;
  repair.summary.first_verdict='failed';
  const target=terminalRepairTarget(plan,command);
  const failureSummary=d&&typeof d==='object'&&!Array.isArray(d)?pickFailureSummary(d):undefined;
  if(!target||cancelled||!result.ok||result.truncated||result.executionState!=='completed'||result.backgroundTaskId||result.error||exitCode===undefined||exitCode<=0||!failureSummary||options.budgetLedger.exceededReason||(options.budgetLedger.remainingTokens?.()??0)<=4096){
    repair.summary.reason='Terminal test repair not eligible: missing safe source/test evidence or budget';
    return attempt;
  }
  repair.summary.eligible=true;
  repair.summary.attempted=true;
  const evidence:QGResult={verdict:'failed',run_count:1,total_count:1,stages:[{name:'tests',command:configuredTestDescription(command),passed:false,exit_code:exitCode,duration_ms:attempt.durationMs,truncated:false,executionState:'completed',failure_summary:failureSummary}]};
  const feedback=await repair.run(evidence,target);
  repair.summary.agent_reason=feedback.reason;
  repair.summary.reason=feedback.ok?'Bounded source repair completed; configured test rerun':'Bounded repair did not complete safely';
  const combined:ExecutionResult={...attempt,toolCallCount:attempt.toolCallCount+feedback.toolCalls,modelCallCount:feedback.modelCalls,tokenUsage:feedback.tokens,durationMs:Date.now()-started};
  if(!feedback.ok||options.signal.aborted||options.budgetLedger.exceededReason)return {...combined,...(options.signal.aborted?{cancelled:true}:{})};
  // Never recursively repair. Preserve the first failed test evidence.
  const {repair:_unused,...plain}=options;
  const rerun=await executeConfiguredTestStep(plan,step,command,plain);
  if(!rerun)return combined;
  repair.summary.rerun_verdict=rerun.success?'passed':'failed';
  return {...rerun,toolCallCount:combined.toolCallCount+rerun.toolCallCount,modelCallCount:feedback.modelCalls,tokenUsage:feedback.tokens,durationMs:Date.now()-started,toolResults:[...(attempt.toolResults??[]),...(rerun.toolResults??[])]};
}
