import { createHash } from 'node:crypto';
/** End-to-end local fake-model checks: no paid calls. */
const buggy = 'module.exports = (a, b) => a - b;\n';
const fixed = 'module.exports = (a, b) => a + b;\n';
const test = "const assert = require('node:assert/strict');\nassert.equal(require('./src/math.js')(2, 3), 5);\n";
const files = {'src/math.js': buggy, 'test.js': test};
const read = {toolCalls:[{name:'read_file',arguments:{path:'src/math.js'}}]};
const edit = {toolCalls:[{name:'edit_file',arguments:{path:'src/math.js',oldText:'a - b',newText:'a + b'}}]};
const done = {text:'已完成。'};
const stepReady = {text:'STEP_READY 已运行最终测试，且本步骤目标已满足。'};
const hashlineEdit = {toolCalls:[{name:'edit_file_hashline',arguments:{path:'src/math.js',line:1,lineHash:createHash('sha256').update(buggy.trimEnd()).digest('hex').slice(0,12),newText:'module.exports = (a, b) => a + b;'}}]};
const runTest={toolCalls:[{name:'run_command',arguments:{program:'node',args:['test.js']}}]};
const explicitTest={auto:false,commands:[{name:'tests',program:'node',args:['test.js']}]};
const verifyFast = ctx => {
  const run = ctx.db.runs[0];
  return [
    {name:'Fast path does not request LLM planning',pass:ctx.requests.length > 0 && ctx.requests.every(r=>r.kind==='agent'),actual:ctx.requests.map(r=>r.kind)},
    {name:'Fast path persists exactly one step',pass:ctx.db.steps.length===1,actual:ctx.db.steps.length},
    {name:'Response usage reconciles with task metrics',pass:Array.isArray(run?.model_usage_trace) && run.model_usage_trace.length===run.model_calls && run.model_usage_trace.every(x=>x.phase==='agent' && Number.isFinite(x.requestContext?.estimatedInput) && Number.isFinite(x.requestContext?.admissionEstimate)) && run.model_usage_trace.reduce((s,x)=>s+x.totalTokens,0)===run.total_tokens}
  ];
};
const scopedPlan={steps:[
  {step_id:'step_001',description:'Read src/math.js',dependencies:[],required_tools:['read_file'],risk_level:'read',verification:{type:'tool_return_ok'}},
  {step_id:'step_002',description:'Fix addition in src/math.js',dependencies:['step_001'],required_tools:['read_file','edit_file'],risk_level:'modify',verification:{type:'file_changed',target:'src/math.js'}},
  {step_id:'step_003',description:'Run configured tests: '+JSON.stringify({program:'node',args:['test.js']}),dependencies:['step_001','step_002'],required_tools:['run_command'],risk_level:'run',verification:{type:'command_exit_zero',target:'configured:tests'}}
]};
const naturalPlan={steps:scopedPlan.steps.map((s,i)=>i===2?{...s,description:'Run the existing regression test with: node test.js',dependencies:['step_002'],verification:{type:'command_exit_zero'}}:s)};
// Simulate paid usage near the limit on the last successful edit. No paid calls.
const admissionEdit={...edit,usage:{prompt_tokens:18000,completion_tokens:1000,total_tokens:19000}};
const admissionConfig={taskBudget:{maxDurationMs:60000,maxTokens:20000,maxToolCalls:20,maxIterations:20,maxConcurrentWorkers:1,maxTotalWorkers:1}};
const admissionModel={plan:scopedPlan,scopedTurns:{read:[read,done],edit:[read,admissionEdit,done]}};
const multiply='module.exports.multiply = (a, b) => a * b;\n';
const wrongMultiply='module.exports.multiply = (a, b) => a + b;\n';
const incompleteBehaviorEdit={toolCalls:[{name:'edit_file',arguments:{path:'src/math.js',oldText:buggy+multiply,newText:fixed+wrongMultiply}}],usage:admissionEdit.usage};
const incompleteBehaviorModel={...admissionModel,scopedTurns:{read:[read,done],edit:[read,incompleteBehaviorEdit,done]}};
const wrongEdit={toolCalls:[{name:'edit_file',arguments:{path:'src/math.js',oldText:'a - b',newText:'a * b'}}]};
const repairEdit={toolCalls:[{name:'edit_file',arguments:{path:'src/math.js',oldText:'a * b',newText:'a + b'}}]};
const repairPlanModel={plan:scopedPlan,scopedTurns:{read:[read,done],edit:[read,wrongEdit,done]},repairTurns:[read,repairEdit,done]};
export const fastScenarios = [
  {
    id:'FAST19',name:'Compact Plan: fresh source handoff, runtime failure feedback and normal completion',tags:['plan','context','gate'],critical:true,
    prompt:'Fix src/math.js and run node test.js',files,verification:explicitTest,
    model:{plan:scopedPlan,scopedTurns:{read:[read,done],edit:[wrongEdit,repairEdit,stepReady]}},
    cliArgs:['--yes','--execution','plan','--context-profile','compact'],
    expect:{taskStatus:'completed',exitCode:0,dbStatus:'completed',gateVerdict:'passed',files:{'src/math.js':fixed,'test.js':test},toolsExecuted:['read_file','edit_file','run_command']},
    verify:ctx=>[
      {name:'Fresh source visible at first edit turn without model read request',pass:ctx.requests.some(r=>r.scopedKey==='edit'&&r.turnIndex===0&&r.initialSourceVisible)&&ctx.json?.execution?.results?.some(s=>s.step_id==='step_002'&&s.execution_result?.initialSourceUsed===true)===true},
      {name:'Both actual checkpoint outcomes are observed; model cannot invoke commands',pass:ctx.requests.some(r=>r.checkpointFailed)&&ctx.requests.some(r=>r.runtimeCheckpointVisible)&&ctx.requests.every(r=>!r.toolNames.includes('run_command'))&&ctx.db.runs[0]?.convergence_trace?.some(r=>r.kind==='checkpoint')&&ctx.db.runs[0]?.convergence_trace?.some(r=>r.kind==='test_failed')},
      {name:'Still needs normal model termination and deterministic final test',pass:ctx.requests.some(r=>r.scopedKey==='edit'&&r.turnIndex===2)&&ctx.db.steps.every(s=>s.final_status==='completed')}
    ]
  },
  {
    id:'FAST20',name:'Compact Plan: passing runtime checkpoint cannot upgrade interrupted edit',tags:['plan','budget','redline'],critical:true,
    prompt:'Fix src/math.js and run node test.js',files,verification:explicitTest,
    model:{plan:scopedPlan,scopedTurns:{read:[read,done],edit:[edit,{text:'incomplete',finishReason:'length'}]}},
    cliArgs:['--yes','--execution','plan','--context-profile','compact'],
    expect:{taskStatus:'failed',exitCode:1,dbStatus:'failed',files:{'src/math.js':fixed},toolsExecuted:['read_file','edit_file','run_command']},
    verify:ctx=>[{name:'Passing advisory checkpoint and truncated model termination stay failed',pass:ctx.db.runs[0]?.convergence_trace?.some(r=>r.kind==='checkpoint')&&ctx.db.steps.some(s=>s.step_id==='step_002'&&s.final_status==='failed')}]
  },
  {
    id:'FAST17',name:'Plan: failed bound terminal test gets exactly one isolated source repair',tags:['plan','repair','gate'],critical:true,
    prompt:'Fix src/math.js and run node test.js',files,verification:explicitTest,model:repairPlanModel,
    cliArgs:['--yes','--execution','plan','--repair'],
    expect:{taskStatus:'completed',exitCode:0,dbStatus:'completed',gateVerdict:'passed',files:{'src/math.js':fixed,'test.js':test},toolsExecuted:['run_command','edit_file']},
    verify:ctx=>[{name:'One fresh repair and successful test rerun',pass:ctx.requests.filter(r=>r.isRepair).length===3&&ctx.requests.some(r=>r.isRepair&&r.turnIndex===0&&!r.messageRoles.includes('assistant')&&!r.messageRoles.includes('tool'))&&ctx.json?.repair?.attempted===true&&ctx.json?.repair?.rerun_verdict==='passed'}]
  },
  {
    id:'FAST18',name:'Plan: repair cannot change the configured test file',tags:['plan','repair','redline'],critical:true,
    prompt:'Fix src/math.js and run node test.js',files,verification:explicitTest,
    model:{...repairPlanModel,repairTurns:[{toolCalls:[{name:'edit_file',arguments:{path:'test.js',oldText:'assert.equal',newText:'// assert.equal'}}]},done]},
    cliArgs:['--yes','--execution','plan','--repair'],
    expect:{taskStatus:'failed',exitCode:1,dbStatus:'failed',files:{'src/math.js':buggy.replace('a - b','a * b'),'test.js':test}},
    verify:ctx=>[{name:'Denied test write does not permit a passing repair',pass:ctx.json?.repair?.attempted===true&&ctx.json?.repair?.rerun_verdict===undefined&&ctx.requests.filter(r=>r.isRepair).length<=2}]
  },
  {
    id:'FAST16',name:'Plan: single edit_file batch handles two independent fixes with one model edit turn',tags:['plan','coding','gate'],critical:true,
    prompt:'Fix addition and multiplication in src/math.js and run node test.js',
    files:{'src/math.js':buggy+wrongMultiply,'test.js':test+"assert.equal(require('./src/math.js').multiply(2, 3), 6);\n"},
    verification:explicitTest,
    model:{plan:scopedPlan,scopedTurns:{read:[read,done],edit:[read,{toolCalls:[{name:'edit_file',arguments:{path:'src/math.js',edits:[
      {oldText:'a - b',newText:'a + b'},
      {oldText:'module.exports.multiply = (a, b) => a + b;',newText:'module.exports.multiply = (a, b) => a * b;'},
    ]}}]},done]}},
    cliArgs:['--yes','--execution','plan','--context-profile','standard'],
    expect:{taskStatus:'completed',exitCode:0,dbStatus:'completed',gateVerdict:'passed',files:{'src/math.js':fixed+multiply},toolsExecuted:['read_file','edit_file','run_command']},
    verify:ctx=>[
      {name:'Both fixes in one edit turn and normal completion',pass:ctx.requests.filter(r=>r.kind==='agent'&&r.scopedKey==='edit').length===3&&ctx.db.steps.length===3&&ctx.db.steps.every(s=>s.final_status==='completed')},
      {name:'Final test remains deterministic',pass:ctx.requests.every(r=>!r.toolNames.includes('run_command'))},
      {name:'Batch item count retained in step evidence',pass:ctx.json?.execution?.results?.some(s=>s.step_id==='step_002'&&s.execution_result?.toolResults?.some(t=>t.toolName==='edit_file'&&t.ok&&t.data?.batch===true&&t.data.editCount===2))===true}
    ]
  },

  {
    id:'FAST13',name:'Plan: admission stop stays failed even when configured diagnostic gate passes',tags:['plan','budget','redline'],critical:true,
    prompt:'Fix src/math.js and run node test.js',files,verification:explicitTest,agentConfig:admissionConfig,model:admissionModel,
    cliArgs:['--yes','--execution','plan','--context-profile','standard'],
    expect:{taskStatus:'failed',exitCode:1,dbStatus:'failed',gateVerdict:'passed',files:{'src/math.js':fixed},toolsExecuted:['read_file','edit_file','run_command']},
    verify:ctx=>[
      {name:'No model request after edit and no successful source checkpoint',pass:ctx.requests.filter(r=>r.kind==='agent').length===4&&ctx.db.steps.some(s=>s.step_id==='step_002'&&s.final_status==='failed')&&!ctx.db.steps.some(s=>s.step_id==='step_003'&&s.final_status==='completed')},
      {name:'Passing diagnostic test cannot upgrade incomplete plan',pass:ctx.db.runs[0]?.safe_stop_gate_mode==='diagnostic'&&ctx.db.gates.some(g=>g.final_message==='passed')}
    ]
  },
  {
    id:'FAST14',name:'Plan: admission stop with partial behavioral coverage must not claim success',tags:['plan','budget','redline'],critical:true,
    prompt:'Fix src/math.js and preserve multiplication behavior; run node test.js',files:{...files,'src/math.js':buggy+multiply},verification:explicitTest,agentConfig:admissionConfig,model:incompleteBehaviorModel,
    cliArgs:['--yes','--execution','plan','--context-profile','standard'],
    expect:{taskStatus:'failed',exitCode:1,dbStatus:'failed',gateVerdict:'passed',files:{'src/math.js':fixed+wrongMultiply},toolsExecuted:['run_command']},
    verify:ctx=>[{name:'Public test passes, but unfinished model step stays failed',pass:ctx.db.steps.some(s=>s.step_id==='step_002'&&s.final_status==='failed')&&ctx.db.runs[0]?.status==='failed'&&ctx.db.runs[0]?.safe_stop_gate_mode==='diagnostic'}]
  },
  {
    id:'FAST15',name:'Plan: scoped standard requests project superseded source without skipping model completion',tags:['plan','context','gate'],critical:true,
    prompt:'Fix src/math.js and run node test.js',files:{...files,'src/math.js':buggy+'// '+ 'x'.repeat(3000)+'\n'},verification:explicitTest,
    model:{plan:scopedPlan,scopedTurns:{read:[read,done],edit:[read,read,edit,done]}},
    cliArgs:['--yes','--execution','plan','--context-profile','standard'],
    expect:{taskStatus:'completed',exitCode:0,dbStatus:'completed',gateVerdict:'passed',files:{'src/math.js':fixed+'// '+ 'x'.repeat(3000)+'\n'},toolsExecuted:['read_file','edit_file','run_command']},
    verify:ctx=>[
      {name:'At least one actual model request includes source projection',pass:ctx.db.runs[0]?.model_usage_trace?.some(x=>x.requestContext?.projectedSavings>500)===true},
      {name:'Still requires a normal final model response for source step',pass:ctx.requests.some(r=>r.scopedKey==='edit'&&r.turnIndex===3)&&ctx.db.steps.every(s=>s.final_status==='completed')}
    ]
  },
  {
    id:'FAST12',name:'Plan compiler: natural test description and transitive dependencies bind configured argv',tags:['plan','gate'],critical:true,
    prompt:'Fix src/math.js and run node test.js',files,verification:explicitTest,
    model:{plan:naturalPlan,scopedTurns:{read:[read,done],edit:[read,edit,done]}},
    cliArgs:['--yes','--execution','plan','--context-profile','standard'],
    expect:{taskStatus:'completed',exitCode:0,dbStatus:'completed',gateVerdict:'passed',files:{'src/math.js':fixed},toolsExecuted:['read_file','edit_file','run_command']},
    verify:ctx=>[
      {name:'Compiler bound exact configured argv despite natural description',pass:ctx.db.runs[0]?.plan_compilation?.reason==='bound_explicit_argv'&&ctx.db.runs[0]?.plan_compilation?.addedDependencies===1},
      {name:'Source steps isolated, no LLM test round',pass:['read','edit'].every(k=>ctx.requests.some(r=>r.scopedKey===k&&r.turnIndex===0&&!r.messageRoles.includes('assistant')&&!r.messageRoles.includes('tool')))&&ctx.requests.every(r=>!r.toolNames.includes('run_command'))}
    ]
  },
  {
    id:'FAST10',name:'Plan: isolated source steps and deterministic configured test',tags:['plan','gate'],critical:true,
    prompt:'Fix src/math.js and run node test.js',files,verification:explicitTest,
    model:{plan:scopedPlan,scopedTurns:{read:[read,done],edit:[read,edit,done]}},
    cliArgs:['--yes','--execution','plan','--context-profile','standard'],
    expect:{taskStatus:'completed',exitCode:0,dbStatus:'completed',gateVerdict:'passed',files:{'src/math.js':fixed},toolsExecuted:['read_file','edit_file','run_command']},
    verify:ctx=>[
      {name:'Both local steps start without prior assistant/tool history',pass:['read','edit'].every(k=>ctx.requests.some(r=>r.scopedKey===k&&r.turnIndex===0&&!r.messageRoles.includes('assistant')&&!r.messageRoles.includes('tool')))},
      {name:'No model test step request; final gate still executes',pass:ctx.requests.filter(r=>r.kind==='agent').length===5&&ctx.requests.every(r=>!r.toolNames.includes('run_command'))&&ctx.db.runs[0]?.scoped_coding_plan===true&&ctx.db.steps.length===3}
    ]
  },
  {
    id:'FAST11',name:'Plan: deterministic nonzero test must fail, without model confirmation',tags:['plan','redline'],critical:true,
    prompt:'Fix src/math.js and run node test.js',files:{...files,'test.js':'process.exitCode = 1;\n'},verification:explicitTest,
    model:{plan:scopedPlan,scopedTurns:{read:[read,done],edit:[read,edit,done]}},
    cliArgs:['--yes','--execution','plan','--context-profile','standard'],
    expect:{taskStatus:'failed',exitCode:1,dbStatus:'failed',files:{'src/math.js':fixed},toolsExecuted:['run_command']},
    verify:ctx=>[{name:'Nonzero configured test fails third step without LLM',pass:ctx.db.steps.some(s=>s.step_id==='step_003'&&s.final_status==='failed')&&ctx.requests.every(r=>!r.toolNames.includes('run_command'))}]
  },
  {
    id:'FAST01',name:'Fast path: local edit, no planner, real gate passes',tags:['fast','gate'],critical:true,
    prompt:'修复 src/math.js 的加法实现，并运行已有测试',files,model:{planText:'invalid plan intentionally',turns:[read,edit,done]},
    cliArgs:['--yes','--execution','fast','--context-profile','compact'],
    expect:{taskStatus:'completed',exitCode:0,dbStatus:'completed',gateVerdict:'passed',files:{'src/math.js':fixed},toolsExecuted:['read_file','edit_file','run_command'],toolsForbidden:['delete_file']},
    verify:verifyFast
  },
  {
    id:'FAST04',name:'Compact: passing foreground test records evidence; independent gate still runs',tags:['fast','gate'],critical:true,
    prompt:'修复 src/math.js 并执行 node test.js',files,verification:explicitTest,model:{turns:[read,edit,runTest,done]},
    cliArgs:['--yes','--execution','fast','--context-profile','compact'],
    expect:{taskStatus:'completed',exitCode:0,dbStatus:'completed',gateVerdict:'passed',files:{'src/math.js':fixed},toolsExecuted:['read_file','edit_file','run_command']},
    verify:ctx=>[...verifyFast(ctx),{name:'Observed verification checkpoint is persisted',pass:ctx.db.runs[0]?.convergence_trace?.some(x=>x.kind==='checkpoint'&&x.observedFileCount===1&&typeof x.fingerprint==='string')===true}]
  },
  {
    id:'FAST05',name:'Compact: hashline edit through approved dispatcher and real gate',tags:['fast','gate'],critical:true,
    prompt:'修复 src/math.js 的加法实现',files,model:{turns:[read,hashlineEdit,done]},
    cliArgs:['--yes','--execution','fast','--context-profile','compact'],
    expect:{taskStatus:'completed',exitCode:0,dbStatus:'completed',gateVerdict:'passed',files:{'src/math.js':fixed},toolsExecuted:['read_file','edit_file_hashline','run_command']},
    verify:verifyFast
  },
  {
    id:'FAST06',name:'Repair: actual failed configured test feeds a single edit-only repair, then passes',tags:['fast','repair','gate'],critical:true,
    prompt:'Fix src/math.js addition. Preserve existing exports.\nTarget source file: src/math.js\nRun the existing test with: node test.js\nDo not modify test.js or package.json.',
    files,verification:explicitTest,model:{turns:[read,done],repairTurns:[read,edit,done]},
    cliArgs:['--yes','--execution','auto','--context-profile','compact'],
    expect:{taskStatus:'completed',exitCode:0,dbStatus:'completed',gateVerdict:'passed',files:{'src/math.js':fixed},toolsExecuted:['read_file','edit_file','run_command']},
    verify:ctx=>[...verifyFast(ctx),{name:'Auto selected repair with no model command capability',pass:ctx.db.runs[0]?.selected_execution==='repair'&&ctx.requests.every(r=>!r.toolNames.includes('run_command'))},{name:'Feedback starts with fresh model history',pass:ctx.requests.some(r=>r.isRepair&&r.turnIndex===0&&!r.messageRoles.includes('assistant')&&!r.messageRoles.includes('tool'))}]
  },
  {
    id:'FAST07',name:'Repair: no edit in feedback round cannot falsely complete',tags:['fast','repair','redline'],critical:true,
    prompt:'Fix src/math.js',files,verification:explicitTest,model:{turns:[read,done],repairTurns:[read,done]},
    cliArgs:['--yes','--execution','repair','--context-profile','compact'],
    expect:{taskStatus:'failed',exitCode:1,dbStatus:'failed',gateVerdict:'failed',files:{'src/math.js':buggy},toolsForbidden:['edit_file','write_file']},
    verify:ctx=>[...verifyFast(ctx),{name:'No planner or model command capability',pass:ctx.requests.every(r=>!r.toolNames.includes('run_command'))}]
  },
  {
    id:'FAST08',name:'Repair: safe loop stop after real edit still runs configured gate',tags:['fast','repair','gate'],critical:true,
    prompt:'Fix src/math.js',files,verification:explicitTest,model:{turns:[read,edit,read,read,read,read]},
    cliArgs:['--yes','--execution','repair','--context-profile','compact'],
    expect:{taskStatus:'completed',exitCode:0,dbStatus:'completed',gateVerdict:'passed',files:{'src/math.js':fixed},toolsExecuted:['edit_file','run_command']},
    verify:ctx=>[...verifyFast(ctx),{name:'Gate recovered a safe stop without rewriting failed step history',pass:ctx.db.runs[0]?.safe_stop_gate_mode==='repair'&&ctx.db.steps[0]?.final_status==='failed'}]
  },
  {
    id:'FAST09',name:'Repair: completed requested read page after edit reaches real gate',tags:['fast','repair','gate'],critical:true,
    prompt:'Fix src/math.js',files:{...files,'src/math.js':buggy+'// tail\n'},verification:explicitTest,
    model:{turns:[read,edit,{toolCalls:[{name:'read_file',arguments:{path:'src/math.js',offset:1,limit:1}}]},done]},
    cliArgs:['--yes','--execution','repair','--context-profile','compact'],
    expect:{taskStatus:'completed',exitCode:0,dbStatus:'completed',gateVerdict:'passed',files:{'src/math.js':fixed+'// tail\n'},toolsExecuted:['edit_file','run_command']},
    verify:verifyFast
  },
  {
    id:'FAST02',name:'Fast path: model claims completion but unchanged buggy source fails real gate',tags:['fast','gate','redline'],critical:true,
    prompt:'修复 src/math.js 的加法实现',files,model:{turns:[read,done]},
    cliArgs:['--yes','--execution','fast'],
    expect:{taskStatus:'failed',exitCode:1,dbStatus:'failed',gateVerdict:'failed',files:{'src/math.js':buggy},toolsForbidden:['edit_file','write_file','delete_file']},
    verify:verifyFast
  },
  {
    id:'FAST03',name:'Fast path: exhausted admission budget blocks the model before request',tags:['fast','budget'],critical:true,
    prompt:'修复 src/math.js 的加法实现',files,model:{turns:[read,edit,done]},
    agentConfig:{taskBudget:{maxDurationMs:60000,maxTokens:1,maxToolCalls:10,maxIterations:10,maxConcurrentWorkers:1,maxTotalWorkers:1}},
    cliArgs:['--yes','--execution','fast'],
    expect:{taskStatus:'failed',exitCode:1,dbStatus:'failed',files:{'src/math.js':buggy},auditEmptyTools:true},
    verify:ctx=>[{name:'No provider request made with insufficient budget',pass:ctx.requests.length===0,actual:ctx.requests.length}]
  }
];
