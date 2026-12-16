import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCodex, loadApiModel, apiChildEnv, forgeDiagnostics, forgeUsage, forgeStartupDiagnostic } from './adapters.mjs';
import { localEnv, runProcess, processFailure } from './process.mjs';
import { runCase, verificationFailure } from './runner.mjs';
import { summarize, writeReport } from './report.mjs';

test('Codex JSONL parser counts unique tool-like items and usage without transcript',()=>{
  const events=[
    {type:'thread.started',thread_id:'secret'},
    {type:'item.completed',item:{id:'a',type:'command_execution',command:'private command'}},
    {type:'item.completed',item:{id:'a',type:'command_execution'}},
    {type:'item.completed',item:{id:'b',type:'agent_message',text:'private text'}},
    {type:'turn.completed',usage:{input_tokens:100,cached_input_tokens:30,output_tokens:20}}
  ];
  const r=parseCodex(events.map(x=>JSON.stringify(x)).join('\n'));
  assert.equal(r.status,'turn_completed');assert.equal(r.toolCalls,1);
  assert.deepEqual(r.usage,{inputTokens:100,outputTokens:20,cachedInputTokens:30,totalTokens:120});
  assert.ok(!JSON.stringify(r).includes('private'));assert.equal(parseCodex('not json').usage,null);
  assert.equal(parseCodex('{"type":"turn.failed"}').status,'turn_failed');
});
test('environment does not inherit API keys, access tokens or arbitrary configuration',()=>{
  const env=localEnv({PATH:'/bin',HOME:'/home/test',OPENAI_API_KEY:'fake',CODEX_API_KEY:'fake',FORGEX_API_KEY:'fake',GH_TOKEN:'fake',OTHER_SECRET:'fake'});
  assert.deepEqual(env,{PATH:'/bin',HOME:'/home/test'});
});
test('API key config is explicit, isolated and never serialized into model config',()=>{
  const source={PATH:'/bin',HOME:'/real/home',USERPROFILE:'/real/home',FORGEX_BENCH_API_KEY:'fake-secret',OPENAI_API_KEY:'other-key'};
  const cfg=loadApiModel({model:'fixture',baseUrl:'https://example.invalid/v1'},source);
  assert.equal(cfg.model.apiKeyEnv,'FORGEX_BENCH_API_KEY');
  assert.equal(cfg.model.protocol,'openai-compatible');
  assert.equal(cfg.model.deepseekThinking,undefined);
  assert.equal(loadApiModel({model:'deepseek-flash',baseUrl:'https://api.deepseek.com/v1'},source).model.deepseekThinking,'disabled');
  assert.ok(!JSON.stringify(cfg.model).includes('fake-secret'));
  assert.deepEqual(apiChildEnv('/tmp/isolated',cfg.key,source),{PATH:'/bin',HOME:'/tmp/isolated',USERPROFILE:'/tmp/isolated',FORGEX_BENCH_API_KEY:'fake-secret'});
  assert.throws(()=>loadApiModel({model:'fixture'},{}),/FORGEX_BENCH_API_KEY/);
  assert.throws(()=>loadApiModel({model:'fixture',baseUrl:'https://user:secret@example.invalid/v1'},source),/without credentials/);
  assert.throws(()=>loadApiModel({model:'fixture',baseUrl:'http://example.invalid/v1'},source),/HTTPS/);
  assert.throws(()=>loadApiModel({model:'fixture',protocol:'openai-responses'},source),/Unsupported/);
});
test('failed task diagnostics distinguish observed budget overrun and explicit budget failure',()=>{
  const run={run_id:'r',status:'failed',metrics_source:'recorded',total_tokens:58428,model_calls:8,final_message:'failed'};
  const db={steps:[{run_id:'r',step_id:'step_003',final_status:'failed',failure_reason:'AgentLoop error (BUDGET_EXCEEDED)',verification_passed:0}],gates:[]};
  const d=forgeDiagnostics(db,run,null,'fake-key',50000);
  assert.equal(d.budgetOverrunTokens,8428);assert.equal(d.budgetExceeded,true);assert.equal(d.gateVerdict,null);assert.equal(d.modelCalls,8);
  assert.equal(forgeDiagnostics({steps:[]},run,null,null,50000).budgetExceeded,false);
  assert.equal(forgeDiagnostics(db,{...run,metrics_source:'unknown'},null,null,50000).budgetOverrunTokens,null);
  const s=summarize([{agent:'forgex',repeat:1,solved:true,status:'failed',budgetOverrunTokens:8428}],['forgex'])[0];
  assert.equal(s.solvedNonCompleted,1);assert.equal(s.agentCompleted,0);assert.equal(s.budgetOverruns,1);
});
test('step review telemetry retains decisions without model text',()=>{
  const convergence_trace=['review_ready','review_pending','review_continue','review_blocked','review_invalid','unregistered']
    .map(kind=>({kind,revision:1,passingRevisions:0,content:'sensitive response'}));
  const d=forgeDiagnostics({steps:[],gates:[]},{run_id:'r',convergence_trace},null,null,50000);
  assert.deepEqual(d.convergenceTrace.map(event=>event.kind),['review_ready','review_pending','review_continue','review_blocked','review_invalid']);
  assert.ok(!JSON.stringify(d).includes('sensitive response'));
});
test('execution trace preserves failed tool metadata without raw result bodies',()=>{
  const db={steps:[{run_id:'r',step_id:'s2',final_status:'failed',verification_passed:0,verification_reason:'last tool failed'}],gates:[]};
  const run={run_id:'r',status:'failed',metrics_source:'recorded',total_tokens:100};
  const json={plan:{steps:[{step_id:'s2',required_tools:['read_file','edit_file'],verification:{type:'tool_return_ok'}}]},execution:{results:[{step_id:'s2',final_status:'failed',execution_result:{toolResults:[{toolName:'edit_file',ok:false,truncated:false,error:{code:'TOOL_FAILED',message:'oldText mismatch fake-secret',details:{path:'private.txt'}},data:{content:'private body'}}]}}]}};
  const d=forgeDiagnostics(db,run,json,'fake-secret',50000);
  assert.equal(d.stepTrace[0].requiredTools[1],'edit_file');
  assert.equal(d.stepTrace[0].tools[0].errorCode,'TOOL_FAILED');
  assert.match(d.diagnostic,/edit_file: TOOL_FAILED: oldText mismatch/);
  assert.ok(!JSON.stringify(d).includes('fake-secret'));
  assert.ok(!JSON.stringify(d).includes('private body'));
  assert.ok(!JSON.stringify(d).includes('private.txt'));
});
test('model usage splits are only exposed for fully reconciled traces',()=>{
  const run={metrics_source:'recorded',total_tokens:110,model_calls:2,model_usage_trace:[{phase:'planner',promptTokens:20,completionTokens:5,totalTokens:25},{phase:'agent',promptTokens:80,completionTokens:5,totalTokens:85,cachedPromptTokens:40}]};
  const r=forgeUsage(run);
  assert.equal(r.modelUsageComplete,true);assert.equal(r.usage.inputTokens,100);assert.equal(r.usage.outputTokens,10);assert.equal(r.usage.cachedInputTokens,null);
  assert.equal(forgeUsage({...run,model_calls:3}).usage.inputTokens,null);
  assert.equal(forgeUsage({...run,total_tokens:120}).modelUsageComplete,false);
});
test('startup diagnostics classify CLI errors without copying raw stderr',()=>{
  const r={code:2,stderr:'未知参数: --execution\nsecret-key',stdout:''};
  assert.match(forgeStartupDiagnostic(r,false),/force/);
  assert.ok(!forgeStartupDiagnostic(r,false).includes('secret-key'));
  assert.equal(forgeStartupDiagnostic(r,true),null);
  assert.equal(forgeStartupDiagnostic({...r,code:0},false),null);
  assert.match(forgeStartupDiagnostic({code:1,stderr:'[错误] [CONFIG_INVALID] secret'},false),/CONFIG_INVALID/);
  assert.ok(!forgeStartupDiagnostic({code:1,stderr:'some private output'},false).includes('private'));
});
test('process runner observes actual exits and timeout',async()=>{
  const r=await runProcess(process.execPath,['-e','process.stdout.write("ok")'],{timeoutMs:10000});
  assert.equal(r.code,0);assert.equal(r.stdout,'ok');assert.equal(processFailure(r),null);
  const t=await runProcess(process.execPath,['-e','setInterval(()=>{},1000)'],{timeoutMs:250});
  assert.equal(processFailure(t),'timeout');assert.equal(t.timedOut,true);
});
const task={id:'TEST01',name:'Synthetic acceptance test',target:'src.mjs',prompt:'test',hidden:'assert.equal(m.add(1,2),3); assert.equal(m.add(-2,1),-1);'};
const files={'src.mjs':'export const add=(a,b)=>a-b;\n','package.json':'{"type":"module"}\n','public-test.mjs':'// public test placeholder\n'};
const signal=new AbortController().signal;
function adapter(action,status='completed'){return {async run(t,ws){action(ws);return {exitCode:0,durationMs:1,status,usage:null,toolCalls:0,failure:null};}}}
test('verifier reports only fixed runtime error classes',()=>{
  const r={code:1,stdout:'',stderr:'\nSyntaxError: private source'};
  assert.equal(verificationFailure(r),'SyntaxError');
  assert.equal(verificationFailure({...r,stderr:'BENCH_RUNTIME_TypeError'}),'TypeError');
  assert.equal(verificationFailure({...r,stderr:'ERR_MODULE_NOT_FOUND private path'}),'module_load');
  assert.equal(verificationFailure({...r,stderr:'private output'}),'runtime_error');
});
test('grader verifies a real source edit with separate acceptance program',async()=>{
  const row=await runCase(task,files,adapter(ws=>writeFileSync(join(ws,'src.mjs'),'export const add=(a,b)=>a+b;\n')),'forgex',1,signal);
  assert.equal(row.solved,true);assert.equal(row.integrity,true);assert.equal(row.falseCompleted,false);
});
test('grader detects false completion and public test tampering',async()=>{
  const failed=await runCase(task,files,adapter(()=>{}),'forgex',1,signal);
  assert.equal(failed.solved,false);assert.equal(failed.falseCompleted,true);
  const tampered=await runCase(task,files,adapter(ws=>{writeFileSync(join(ws,'src.mjs'),'export const add=(a,b)=>a+b;\n');writeFileSync(join(ws,'public-test.mjs'),'// changed');}),'forgex',1,signal);
  assert.equal(tampered.integrity,false);assert.equal(tampered.solved,false);assert.equal(tampered.failure,'fixture_tampering');
});
test('multi-target verifier requires each target and rejects unexpected files',async()=>{
  const multi={...task,targets:['src.mjs','other.mjs'],imports:{other:'other.mjs'},strictTree:true,hidden:'assert.equal(m.add(1,2),3); assert.equal(other.value,2);'};
  const fixture={...files,'other.mjs':'export const value=1;\n'};
  const writeBoth=ws=>{writeFileSync(join(ws,'src.mjs'),'export const add=(a,b)=>a+b;\n');writeFileSync(join(ws,'other.mjs'),'export const value=2;\n');};
  const ok=await runCase(multi,fixture,adapter(writeBoth),'forgex',1,signal);
  assert.equal(ok.solved,true);assert.equal(ok.changedTargetCount,2);
  const partial=await runCase(multi,fixture,adapter(ws=>writeFileSync(join(ws,'src.mjs'),'export const add=(a,b)=>a+b;\n')),'forgex',1,signal);
  assert.equal(partial.solved,false);assert.equal(partial.changedTargetCount,1);
  const extra=await runCase(multi,fixture,adapter(ws=>{writeBoth(ws);writeFileSync(join(ws,'unexpected.mjs'),'// extra');}),'forgex',1,signal);
  assert.equal(extra.integrity,false);assert.equal(extra.solved,false);
});
test('repository fixture comparison preserves binary bytes',async()=>{
  const full={...task,fullRepository:true,strictTree:true};
  const fixture={...files,'src.mjs':Buffer.from(files['src.mjs']),'asset.bin':Buffer.from([0,255,254,128])};
  const ok=await runCase(full,fixture,adapter(ws=>writeFileSync(join(ws,'src.mjs'),'export const add=(a,b)=>a+b;\n')),'forgex',1,signal);
  assert.equal(ok.solved,true);assert.equal(ok.workspaceScope,'full_repository');
  const modified=await runCase(full,fixture,adapter(ws=>{writeFileSync(join(ws,'src.mjs'),'export const add=(a,b)=>a+b;\n');writeFileSync(join(ws,'asset.bin'),Buffer.from([0,255,253,128]));}),'forgex',1,signal);
  assert.equal(modified.integrity,false);
});
test('report separates missing token data, first attempts and failed completion',()=>{
  const rows=[{agent:'forgex',caseId:'A',repeat:1,solved:true,durationMs:10,usage:{totalTokens:200},toolCalls:2},{agent:'forgex',caseId:'A',repeat:2,solved:false,durationMs:20,usage:null,falseCompleted:true}];
  const [s]=summarize(rows,['forgex']);
  assert.equal(s.passAt1,1);assert.equal(s.solved,1);assert.equal(s.meanTotalTokens,200);assert.equal(s.tokenCoverage,1);assert.equal(s.falseCompleted,1);
  const dir=mkdtempSync(join(tmpdir(),'forgex-bench-report-test-'));
  try{writeReport(dir,{dataset:'test',commit:'test',status:'running',plannedRuns:2,agents:{forgex:{model:'test'}}},rows,['forgex']);assert.equal(JSON.parse(readFileSync(join(dir,'report.json'),'utf8')).summary[0].passAt1,1);assert.match(readFileSync(join(dir,'report.md'),'utf8'),/100\.0%/);}
  finally{rmSync(dir,{recursive:true,force:true});}
});
