import type { LoopResult } from '../agent/agent-loop.js';

const localTools=new Set(['read_file','list_directory','grep_search','edit_file','edit_file_hashline','write_file','git_status','git_diff']);
const edits=new Set(['edit_file','edit_file_hashline','write_file']);
const notDispatched=new Set(['LOOP_DETECTED','PROGRESS_STALLED','BUDGET_EXCEEDED','CONVERGENCE_LIMIT']);

/** Fail closed: no commands, policy denials, unknown outcomes or unconfirmed writes.
 *  This grants eligibility for configured verification, never success by itself. */
export function safeStopForVerification(result: LoopResult): boolean {
  if(!(result.reason==='loop_detected'||result.reason==='max_iterations'||(result.reason==='error'&&result.error?.code==='BUDGET_EXCEEDED')))return false;
  return hasSafeLocalEditEvidence(result);
}

/** Used by the bounded repair feedback round as well as safe-stop verification. */
export function hasSafeLocalEditEvidence(result:LoopResult):boolean {
  let changed=false;
  for(const {toolName,result:tool} of result.toolResults??[]){
    if(!localTools.has(toolName)||tool.error?.outcomeUnknown||tool.backgroundTaskId)return false;
    if(!tool.ok){
      if(tool.auditId===''&&tool.executionState===undefined&&notDispatched.has(tool.error?.code??''))continue;
      // Known anchor mismatches happen before any write; all other errors block.
      if(tool.executionState==='completed'&&tool.error?.code==='TOOL_FAILED'&&(
        (toolName==='edit_file_hashline'&&tool.error.message.startsWith('Hashline anchor is stale or does not match.'))||
        (toolName==='edit_file'&&tool.error.message.startsWith('oldText 在文件中不存在。未写入文件。'))
      ))continue;
      return false;
    }
    if(tool.executionState!=='completed')return false;
    if(edits.has(toolName)){
      const d=tool.data;
      if(tool.truncated||!d||typeof d!=='object'||Array.isArray(d)||typeof d.changed!=='boolean'||typeof d.contentHash!=='string'||!/^[a-f0-9]{64}$/i.test(d.contentHash))return false;
      if(d.changed)changed=true;
    }
  }
  return changed;
}

