import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseJsonOutput, readDatabase, CLI_ENTRY } from '../task/lib/harness.mjs';
import { codexCommand, localEnv, runProcess, processFailure } from './process.mjs';

export function loadForgeModel(path, override) {
  const configPath=resolve(path ?? join(homedir(),'.forgex','config.json'));
  if(!existsSync(configPath))throw Error('ForgeX config missing. Run node apps/cli/dist/main.js auth login first.');
  const raw=JSON.parse(readFileSync(configPath,'utf8'));
  const entry=raw.models?.find(m=>m.id===raw.modelRoles?.default);
  const model=entry?.protocol==='openai-responses'?entry:raw.model;
  if(model?.protocol!=='openai-responses')throw Error('ForgeX benchmark requires a ChatGPT-plan model. Run auth login or pass --forgex-config.');
  const slug=override??model.model;
  if(typeof slug!=='string'||!slug.trim())throw Error('Missing ForgeX model slug.');
  // Never copy API keys, headers, token stores, arbitrary user tools or security policy.
  return {protocol:'openai-responses',baseUrl:'https://api.openai.com/v1',model:slug,contextWindow:model.contextWindow??128000,maxOutputTokens:model.maxOutputTokens??16384,stream:true,maxRetries:0,timeoutMs:120000};
}

// Explicit API-key mode: only a model endpoint and one dedicated key are accepted.
export function loadApiModel(options, source = process.env) {
  if (!options.model?.trim()) throw Error('API-key mode requires --model <model name>.');
  const protocol = options.protocol ?? 'openai-compatible';
  if (!['openai-compatible','anthropic-messages'].includes(protocol)) throw Error('Unsupported API-key protocol.');
  const raw = options.baseUrl ?? source.FORGEX_BENCH_BASE_URL ?? (protocol === 'anthropic-messages' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1');
  let url;
  try { url = new URL(raw); } catch { throw Error('Invalid API base URL.'); }
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) || url.username || url.password || url.search || url.hash) throw Error('API base URL must be HTTPS (or local HTTP), without credentials, query or fragment.');
  const key = source.FORGEX_BENCH_API_KEY?.trim();
  if (!key) throw Error('Set FORGEX_BENCH_API_KEY in your local shell; do not pass credentials in command arguments.');
  return {
    model:{protocol,baseUrl:url.href.replace(/\/+$/,''),model:options.model,...(protocol==='openai-compatible'&&url.hostname==='api.deepseek.com'?{deepseekThinking:'disabled'}:{}),apiKeyEnv:'FORGEX_BENCH_API_KEY',contextWindow:options.contextWindow ?? 32768,maxOutputTokens:options.maxOutputTokens ?? 4096,stream:true,maxRetries:0,timeoutMs:120000},
    key,
  };
}

export function apiChildEnv(art, key, source = process.env) {
  const env = localEnv(source);
  for (const name of Object.keys(env)) if (/^(HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|XDG_.*|CODEX_HOME)$/i.test(name)) delete env[name];
  // A temporary home prevents ambient ForgeX credentials overriding the chosen key.
  Object.assign(env,{HOME:art,USERPROFILE:art,FORGEX_BENCH_API_KEY:key});
  return env;
}

export function parseCodex(stdout) {
  const items=new Set(); let usage=null, completed=false, failed=false;
  for(const line of stdout.split(/\r?\n/)){
    let e;try{e=JSON.parse(line)}catch{continue}
    if(e.type==='turn.completed'){
      completed=true;
      const u=e.usage;
      if(Number.isFinite(u?.input_tokens)&&Number.isFinite(u?.output_tokens)){
        usage??={inputTokens:0,outputTokens:0,cachedInputTokens:0,totalTokens:0};
        usage.inputTokens+=u.input_tokens;usage.outputTokens+=u.output_tokens;
        usage.totalTokens+=u.input_tokens+u.output_tokens;
        if(Number.isFinite(u.cached_input_tokens)&&usage.cachedInputTokens!==null)usage.cachedInputTokens+=u.cached_input_tokens;
        else usage.cachedInputTokens=null;
      }
    }
    if(e.type==='turn.failed'||e.type==='error')failed=true;
    if(e.type==='item.completed'&&['command_execution','file_change','mcp_tool_call','web_search','collab_tool_call'].includes(e.item?.type)&&typeof e.item.id==='string')items.add(e.item.id);
  }
  return {status:completed&&!failed?'turn_completed':failed?'turn_failed':'unknown',usage,toolCalls:items.size,toolCallsDefinition:'completed Codex tool-like items'};
}

export function forgeDiagnostics(database, run, json, key, limit) {
  const clean = value => typeof value === 'string'
    ? (key ? value.replaceAll(key,'[redacted]') : value).replace(/(?:sk-|Bearer\s+)[\w.+/-]{8,}/gi,'[redacted]').replace(/[\r\n]/g,' ').slice(0,300)
    : null;
  const failures = (database?.steps??[]).filter(s=>s.run_id===run?.run_id&&(s.final_status==='failed'||s.final_status==='cancelled'||s.verification_passed===0)).slice(0,20).map(s=>({
    stepId:clean(s.step_id),status:clean(s.final_status),failureReason:clean(s.failure_reason),verificationReason:clean(s.verification_reason)
  }));
  const tokens=run?.metrics_source!=='unknown'&&Number.isFinite(run?.total_tokens)?run.total_tokens:null;
  const budgetOverrunTokens=tokens===null?null:Math.max(0,tokens-limit);
  const budgetExceeded=failures.some(s=>s.failureReason?.includes('BUDGET_EXCEEDED'));
  const gateVerdict=database?.gates?.filter(g=>g.run_id===run?.run_id).at(-1)?.final_message??null;
  // Read actual execution evidence before the disposable workspace is removed.
  // Do not retain tool arguments, model text, source bodies or command output.
  const planSteps=Array.isArray(json?.plan?.steps)?json.plan.steps:[];
  const executionResults=Array.isArray(json?.execution?.results)?json.execution.results:[];
  const stepTrace=executionResults.slice(0,30).map(step=>{
    const planStep=planSteps.find(p=>p.step_id===step.step_id);
    const tools=Array.isArray(step.execution_result?.toolResults)?step.execution_result.toolResults:[];
    const projectTool=t=>({
      name:clean(t.toolName),ok:t.ok===true,truncated:t.truncated===true,
      executionState:clean(t.executionState),errorCode:clean(t.error?.code),errorMessage:clean(t.error?.message),
      exitCode:Number.isInteger(t.data?.exitCode??t.data?.code)?(t.data.exitCode??t.data.code):null,
      batchEditCount:t.toolName==='edit_file'&&t.ok===true&&t.data?.batch===true&&Number.isInteger(t.data.editCount)&&t.data.editCount>=1&&t.data.editCount<=32?t.data.editCount:null
    });
    return {
      stepId:clean(step.step_id),status:clean(step.final_status),executionMode:['agent','deterministic'].includes(step.execution_result?.executionMode)?step.execution_result.executionMode:null,isolatedHistory:step.execution_result?.isolatedHistory===true,
      stepAdmissionReserve:Number.isFinite(step.execution_result?.stepAdmissionReserve)?step.execution_result.stepAdmissionReserve:null,initialSourceRequested:step.execution_result?.initialSourceRequested===true,initialSourceUsed:step.execution_result?.initialSourceUsed===true,runtimeCheckpointEnabled:step.execution_result?.runtimeCheckpointEnabled===true,
      terminationReason:step.execution_result?.terminationReason==='token_admission'?'token_admission':null,evidenceRecovered:step.execution_result?.evidenceRecovered===true,
      verificationType:clean(planStep?.verification?.type??step.verification_result?.type),
      requiredTools:Array.isArray(planStep?.required_tools)?planStep.required_tools.slice(0,20).map(clean):[],
      verificationPassed:step.verification_result?.passed??null,
      verificationReason:clean(step.verification_result?.reason),
      tools:tools.slice(-20).map(projectTool),
      toolResultCount:tools.length
    };
  });
  const failedStep=stepTrace.find(s=>s.status==='failed');
  const lastTool=failedStep?.tools.at(-1);
  const lastToolDiagnostic=lastTool&&(!lastTool.ok||lastTool.truncated)
    ? [lastTool.name,lastTool.errorCode,lastTool.errorMessage,lastTool.truncated?'truncated':null].filter(Boolean).join(': ')
    : null;
  const reason=clean(json?.planError)??failures.find(s=>s.failureReason)?.failureReason??failures.find(s=>s.verificationReason)?.verificationReason??(run?.status!=='completed'?clean(run?.final_message):null);
  const diagnostic=[reason,lastToolDiagnostic].filter(Boolean).join(' | ')||null;
  const convergenceTrace=(Array.isArray(run?.convergence_trace)?run.convergence_trace:[]).slice(0,100).filter(x=>['checkpoint','invalidated','test_failed','write_blocked','review_ready','review_pending','review_continue','review_blocked','review_invalid'].includes(x?.kind)).map(x=>({kind:x.kind,revision:Number.isInteger(x.revision)?x.revision:null,passingRevisions:Number.isInteger(x.passingRevisions)?x.passingRevisions:null,observedFileCount:Number.isInteger(x.observedFileCount)?x.observedFileCount:null,fingerprint:typeof x.fingerprint==='string'&&/^[0-9a-f]{64}$/i.test(x.fingerprint)?x.fingerprint:null,reason:['verification_budget','repeated_passing_revision'].includes(x.reason)?x.reason:null,remainingTokens:Number.isFinite(x.remainingTokens)?x.remainingTokens:null,reservedTokens:Number.isFinite(x.reservedTokens)?x.reservedTokens:null}));
  const pc=run?.plan_compilation??json?.plan?.metadata?.plan_compilation;
  const planCompilation=pc&&['bound_canonical','bound_explicit_argv','bound_test_reference','nonlocal_plan','no_terminal_command','ambiguous_test_intent','not_configured'].includes(pc.reason)?{reason:pc.reason,isolation:pc.isolation===true,deterministicStepId:clean(pc.deterministicStepId),addedDependencies:Number.isInteger(pc.addedDependencies)?pc.addedDependencies:null}:null;
  const evidenceRecovered=stepTrace.some(s=>s.evidenceRecovered);
  const admissionStopped=stepTrace.some(s=>s.terminationReason==='token_admission');
  return {diagnostic,planCompilation,evidenceRecovered,admissionStopped,stepFailures:failures,stepTrace,convergenceTrace,gateVerdict:clean(gateVerdict),modelCalls:Number.isFinite(run?.model_calls)?run.model_calls:null,budgetOverrunTokens,budgetExceeded};
}

export function forgeUsage(run) {
  const total=run?.metrics_source!=='unknown'&&Number.isFinite(run?.total_tokens)?run.total_tokens:null;
  const trace=Array.isArray(run?.model_usage_trace)?run.model_usage_trace:[];
  const calls=trace.filter(x=>Number.isFinite(x.promptTokens)&&Number.isFinite(x.completionTokens)&&Number.isFinite(x.totalTokens)).map(x=>({
    phase:x.phase==='planner'?'planner':'agent',inputTokens:x.promptTokens,outputTokens:x.completionTokens,totalTokens:x.totalTokens,
    cachedInputTokens:Number.isFinite(x.cachedPromptTokens)?x.cachedPromptTokens:null,
    cacheCreationInputTokens:Number.isFinite(x.cacheCreationPromptTokens)?x.cacheCreationPromptTokens:null,
    durationMs:Number.isFinite(x.durationMs)?x.durationMs:null,
    requestContext:x.requestContext&&typeof x.requestContext==='object'?Object.fromEntries(['system','user','assistant','toolResults','other','toolSchemas','estimatedInput','projectedSavings','admissionEstimate'].filter(k=>Number.isFinite(x.requestContext[k])).map(k=>[k,x.requestContext[k]])):null
  }));
  const sum=key=>calls.reduce((acc,x)=>acc+x[key],0);
  const complete=calls.length>0&&calls.length===run?.model_calls&&sum('totalTokens')===total;
  return {usage:total===null?null:{totalTokens:total,inputTokens:complete?sum('inputTokens'):null,outputTokens:complete?sum('outputTokens'):null,cachedInputTokens:complete&&calls.every(x=>x.cachedInputTokens!==null)?sum('cachedInputTokens'):null},modelUsageTrace:calls,modelUsageComplete:complete};
}

// Only surface known CLI initialization errors. Never preserve raw stderr/transcripts.
export function forgeStartupDiagnostic(result, hasRun) {
  if (hasRun || result.code === 0) return null;
  const stderr = result.stderr ?? '';
  if (/未知参数[^\r\n]*--execution\b/.test(stderr)) return 'Built CLI does not recognize --execution. Rebuild with pnpm exec tsc -b tsconfig.build.json --force.';
  if (/参数缺少取值[^\r\n]*--execution\b/.test(stderr)) return 'Built CLI reports a missing --execution argument.';
  if (/ERR_MODULE_NOT_FOUND|Cannot find module|Cannot find package/i.test(stderr)) return 'Built CLI could not load a module. Run pnpm install --frozen-lockfile and force rebuild.';
  if (/\[CONFIG_INVALID\]/.test(stderr)) return 'CLI configuration validation failed (CONFIG_INVALID); check configuration locally.';
  if (/未知参数|参数缺少取值|未知命令/.test(stderr)) return 'CLI argument validation failed; inspect built CLI help.';
  return 'CLI exited before recording a task (exit '+String(result.code)+'); inspect local build and configuration.';
}

export async function createAdapters(options, repo) {
  const env=localEnv();
  const adapters={};
  if(options.agents.includes('forgex')){
    if(!existsSync(CLI_ENTRY))throw Error('ForgeX CLI not built. Run pnpm build first.');
    const help=await runProcess(process.execPath,[CLI_ENTRY,'--help'],{cwd:repo,env,timeoutMs:15000});
    if(help.code!==0||(!help.stdout.includes('--execution plan|fast|repair|auto')||!help.stdout.includes('--context-profile standard|compact')))throw Error('Built ForgeX CLI does not advertise --execution plan|fast|repair|auto. Run pnpm exec tsc -b tsconfig.build.json --force, then retry. No model requests were made.');
    const api = options.auth === 'api-key' ? loadApiModel(options) : null;
    const model = api?.model ?? loadForgeModel(options.forgexConfig,options.model);
    if (!api) {
      const status=await runProcess(process.execPath,[CLI_ENTRY,'auth','status'],{cwd:repo,env,timeoutMs:15000});
      if(status.code!==0||!status.stdout.includes('ChatGPT 计划用量：已连接'))throw Error('ForgeX ChatGPT plan is not authorized. Run node apps/cli/dist/main.js auth login.');
    }
    adapters.forgex={
      model:model.model, execution:options.execution??'plan', contextProfile:options.contextProfile??'standard', auth:api?'API key':'ChatGPT plan', thinking:model.deepseekThinking??'provider_default', sandbox:'trusted; no OS command sandbox guarantee', version:'source build',
      async run(task,ws,art,signal){
        const db=join(art,'events.jsonl'), cfg=join(art,'config.json');
        writeFileSync(cfg,JSON.stringify({
          model,security:{mode:'trusted',workspaceRoots:[ws],writableRoots:[ws],remoteHosts:[],requireApprovalForWrite:false,requireApprovalForExecute:false,commandTimeoutMs:60000,auditLogPath:join(art,'audit.jsonl')},
          memory:{enabled:false,autoRecall:false,autoSave:false},session:{dbPath:db},
          agent:{maxIterations:24,maxConcurrency:2,subagentMaxConcurrency:1,taskBudget:{maxDurationMs:options.timeoutMs,maxTokens:options.maxTokens??150000,maxToolCalls:100,maxIterations:48,maxConcurrentWorkers:1,maxTotalWorkers:2}},
          verification:{auto:false,commands:[{name:'tests',program:'node',args:['--experimental-strip-types','public-test.mjs']}]}
        }),{mode:0o600});
        const r=await runProcess(process.execPath,[CLI_ENTRY,'run',task.prompt,'--json','--yes','--config',cfg,'--execution',options.execution??'plan','--context-profile',options.contextProfile??'standard',...(options.repair?['--repair']:[])],{cwd:ws,env:api?apiChildEnv(art,api.key):env,timeoutMs:options.timeoutMs,signal});
        const j=parseJsonOutput(r.stdout);let run,database;
        try{database=readDatabase(db);run=database.runs.find(x=>x.run_id===j?.runId)??database.runs[0]}catch{}
        const status=j?.taskStatus??run?.status??'unknown';
        const diagnostics=forgeDiagnostics(database,run,j,api?.key,options.maxTokens??150000);
        const startupDiagnostic=forgeStartupDiagnostic(r,Boolean(run||j?.runId));
        return {selectedExecution:['fast','plan','repair'].includes(run?.selected_execution)?run.selected_execution:options.execution==='auto'?(j?.plan?.metadata?.execution_path??(Array.isArray(j?.plan?.steps)?'plan':null)):options.execution??'plan',safeStopGateMode:['diagnostic','repair'].includes(run?.safe_stop_gate_mode)?run.safe_stop_gate_mode:null,routeReason:['default_plan','explicit','special_mode','broad_or_ambiguous','local_edit','local_edit_configured_tests'].includes(run?.route_reason)?run.route_reason:null,selectedContextProfile:['standard','compact'].includes(run?.context_profile)?run.context_profile:null,repair:j?.repair?{attempted:j.repair.attempted===true,eligible:j.repair.eligible===true,firstVerdict:j.repair.first_verdict??null,rerunVerdict:j.repair.rerun_verdict??null}:null,exitCode:r.code,durationMs:r.durationMs,recovered:status==='completed'&&r.code===0&&(diagnostics.evidenceRecovered||run?.safe_stop_gate_mode==='repair'||j?.repair?.rerun_verdict==='passed'),terminationReason:diagnostics.admissionStopped?'token_admission':diagnostics.budgetExceeded?'budget_exceeded':diagnostics.stepFailures.some(s=>s.failureReason?.includes('loop_detected'))?'loop_detected':diagnostics.stepFailures.some(s=>s.failureReason?.includes('max_iterations'))?'max_iterations':null,repairAdmissionReserve:Number.isFinite(run?.repair_admission_reserve)?run.repair_admission_reserve:null,failure:status==='completed'&&r.code===0?null:status==='invalid_plan'?'invalid_plan':diagnostics.budgetExceeded?'budget_exceeded':startupDiagnostic&&processFailure(r)==='agent_exit_nonzero'?'cli_startup_failed':processFailure(r),status,...diagnostics,diagnostic:diagnostics.diagnostic??startupDiagnostic,
          ...forgeUsage(run),
          toolCalls:Number.isFinite(run?.tool_calls)?run.tool_calls:null,toolCallsDefinition:'ForgeX persisted task tool calls'};
      }
    };
  }
  if(options.agents.includes('codex')){
    const command=codexCommand();
    const status=await runProcess(command,['login','status'],{cwd:repo,env,timeoutMs:15000});
    if(status.code!==0||!/logged in using chatgpt|signed in with chatgpt|chatgpt account/i.test(status.stdout+'\n'+status.stderr))throw Error('Codex ChatGPT login not confirmed. Run codex login and codex login status; API-key mode is not used by this benchmark.');
    const version=await runProcess(command,['--version'],{cwd:repo,env,timeoutMs:15000});
    const model=options.codexModel??options.model??null;
    adapters.codex={
      model:model??'configured Codex default (not inferred)',auth:'ChatGPT plan',sandbox:'workspace-write',version:version.code===0?version.stdout.trim().slice(0,100):'unknown',
      async run(task,ws,art,signal){
        const args=['-a','never','exec','--json','--sandbox','workspace-write',...(model?['--model',model]:[]),'-'];
        const r=await runProcess(command,args,{cwd:ws,env,timeoutMs:options.timeoutMs,input:task.prompt,signal});
        const parsed=parseCodex(r.stdout);
        return {exitCode:r.code,durationMs:r.durationMs,failure:processFailure(r),...parsed};
      }
    };
  }
  return adapters;
}
