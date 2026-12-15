import { describe,it,expect,vi } from 'vitest';
import { createStep,PlanManager,BudgetLedger } from '@forgex/core';
import type { ToolResult } from '@forgex/shared';
import { configuredTest,configuredTestDescription,isScopedCodingPlan,executeConfiguredTestStep,buildScopedStepContext } from '../src/task-run/plan-step-execution.js';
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
