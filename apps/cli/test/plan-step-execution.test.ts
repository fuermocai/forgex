import { describe,it,expect,vi } from 'vitest';
import { createStep,PlanManager,BudgetLedger } from '@forgex/core';
import type { ToolResult } from '@forgex/shared';
import { configuredTest,configuredTestDescription,isScopedCodingPlan,isLocalCodingPlan,compileCodingPlan,executeConfiguredTestStep,buildScopedStepContext,scopedAdmissionReserve,scopedInitialSource,canCheckpointSource } from '../src/task-run/plan-step-execution.js';
const command={name:'tests',program:'node',args:['test.js']};
const limits={maxDurationMs:60000,maxTokens:10,maxToolCalls:2,maxIterations:10,maxConcurrentWorkers:1,maxTotalWorkers:1};
function fixture(){
  const a=createStep({task_id:'a',description:'edit',required_tools:['read_file','edit_file'],risk_level:'modify',verification:{type:'file_changed',target:'a.ts'}});
  const b=createStep({task_id:'b',description:configuredTestDescription(command),dependencies:[a.step_id],required_tools:['run_command'],risk_level:'run',verification:{type:'command_exit_zero',target:'configured:tests'}});
  const p=new PlanManager().createPlan({user_request:'Fix a.ts',steps:[a,b]});
  p.steps[0]!.status='completed';
  return {plan:p,step:p.steps[1]!};
}
const ok:ToolResult={ok:true,summary:'test',truncated:false,executionState:'completed',durationMs:1,bytes:1,auditId:'x',data:{exitCode:0}};
describe('configured plan test',()=>{
  it('uses only a unique explicit configured test',()=>{
    expect(configuredTest({auto:false,commands:[command],chat:'confirm',reviewOnPass:false})).toEqual(command);
    expect(configuredTest({auto:true,commands:[command],chat:'confirm',reviewOnPass:false})).toBeUndefined();
    expect(configuredTest({auto:false,commands:[command,command],chat:'confirm',reviewOnPass:false})).toBeUndefined();
  });
  it('runs exact argv under normal dispatcher without model budget, charges a tool',async()=>{
    const {plan,step}=fixture(), execute=vi.fn(async()=>ok),budgetLedger=new BudgetLedger(limits);
    expect(isScopedCodingPlan(plan,command)).toBe(true);
    const r=await executeConfiguredTestStep(plan,step,command,{dispatcher:{execute},budgetLedger,sessionId:'s',signal:new AbortController().signal});
    expect(r?.success).toBe(true);
    expect(r?.modelCallCount).toBe(0);
    expect(budgetLedger.snapshot().toolCallsUsed).toBe(1);
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({function:expect.objectContaining({name:'run_command',arguments:JSON.stringify({program:'node',args:['test.js'],cwd:'.',runInBackground:false,timeoutMs:60000})})}),expect.objectContaining({allowedTools:new Set(['run_command']),taskBudget:budgetLedger}));
  });
  it('rejects unmatched descriptions and nonzero/unknown/truncated tests',async()=>{
    const {plan,step}=fixture(), execute=vi.fn(async()=>ok),budgetLedger=new BudgetLedger(limits);
    const options={dispatcher:{execute},budgetLedger,sessionId:'s',signal:new AbortController().signal};
    step.description+=' && other command';
    expect(await executeConfiguredTestStep(plan,step,command,options)).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
    step.description=configuredTestDescription(command);
    for(const result of [{...ok,data:{exitCode:1}},{...ok,executionState:'outcome_unknown' as const}]){
      execute.mockResolvedValueOnce(result);
      expect((await executeConfiguredTestStep(plan,step,command,options))?.success).toBe(false);
    }
  });
  it.each(['Run node test.js','Execute the existing regression test with: \x60node test.js\x60','运行 node test.js，验证修复是否通过。'])('normalizes a natural exact test description: %s',description=>{
    const {plan,step}=fixture();
    step.description=description;
    step.verification={type:'command_exit_zero'};
    step.dependencies=[];
    const result=compileCodingPlan(plan.steps,command,'Fix a.ts');
    expect(result.reason).toBe('bound_explicit_argv');
    expect(result.addedDependencies).toBe(1);
    expect(isScopedCodingPlan(plan,command)).toBe(true);
  });
  it('binds a generic test reference only with explicit user test intent',()=>{
    const {plan,step}=fixture();
    step.description='Run existing regression tests';
    step.verification={type:'command_exit_zero'};
    expect(compileCodingPlan(plan.steps,command,'Fix a.ts').reason).toBe('ambiguous_test_intent');
    expect(compileCodingPlan(plan.steps,command,'Fix a.ts\nRun the existing test with: node test.js').reason).toBe('bound_test_reference');
  });
  it.each(['Run node other.js','Run node test.js && node deploy.js','Run node test.js and inspect logs','Do not run node test.js','Run node test.js --watch'])('preserves unmatched command but isolates source steps: %s',description=>{
    const {plan,step}=fixture();
    step.description=description;
    step.verification={type:'command_exit_zero'};
    expect(compileCodingPlan(plan.steps,command,'Run node test.js')).toMatchObject({reason:'ambiguous_test_intent',isolation:true,deterministicStepId:null});
    expect(isLocalCodingPlan(plan.steps)).toBe(true);
    expect(step.description).toBe(description);
    expect(isScopedCodingPlan(plan,command)).toBe(false);
  });
  it('does not scope operational plans or drop steps',()=>{
    const {plan}=fixture();
    plan.steps[0]!.required_tools.push('run_command');
    expect(compileCodingPlan(plan.steps,command,'Run node test.js')).toMatchObject({reason:'nonlocal_plan',isolation:false});
    expect(plan.steps).toHaveLength(2);
  });
  it('reserves later model work without changing the parent hard budget',()=>{
    const {plan,step}=fixture();
    const source=plan.steps[0]!;
    source.status='pending';
    const read=createStep({task_id:'read',description:'read',risk_level:'read',required_tools:['read_file'],verification:{type:'tool_return_ok'}});
    plan.steps.unshift(read);
    expect(scopedAdmissionReserve(plan,read,100000)).toBe(12000);
    expect(scopedAdmissionReserve(plan,read,10000)).toBe(4500);
    expect(scopedAdmissionReserve(plan,source,100000)).toBe(4000);
    read.status='completed';
    expect(scopedAdmissionReserve(plan,source,100000)).toBe(0);
    expect(scopedAdmissionReserve(plan,step,0)).toBe(0);
  });
  it('uses only complete exact prior read evidence; runtime must revalidate',()=>{
    const {plan}=fixture(),source=plan.steps[0]!;
    source.status='running';
    const read=createStep({task_id:'read',description:'read',risk_level:'read',required_tools:['read_file'],verification:{type:'tool_return_ok'}});
    read.status='completed';
    read.result={success:true,verificationPassed:true,toolCallCount:1,durationMs:1,toolResults:[{toolName:'read_file',ok:true,truncated:false,executionState:'completed',data:{path:'a.ts',contentComplete:true,contentHash:'a'.repeat(64)}}]};
    plan.steps.unshift(read);
    expect(scopedInitialSource(plan,source)).toEqual({path:'a.ts',expectedHash:'a'.repeat(64)});
    read.result.toolResults![0]!.truncated=true;
    expect(scopedInitialSource(plan,source)).toBeUndefined();
  });
  it('only enables last-source checkpoints for explicit source targets and completed prior steps',()=>{
    const {plan}=fixture(),source=plan.steps[0]!;
    source.status='running';
    expect(canCheckpointSource(plan,source,command)).toBe(true);
    source.verification.target='test.js';
    expect(canCheckpointSource(plan,source,command)).toBe(false);
    source.verification.target='a.ts';
    const read=createStep({task_id:'read',description:'read',risk_level:'read',required_tools:['read_file'],verification:{type:'tool_return_ok'}});
    plan.steps.unshift(read);
    plan.steps.at(-1)!.dependencies.push(read.step_id);
    expect(canCheckpointSource(plan,source,command)).toBe(false);
  });
  it('handoff contains original goal and bounded observed file evidence, not raw content',()=>{
    const {plan,step}=fixture();
    plan.steps[0]!.result={success:true,verificationPassed:true,toolCallCount:1,durationMs:1,summary:'untrusted assistant claim',toolResults:[{toolName:'read_file',ok:true,truncated:false,executionState:'completed',data:{path:'a.ts',contentHash:'a'.repeat(64),content:'secret old source',startLine:1,endLine:5}}]};
    const prompt=buildScopedStepContext(plan,step);
    expect(prompt).toContain('Fix a.ts');
    expect(prompt).toContain('a'.repeat(64));
    expect(prompt).not.toContain('secret old source');
    expect(prompt).not.toContain('untrusted assistant claim');
  });
});
