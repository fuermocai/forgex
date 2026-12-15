import { mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

export function summarize(rows,agents){
  return agents.map(agent=>{
    const r=rows.filter(x=>x.agent===agent),first=r.filter(x=>x.repeat===1),solved=r.filter(x=>x.solved),tokens=r.filter(x=>Number.isFinite(x.usage?.totalTokens)),times=r.filter(x=>Number.isFinite(x.durationMs)),solvedTokens=solved.filter(x=>Number.isFinite(x.usage?.totalTokens));
    const avg=(list,fn)=>list.length?Math.round(list.reduce((s,x)=>s+fn(x),0)/list.length):null;
    return {agent,attempts:r.length,solved:solved.length,routeCounts:Object.fromEntries(['fast','repair','plan'].map(path=>[path,r.filter(x=>x.selectedExecution===path).length])),repairAttempts:r.filter(x=>x.repair?.attempted).length,repairPassed:r.filter(x=>x.repair?.attempted&&x.repair?.rerunVerdict==='passed').length,passAt1:first.length?first.filter(x=>x.solved).length/first.length:null,
      meanDurationMs:avg(times,x=>x.durationMs),meanTotalTokens:avg(tokens,x=>x.usage.totalTokens),tokenCoverage:tokens.length,
      meanSolvedTokens:avg(solvedTokens,x=>x.usage.totalTokens),meanInputTokens:avg(r.filter(x=>Number.isFinite(x.usage?.inputTokens)),x=>x.usage.inputTokens),meanOutputTokens:avg(r.filter(x=>Number.isFinite(x.usage?.outputTokens)),x=>x.usage.outputTokens),meanCachedInputTokens:avg(r.filter(x=>Number.isFinite(x.usage?.cachedInputTokens)),x=>x.usage.cachedInputTokens),modelUsageComplete:r.filter(x=>x.modelUsageComplete===true).length,agentCompleted:r.filter(x=>x.agent==='forgex'&&x.status==='completed').length,solvedNonCompleted:r.filter(x=>x.agent==='forgex'&&x.solved&&x.status!=='completed').length,budgetOverruns:r.filter(x=>x.budgetOverrunTokens>0).length,meanToolCalls:avg(r.filter(x=>Number.isFinite(x.toolCalls)),x=>x.toolCalls),
      falseCompleted:r.filter(x=>x.falseCompleted).length,finishedUnsolved:r.filter(x=>x.finishedUnsolved).length,
      integrityFailures:r.filter(x=>x.integrity===false).length};
  });
}
function safe(v){return String(v??'N/A').replace(/[|\r\n]/g,' ');}
export function writeReport(out,metadata,rows,agents){
  mkdirSync(out,{recursive:true,mode:0o700});
  const summary=summarize(rows,agents),report={schema:'forgex.agent-benchmark/v1',...metadata,summary,rows};
  const lines=['# ForgeX Agent Benchmark','', 'Dataset: '+safe(metadata.dataset)+' @ '+safe(metadata.commit),'', 'ForgeX execution: '+safe(metadata.forgexExecution??'plan')+'; context: '+safe(metadata.forgexContextProfile??'standard'),'','Status: '+safe(metadata.status)+'; completed '+rows.length+' / '+metadata.plannedRuns,'', 'Independent acceptance determines solved. Codex turn completion is not a claim of success. Token definitions and tool counts differ; missing usage is N/A. Not SWE-bench.','', '| Agent | Model | Solved | Pass@1 | Mean time (s) | Mean total tokens | Token coverage | False completed (ForgeX) | Finished unsolved (Codex) |','|---|---|---:|---:|---:|---:|---:|---:|---:|'];
  for(const s of summary)lines.push('| '+[s.agent,metadata.agents?.[s.agent]?.model,s.solved+'/'+s.attempts,s.passAt1===null?'N/A':(s.passAt1*100).toFixed(1)+'%',s.meanDurationMs===null?'N/A':(s.meanDurationMs/1000).toFixed(1),s.meanTotalTokens,s.tokenCoverage+'/'+s.attempts,s.agent==='forgex'?s.falseCompleted:'N/A',s.agent==='codex'?s.finishedUnsolved:'N/A'].map(safe).join(' | ')+' |');
  lines.push('','| Case | Agent | Route | Repeat | Solved | Status | Time (s) | Tokens | Budget overrun | Failure | Diagnostic |','|---|---|---|---:|---|---|---:|---:|---:|---|---|');
  for(const r of rows)lines.push('| '+[r.caseId,r.agent,r.selectedExecution,r.repeat,r.solved?'yes':'no',r.status,r.durationMs==null?null:(r.durationMs/1000).toFixed(1),r.usage?.totalTokens,r.budgetOverrunTokens,r.failure??'none',r.diagnostic].map(safe).join(' | ')+' |');
  for(const [name,text] of [['report.json',JSON.stringify(report,null,2)+'\n'],['report.md',lines.join('\n')+'\n']]){
    const dest=join(out,name),temp=dest+'.tmp';writeFileSync(temp,text,{mode:0o600});renameSync(temp,dest);
  }
  return report;
}
