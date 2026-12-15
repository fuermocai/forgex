import { describe, expect, it } from 'vitest';
import type { LoopResult } from '../src/agent/agent-loop.js';
import type { ToolResult } from '@forgex/shared';
import { safeStopForVerification } from '../src/planning/safe-stop.js';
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

