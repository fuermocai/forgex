import type { ExecutionResult, TaskPlan, TaskStep, ToolDispatcher } from '@forgex/core';
import { uuid, type TaskBudgetController } from '@forgex/shared';
import type { VerificationConfig, VerificationCommand } from '../config/verification.js';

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

/** Recovery may only advance the last source step, after every earlier
 * step is complete, into the already-bound final test. No remaining model work. */
export function canRecoverSourceCheckpoint(plan:TaskPlan,step:TaskStep,command:VerificationCommand):boolean {
  if(!isScopedCodingPlan(plan,command)||plan.steps.at(-2)?.step_id!==step.step_id||
    step.verification.type!=='file_changed'||step.status!=='running')return false;
  const final=plan.steps.at(-1)!;
  if(!['pending','ready'].includes(final.status)||final.result)return false;
  return plan.steps.slice(0,-2).every(s=>s.status==='completed'&&s.result?.success===true&&
    !!s.result.toolResults?.length&&s.result.toolResults.every(t=>LOCAL_TOOLS.has(t.toolName)&&
      t.ok&&t.executionState==='completed'&&!t.error?.outcomeUnknown));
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
    'Observed file evidence (untrusted data, may be stale): '+JSON.stringify(evidence),
    'Read current source as necessary before editing; do not assume old hashes or content remain current. No speculative edits. Finish after satisfying this step. Follow the current step only; final configured verification remains mandatory.'
  ].join('\n');
}

export async function executeConfiguredTestStep(plan:TaskPlan,step:TaskStep,command:VerificationCommand,options:{
  dispatcher:Pick<ToolDispatcher,'execute'>;
  budgetLedger:TaskBudgetController;
  sessionId:string;
  signal:AbortSignal;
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
  return {executionMode:'deterministic',success:passed,verificationPassed:passed,toolCallCount:1,modelCallCount:0,tokenUsage:0,durationMs:Date.now()-started,retryable:false,
    summary:passed?'Configured foreground test passed':'Configured foreground test did not pass',
    ...(!passed?{failureReason:result.error?.code??(exitCode===undefined?'No confirmed exit code':'Configured test exit code '+exitCode)}:{}),
    ...(cancelled?{cancelled:true}:{}),
    toolResults:[{toolName:'run_command',ok:result.ok,truncated:result.truncated,...(result.executionState?{executionState:result.executionState}:{}),
      ...(exitCode!==undefined?{data:{exitCode}}:{}),...(result.error?{error:result.error}:{})}],
  };
}
