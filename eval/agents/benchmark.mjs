#!/usr/bin/env node
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cases, extendedCases, repositoryCases, DATASET_VERSION, EXTENDED_DATASET_VERSION, REPOSITORY_DATASET_VERSION, BASE_COMMIT } from './datasets.mjs';
import { checkBaseline, runCase } from './runner.mjs';
import { createAdapters } from './adapters.mjs';
import { writeReport } from './report.mjs';

const repo=fileURLToPath(new URL('../../',import.meta.url));
const help='pnpm eval:benchmark [--list | --dry-run | --live] [--agents forgex,codex] [--suite core|extended|all|repo] [--only FX01,FX02] [--repeat 1..5] [--concurrency 1..2] [--timeout-minutes 1..20] [--auth subscription|api-key] [--base-url URL] [--protocol openai-compatible|anthropic-messages] [--max-tokens N] [--execution plan|fast|repair|auto] [--context-profile standard|compact] [--repair] [--model common-slug] [--codex-model slug] [--forgex-config path] [--out directory]';
function options(argv){
  const out={agents:['forgex','codex'],auth:'subscription',execution:'plan',contextProfile:'standard',suite:'core',repeat:1,concurrency:1,timeoutMs:480000,maxTokens:150000};
  const flags=new Set(['--list','--dry-run','--live','--help','--repair']);
  const values={'--suite':'suite','--agents':'agents','--auth':'auth','--execution':'execution','--context-profile':'contextProfile','--base-url':'baseUrl','--protocol':'protocol','--max-tokens':'maxTokens','--context-window':'contextWindow','--max-output-tokens':'maxOutputTokens','--only':'only','--repeat':'repeat','--concurrency':'concurrency','--timeout-minutes':'timeoutMinutes','--model':'model','--codex-model':'codexModel','--forgex-config':'forgexConfig','--out':'out'};
  const seen=new Set();
  for(let i=0;i<argv.length;i++){
    const flag=argv[i];if(flag==='--')continue;
    if(seen.has(flag))throw Error('Duplicate option: '+flag);seen.add(flag);
    if(flags.has(flag)){out[flag.slice(2)]=true;continue;}
    if(!values[flag]||!argv[i+1]||argv[i+1].startsWith('--'))throw Error('Unknown or incomplete option: '+flag);
    out[values[flag]]=argv[++i];
  }
  if(!['plan','fast','repair','auto'].includes(out.execution))throw Error('--execution must be plan, fast, repair or auto.');
  if(out.repair&&out.execution!=='plan')throw Error('--repair is an opt-in for plan benchmark; repair execution already has its own repair policy.');
  if(!['standard','compact'].includes(out.contextProfile))throw Error('--context-profile must be standard or compact.');
  if(!['subscription','api-key'].includes(out.auth))throw Error('--auth must be subscription or api-key.');
  if(out.auth==='api-key'&&!seen.has('--agents'))out.agents=['forgex'];
  for(const key of ['agents','only'])if(typeof out[key]==='string')out[key]=[...new Set(out[key].split(',').map(x=>x.trim()).filter(Boolean))];
  if(!out.agents.length||out.agents.some(x=>!['forgex','codex'].includes(x)))throw Error('Supported agents: forgex,codex');
  if(out.auth==='api-key'&&(out.agents.length!==1||out.agents[0]!=='forgex'))throw Error('API-key benchmark currently supports ForgeX only. Use --agents forgex.');
  if(out.auth==='subscription'&&['baseUrl','protocol','contextWindow','maxOutputTokens'].some(k=>out[k]!==undefined))throw Error('API endpoint/model options require --auth api-key.');
  for(const [key,min,max] of [['repeat',1,5],['concurrency',1,2],['timeoutMinutes',1,20],['maxTokens',1000,150000],['contextWindow',1024,2000000],['maxOutputTokens',256,131072]]){
    if(out[key]===undefined)continue;const n=Number(out[key]);if(!Number.isInteger(n)||n<min||n>max)throw Error(key+' must be '+min+'..'+max);out[key]=n;
  }
  if(out.timeoutMinutes)out.timeoutMs=out.timeoutMinutes*60000;
  if(!['core','extended','all','repo'].includes(out.suite))throw Error('--suite must be core, extended, all or repo.');
  if(out.only?.some(id=>!suiteCases(out.suite).some(c=>c.id===id))||out.only?.length===0)throw Error('Unknown case ID in selected suite; use --list --suite all or --list --suite repo.');
  if([out.list,out['dry-run'],out.live].filter(Boolean).length>1)throw Error('Choose one of --list, --dry-run, --live.');
  return out;
}
function suiteCases(suite){return suite==='repo'?repositoryCases:suite==='extended'?extendedCases:suite==='all'?[...cases,...extendedCases]:cases;}
async function main(){
  const opt=options(process.argv.slice(2));
  if(opt.help){console.log(help);return;}
  const tasks=suiteCases(opt.suite).filter(x=>!opt.only||opt.only.includes(x.id));
  if(opt.list){for(const c of tasks)console.log(c.id+'  '+c.difficulty+'  '+c.name);return;}
  if(!opt.live&&!opt['dry-run']){console.error(help+'\nLive calls are opt-in. Use --dry-run first, then --live.');process.exitCode=2;return;}
  const controller=new AbortController();
  process.once('SIGINT',()=>controller.abort());process.once('SIGTERM',()=>controller.abort());
  const fixtures=new Map();
  for(const c of tasks){if(controller.signal.aborted)break;fixtures.set(c.id,await checkBaseline(repo,c,controller.signal));console.log('Baseline verified: '+c.id);}
  if(controller.signal.aborted){process.exitCode=130;return;}
  if(opt['dry-run']){console.log('Dry run passed: '+tasks.length+' real-source baselines fail the independent acceptance tests as expected. No model calls.');return;}
  const adapters=await createAdapters(opt,repo);
  const plannedRuns=tasks.length*opt.repeat*opt.agents.length;
  const out=resolve(opt.out??join(repo,'eval','results','agent-benchmark',new Date().toISOString().replace(/[:.]/g,'-')));
  if(existsSync(join(out,'report.json')))throw Error('Output directory already has a report; choose another --out.');
  let codeCommit='unknown';try{codeCommit=execFileSync('git',['-C',repo,'rev-parse','HEAD'],{encoding:'utf8'}).trim()}catch{}
  const metadata={dataset:opt.suite==='repo'?REPOSITORY_DATASET_VERSION:opt.suite==='extended'?EXTENDED_DATASET_VERSION:opt.suite==='all'?'forgex-source-combined-v1':DATASET_VERSION,suite:opt.suite,commit:BASE_COMMIT,runnerCommit:codeCommit,platform:process.platform,node:process.version,startedAt:new Date().toISOString(),plannedRuns,repeat:opt.repeat,concurrency:opt.concurrency,timeoutMs:opt.timeoutMs,forgexMaxTokens:opt.maxTokens,forgexExecution:opt.execution,forgexRepair:opt.repair===true,forgexContextProfile:opt.contextProfile,caseIds:tasks.map(t=>t.id),agents:Object.fromEntries(Object.entries(adapters).map(([k,v])=>[k,{model:v.model,execution:v.execution??'native',contextProfile:v.contextProfile??'native',auth:v.auth,thinking:v.thinking??'provider_default',sandbox:v.sandbox,version:v.version}])),status:'running'};
  const rows=[];writeReport(out,metadata,rows,opt.agents);
  let stopReason=null;
  // Never run two ForgeX OAuth sessions concurrently. With concurrency=2, run
  // one of each agent for the same case; default is fully sequential.
  for(const task of tasks){
    for(let repeat=1;repeat<=opt.repeat;repeat++){
      if(controller.signal.aborted||stopReason)break;
      const jobs=opt.agents.map(agent=>async()=>{
        console.log('Running '+agent+' '+task.id+' #'+repeat);
        const row=await runCase(task,fixtures.get(task.id),adapters[agent],agent,repeat,controller.signal);
        rows.push(row);
        console.log(agent+' '+task.id+': '+(row.solved?'SOLVED':'NOT SOLVED')+' ('+row.status+')');
        if(row.diagnostic)console.log('  Diagnostic: '+row.diagnostic);
        if(['usage_limit','auth_failed','spawn_failed'].includes(row.failure))stopReason=row.failure;
        writeReport(out,metadata,rows,opt.agents);
      });
      if(opt.concurrency===2)await Promise.all(jobs.map(job=>job()));
      else for(const job of jobs){if(stopReason||controller.signal.aborted)break;await job();}
    }
    if(controller.signal.aborted||stopReason)break;
  }
  metadata.status=controller.signal.aborted?'aborted':stopReason?'stopped_'+stopReason:'completed';
  metadata.finishedAt=new Date().toISOString();
  const report=writeReport(out,metadata,rows,opt.agents);
  console.table(report.summary);console.log('Reports: '+out);
  process.exitCode=controller.signal.aborted?130:stopReason||rows.length!==plannedRuns||rows.some(r=>!r.solved)?1:0;
}
main().catch(e=>{console.error(e instanceof Error?e.message:'Benchmark failed');process.exitCode=2;});
