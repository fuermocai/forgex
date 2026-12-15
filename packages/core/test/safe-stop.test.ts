import { describe, expect, it } from 'vitest';
import type { LoopResult } from '../src/agent/agent-loop.js';
import type { ToolResult } from '@forgex/shared';
import { safeStopForVerification, recoverAdmissionStoppedFileStep } from '../src/planning/safe-stop.js';
import { createStep, type ExecutionResult } from '../src/planning/types.js';
const write:ToolResult={ok:true,summary:'written',truncated:false,durationMs:1,bytes:1,auditId:'write',executionState:'completed',data:{path:'a.ts',changed:true,contentHash:'a'.repeat(64)}};
const stop:ToolResult={ok:false,summary:'skipped',truncated:false,durationMs:0,bytes:0,auditId:'',error:{code:'LOOP_DETECTED',message:'skipped'}};
const base:LoopResult={text:'',reason:'loop_detected',iterations:4,toolCalls:2,toolResults:[{toolName:'edit_file',result:write},{toolName:'read_file',result:stop}]};
describe('safe stop verification eligibility',()=>{
  it('permits only known completed local edits and synthetic stops',()=>expect(safeStopForVerification(base)).toBe(true));
  it('rejects no write, unknown outcomes, commands, policy denial, cancellation',()=>{
    expect(safeStopForVerification({...base,toolResults:[]})).toBe(false);
    expect(safeStopForVerification({...base,reason:'aborted'})).toBe(false);
    expect(safeStopForVerification({...base,toolResults:[{toolName:'run_command',result:write}]})).toBe(false);
    expect(safeStopForVerification({...base,toolResults:[{toolName:'edit_file',result:{...write,executionState:'outcome_unknown'}}]})).toBe(false);
    expect(safeStopForVerification({...base,toolResults:[...base.toolResults!,{toolName:'edit_file',result:{...stop,error:{code:'POLICY_DENIED',message:'denied'}}}]})).toBe(false);
  });
});

describe('admission-stop file checkpoint',()=>{
  const step=createStep({task_id:'t',description:'edit a.ts',required_tools:['edit_file'],verification:{type:'file_changed',target:'a.ts'}});
  const loop:LoopResult={...base,reason:'error',stopCause:'token_admission',error:{code:'BUDGET_EXCEEDED',message:'admission'},toolResults:[{toolName:'edit_file',result:write}]};
  const attempt:ExecutionResult={success:false,verificationPassed:false,toolCallCount:1,durationMs:1,failureReason:'admission',toolResults:[{toolName:'edit_file',ok:true,truncated:false,executionState:'completed',data:write.data}]};
  it('recovers only the verified target file checkpoint and preserves the reason',()=>{
    const r=recoverAdmissionStoppedFileStep(step,loop,attempt);
    expect(r).toMatchObject({success:true,verificationPassed:true,evidenceRecovered:true,terminationReason:'token_admission'});
    expect(r?.failureReason).toBeUndefined();
    expect(attempt.success).toBe(false);
  });
  it('rejects real budget failure, loop stop, cancellation, no target evidence or unrelated writes',()=>{
    expect(recoverAdmissionStoppedFileStep(step,{...loop,stopCause:undefined},attempt)).toBeUndefined();
    expect(recoverAdmissionStoppedFileStep(step,{...loop,reason:'loop_detected'},attempt)).toBeUndefined();
    expect(recoverAdmissionStoppedFileStep(step,{...loop,reason:'aborted'},attempt)).toBeUndefined();
    expect(recoverAdmissionStoppedFileStep(step,loop,{...attempt,toolResults:[]})).toBeUndefined();
    const unrelated={...write,data:{path:'b.ts',changed:true,contentHash:'b'.repeat(64)}};
    expect(recoverAdmissionStoppedFileStep(step,{...loop,toolResults:[...loop.toolResults!,{toolName:'edit_file',result:unrelated}]},attempt)).toBeUndefined();
    expect(recoverAdmissionStoppedFileStep(step,{...loop,toolResults:[{toolName:'edit_file',result:{...write,executionState:'outcome_unknown'}}]},attempt)).toBeUndefined();
    expect(recoverAdmissionStoppedFileStep(step,loop,{...attempt,cancelled:true})).toBeUndefined();
  });
});
