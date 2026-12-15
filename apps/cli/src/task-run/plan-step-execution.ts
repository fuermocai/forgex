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

/** Scope to local source-only steps followed by a single exact configured test.
 * No changes to operational workflows, arbitrary commands, or resume semantics. */
export function isScopedCodingPlan(plan:TaskPlan,command:VerificationCommand):boolean {
  const final=plan.steps.at(-1);
  if(!final||plan.steps.length<2||!matchesTestStep(final,command))return false;
  const prior=plan.steps.slice(0,-1);
  const dependencies=new Set(final.dependencies);
  return prior.every(s=>dependencies.has(s.step_id)&&['read','modify'].includes(s.risk_level)&&
    s.required_tools.length>0&&s.required_tools.every(t=>LOCAL_TOOLS.has(t))&&LOCAL_VERIFICATION.has(s.verification.type));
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
    'Read current source as necessary before editing; do not assume old hashes or content remain current. No speculative edits. Finish after satisfying this step; Runtime runs the configured tests.'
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
