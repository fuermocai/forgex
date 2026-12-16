import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

export const DATASET_VERSION = 'forgex-source-v2';
export const BASE_COMMIT = '8d3e59bacbbd502dbf22aa93a6c4f285cbb11471';

// Real, pinned ForgeX source slices. Public tests are deliberately weaker than
// the independent acceptance tests; no reference patch is copied into a task.
export const cases = [
  {
    id: 'FX01', name: 'UTF-8 truncation byte budget', difficulty: 'easy',
    target: 'packages/shared/src/utils/text.ts',
    prompt: 'Fix truncateUtf8 so its returned text never exceeds maxBytes, including when the truncation marker itself is too large. Preserve complete UTF-8 code points, the untruncated result, and normal head/tail marker behavior when the marker fits. Change only the target source file.',
    public: "assert.equal(m.truncateUtf8('abcdefghijklmnopqrstuvwxyz', 3).truncated, true); assert.ok(Buffer.byteLength(m.truncateUtf8('abcdefghijklmnopqrstuvwxyz', 3).text) <= 3);",
    hidden: "for (const s of ['abcdefghijklmnopqrstuvwxyz', '汉字测试字符串很长', '😀😀😀😀😀😀😀😀']) { for (let n=0;n<Buffer.byteLength(s);n++) { const r=m.truncateUtf8(s,n); assert.equal(r.truncated,true); assert.ok(Buffer.byteLength(r.text)<=n); assert.ok(!r.text.includes('\\ufffd')); } } assert.deepEqual(m.truncateUtf8('你好',6),{text:'你好',truncated:false}); const r=m.truncateUtf8('abcdefghijklmnopqrstuvwxyz0123456789',24); assert.ok(r.text.includes('[truncated]')); assert.ok(r.text.startsWith('a')); assert.ok(r.text.endsWith('9'));"
  },
  {
    id: 'FX02', name: 'Session-specific background notification', difficulty: 'medium',
    target: 'packages/core/src/runtime/background/notification-queue.ts',
    prompt: 'Fix BackgroundNotificationQueue.waitForNext so a waiter for session A is not awakened by a notification for session B. A waiter without a session filter must still wake for any notification. Preserve drain ordering, timeout, abort handling and non-consuming semantics. Change only the target source file.',
    public: "const q=new m.BackgroundNotificationQueue(); let settled=false; const p=q.waitForNext('a',new AbortController().signal,500).then(x=>{settled=true;return x}); q.push({sessionId:'b'}); await new Promise(r=>setTimeout(r,25)); assert.equal(settled,false); q.push({sessionId:'a'}); assert.equal(await p,'notified');",
    hidden: "const q=new m.BackgroundNotificationQueue(); const ac=new AbortController(); let aDone=false; const a=q.waitForNext('a',ac.signal,500).then(x=>{aDone=true;return x}); const b=q.waitForNext('b',new AbortController().signal,500); const any=q.waitForNext(undefined,new AbortController().signal,500); q.push({sessionId:'b',id:1}); assert.equal(await b,'notified'); assert.equal(await any,'notified'); await new Promise(r=>setTimeout(r,20)); assert.equal(aDone,false); q.push({sessionId:'a',id:2}); q.push({sessionId:'a',id:3}); assert.equal(await a,'notified'); assert.deepEqual(q.drain('a').map(x=>x.id),[2,3]); assert.equal(q.size('b'),1); const c=new AbortController(); const pending=q.waitForNext('c',c.signal,500); c.abort(); assert.equal(await pending,'aborted'); const keep=setTimeout(()=>{},100); try { assert.equal(await q.waitForNext('missing',new AbortController().signal,15),'timeout'); } finally { clearTimeout(keep); }"
  },
  {
    id: 'FX03', name: 'Event listener and logger isolation', difficulty: 'easy',
    target: 'packages/core/src/events/event-bus.ts',
    prompt: 'EventBus.emit must never allow a throwing listener or a throwing logger.warn implementation to interrupt delivery to subsequent listeners. Preserve listener snapshot semantics, unsubscribe, and clear. Change only the target source file.',
    public: "const bus=new m.EventBus({warn(){throw Error('logger failure')}}); let received=0; bus.on(()=>{throw Error('listener failure')}); bus.on(()=>received++); assert.doesNotThrow(()=>bus.emit({type:'test'})); assert.equal(received,1);",
    hidden: "let warnings=0; const bus=new m.EventBus({warn(){warnings++;throw Error('logger')}}); const seen=[]; let unsubscribe; bus.on(()=>{seen.push('first'); unsubscribe();bus.on(()=>seen.push('new'));throw 'failure'}); unsubscribe=bus.on(()=>seen.push('second')); bus.on(()=>seen.push('third')); assert.doesNotThrow(()=>bus.emit({type:'test'})); assert.deepEqual(seen,['first','second','third']); assert.equal(warnings,1); bus.emit({type:'test'}); assert.deepEqual(seen,['first','second','third','first','third','new']); bus.clear(); bus.emit({type:'test'}); assert.equal(seen.length,6);"
  },
  {
    id: 'FX04', name: 'Windows Node.js stack frame parsing', difficulty: 'medium',
    target: 'packages/devops/src/correlation/stack-parser.ts',
    extra: ['packages/devops/src/correlation/types.ts'],
    prompt: 'Improve Node.js stack parsing for Windows drive-letter paths, paths containing spaces, and async named frames. Preserve correct file path, line and optional column for bare and parenthesized frames; recognize Windows node_modules paths as framework frames. Preserve existing POSIX and native node: behavior. Change only stack-parser.ts.',
    public: "const f=m.parseStack('    at async load (C:\\\\work dir\\\\app.js:12:7)','nodejs')[0]; assert.equal(f?.filePath,'C:\\\\work dir\\\\app.js'); assert.equal(f?.line,12); assert.equal(f?.column,7);",
    hidden: "const examples=[['    at async load (C:\\\\work dir\\\\app.js:12:7)','C:\\\\work dir\\\\app.js',12,7,false],['    at C:\\\\work dir\\\\index.js:4:9','C:\\\\work dir\\\\index.js',4,9,false],['    at run (D:\\\\repo\\\\node_modules\\\\dep\\\\index.js:8:2)','D:\\\\repo\\\\node_modules\\\\dep\\\\index.js',8,2,true],['    at /app/index.js:5:3','/app/index.js',5,3,false],['    at run (/app/other.js:21)','/app/other.js',21,undefined,false]]; for(const [line,path,ln,col,fw] of examples){const f=m.parseStack(line,'nodejs')[0];assert.equal(f?.filePath,path);assert.equal(f?.line,ln);assert.equal(f?.column,col);assert.equal(f?.isFramework,fw);} assert.equal(m.parseStack('    at run (node:internal/modules/cjs/loader:5:2)','nodejs')[0]?.isFramework,true);"
  },
  {
    id: 'FX05', name: 'Supplementary-plane CJK token estimation', difficulty: 'easy',
    target: 'packages/shared/src/utils/tokens.ts',
    prompt: 'Extend estimateTokens to count supplementary-plane CJK unified ideographs (U+20000–U+2A6DF, U+2A700–U+2EBEF, U+30000–U+323AF) as one token per Unicode code point. Preserve existing BMP CJK and non-CJK UTF-16 length/4 rounding behavior, and message overhead. Change only the target source file.',
    public: "assert.equal(m.estimateTokens(String.fromCodePoint(0x20000,0x20001,0x20002)),3);",
    hidden: "for(const cp of [0x20000,0x2A6DF,0x2A700,0x2EBEF,0x30000,0x323AF]){assert.equal(m.estimateTokens(String.fromCodePoint(cp).repeat(7)),7);} assert.equal(m.estimateTokens('中文abcd'),3); assert.equal(m.estimateTokens('😀😀'),1); assert.equal(m.estimateTokens(''),0); assert.equal(m.estimateMessagesTokens([{role:'user',content:String.fromCodePoint(0x20000).repeat(3)}]),8);"
  },
  {
    id: 'FX06', name: 'Unicode-safe single-line ellipsis', difficulty: 'easy',
    target: 'packages/shared/src/utils/text.ts',
    prompt: 'Fix ellipsis so maxChars is a maximum number of Unicode code points, not UTF-16 code units. For a non-positive budget return an empty string, for a positive truncated budget include the ellipsis within the limit, and do not split surrogate pairs. Leave the other utilities unchanged. Change only the target source file.',
    public: "assert.equal(m.ellipsis('😀abc',2),'😀…');",
    hidden: "assert.equal(m.ellipsis('abc',0),''); assert.equal(m.ellipsis('abc',-1),''); assert.equal(m.ellipsis('😀😀',2),'😀😀'); assert.equal(m.ellipsis('😀😀😀',2),'😀…'); assert.equal(m.ellipsis('abc',1),'…'); assert.equal(m.ellipsis('abcd',3),'ab…'); assert.equal(m.ellipsis('中文',8),'中文');"
  }
];

// Separate suite: original six-case dataset and scores remain unchanged.
export const extendedCases = [
  {
    "id": "FX07",
    "name": "Unicode text and token budget integration",
    "difficulty": "medium",
    "target": "packages/shared/src/utils/text.ts",
    "targets": [
      "packages/shared/src/utils/text.ts",
      "packages/shared/src/utils/tokens.ts"
    ],
    "imports": {
      "tokens": "packages/shared/src/utils/tokens.ts"
    },
    "strictTree": true,
    "prompt": "Fix the Unicode text and token budget utilities together. ellipsis must limit Unicode code points (include ellipsis inside the limit, empty for nonpositive limits), preserve valid surrogate pairs and leave other text functions unchanged. estimateTokens must count supplementary-plane CJK unified ideographs (U+20000–U+2A6DF, U+2A700–U+2EBEF, U+30000–U+323AF) as one token per code point while preserving existing BMP CJK, UTF-16 length/4 rounding for other text, and message overhead. Change only text.ts and tokens.ts.",
    "public": "assert.equal(m.ellipsis('😀abc',2),'😀…'); assert.equal(tokens.estimateTokens(String.fromCodePoint(0x20000).repeat(3)),3);",
    "hidden": "const c=String.fromCodePoint(0x2A6DF); assert.equal(m.ellipsis(c.repeat(4),3),c+c+'…'); assert.equal(tokens.estimateTokens(m.ellipsis(c.repeat(4),3)),3); assert.equal(m.ellipsis('😀😀',2),'😀😀'); assert.equal(m.ellipsis('abc',0),''); assert.equal(m.ellipsis('abc',1),'…'); for(const cp of [0x20000,0x2A700,0x2EBEF,0x30000,0x323AF]) assert.equal(tokens.estimateTokens(String.fromCodePoint(cp).repeat(5)),5); assert.equal(tokens.estimateTokens('中文abcd'),3); assert.equal(tokens.estimateTokens('😀😀'),1); assert.equal(tokens.estimateMessagesTokens([{role:'user',content:c.repeat(3)}]),8); assert.deepEqual(m.truncateUtf8('abc',3),{text:'abc',truncated:false});"
  },
  {
    "id": "FX08",
    "name": "Cross-file Windows log aggregation and stack detection",
    "difficulty": "hard",
    "target": "packages/devops/src/correlation/log-aggregator.ts",
    "targets": [
      "packages/devops/src/correlation/log-aggregator.ts",
      "packages/devops/src/correlation/stack-parser.ts"
    ],
    "extra": [
      "packages/devops/src/correlation/types.ts"
    ],
    "imports": {
      "stack": "packages/devops/src/correlation/stack-parser.ts"
    },
    "support": {
      "packages/devops/src/correlation/stack-parser.js": "// Read-only fixture adapter for Node TypeScript stripping. Preserve original TS imports.\nexport * from './stack-parser.ts';\n"
    },
    "strictTree": true,
    "prompt": "Fix the existing log aggregation and stack parsing integration. Recognize explicitly named Node.js errors (e.g. TypeError/ReferenceError) with Windows drive-letter paths including spaces, async named and bare frames, and detect Node.js without a hint; preserve line/optional column and recognize Windows node_modules as framework. In aggregateLogEvents, recognize subsequent indented error headers as separate events while keeping actual stack frames (including paths containing Error) attached to their own event. Preserve existing request context, POSIX Node.js, Python and Java frame behavior. Change only log-aggregator.ts and stack-parser.ts; the .js adapter is a read-only fixture for Node.",
    "public": "const text='TypeError: first\\n    at async load (C:\\\\work dir\\\\app.js:12:7)\\n  TypeError: second\\n    at /app/index.js:5:3'; const e=m.aggregateLogEvents({text}); assert.equal(e.length,2); assert.equal(e[0].language,'nodejs'); assert.equal(e[0].stack[0]?.filePath,'C:\\\\work dir\\\\app.js'); assert.equal(e[0].stack[0]?.line,12); assert.equal(e[0].stack[0]?.column,7); assert.equal(e[1].stack[0]?.filePath,'/app/index.js');",
    "hidden": "const text='ReferenceError: first request_id=r-1\\n    at run (D:\\\\repo\\\\node_modules\\\\dep\\\\index.js:8:2)\\n    at C:\\\\work Error dir\\\\index.js:4:9\\n  TypeError: second request_id=r-2\\n    at async load (/app/other.js:21)'; const e=m.aggregateLogEvents({text}); assert.equal(e.length,2); assert.equal(e[0].lineStart,0); assert.equal(e[0].lineEnd,3); assert.equal(e[1].lineStart,3); assert.equal(e[0].language,'nodejs'); assert.equal(e[0].context.requestId,'r-1'); assert.equal(e[1].context.requestId,'r-2'); assert.equal(e[0].stack.length,2); assert.equal(e[0].stack[0]?.isFramework,true); assert.equal(e[0].stack[1]?.filePath,'C:\\\\work Error dir\\\\index.js'); assert.equal(e[0].stack[1]?.line,4); assert.equal(e[0].stack[1]?.column,9); assert.equal(e[1].stack[0]?.line,21); assert.equal(e[1].stack[0]?.column,undefined); assert.equal(stack.detectLanguage('TypeError: x\\n    at C:\\\\a b\\\\x.js:2:3'),'nodejs'); assert.equal(stack.parseStack('    at run (node:internal/modules/cjs/loader:5:2)','nodejs')[0]?.isFramework,true); assert.equal(stack.detectLanguage('Traceback (most recent call last):\\n  File \"/a.py\", line 2, in f'),'python'); assert.equal(stack.detectLanguage('java.lang.NullPointerException: x\\n    at app.Main.run(Main.java:4)'),'java');"
  }
];
export const EXTENDED_DATASET_VERSION = 'forgex-source-extended-v1';
export const REPOSITORY_DATASET_VERSION = 'forgex-repository-v1';
export const repositoryCases = [
  {
    "id": "RX01",
    "name": "Repository-wide redaction alias and serialization regression",
    "difficulty": "medium",
    "target": "packages/shared/src/utils/redact.ts",
    "fullRepository": true,
    "strictTree": true,
    "prompt": "Investigate a reproducible bug in the pinned ForgeX repository: redactValue treats a shared, non-cyclic object referenced from two sibling fields as circular, losing legitimate audit/log context. It must distinguish actual recursion cycles from repeated aliases; redact both copies while keeping existing secret-key and value redaction, array size/depth limits and true circular markers. Also make safeStringify always return a string for root values for which JSON.stringify returns undefined (use the existing fallback String(value), preserving normal JSON and maxLength behavior). Inspect repository consumers and existing tests to preserve contracts. Change only packages/shared/src/utils/redact.ts. Use the supplied public regression test; do not install dependencies or change package files.",
    "public": "const shared={label:'visible',password:'example-password'}; const v=m.redactValue({first:shared,second:shared}); assert.deepEqual(v.first,{label:'visible',password:'***'}); assert.deepEqual(v.second,v.first); assert.equal(m.safeStringify(undefined),'undefined');",
    "hidden": "const a={label:'visible',apiKey:'example-key'}; const result=m.redactValue({first:a,second:[a,a],third:a}); assert.deepEqual(result.first,{label:'visible',apiKey:'***'}); assert.deepEqual(result.second,[result.first,result.first]); assert.deepEqual(result.third,result.first); const cycle={name:'node'};cycle.next=cycle;assert.equal(m.redactValue(cycle).next,'[circular]');const pair={};const nested={parent:pair};pair.child=nested;assert.equal(m.redactValue(pair).child.parent,'[circular]');assert.equal(m.safeStringify(undefined),'undefined');assert.equal(m.safeStringify(Symbol('value')),'Symbol(value)');assert.equal(m.safeStringify(null),'null');assert.equal(m.safeStringify({password:'example-password'}),'{\"password\":\"***\"}');assert.equal(m.redactValue(Array.from({length:205},(_,i)=>i)).length,200);assert.match(m.safeStringify({label:'x'.repeat(30)},12),/chars\\]$/);assert.equal(m.redactText('Bearer abcdefgh1234'),'Bearer ***');"
  }
];
export function targetFiles(task){return task.targets??[task.target];}

/** Materialize every tracked regular-file blob at the pinned commit without
 * copying the user's working tree, Git history, credentials, or node_modules.
 * No checkout filters, hooks or external commands are run by this reader. */
function repositoryFiles(repo){
  const listing=execFileSync('git',['-C',repo,'ls-tree','-r','-z',BASE_COMMIT],{encoding:'utf8',maxBuffer:4*1024*1024,stdio:['ignore','pipe','pipe']});
  const entries=listing.split('\0').filter(Boolean).map(line=>{
    const tab=line.indexOf('\t');
    const [mode,type,hash]=line.slice(0,tab).split(' ');
    const path=line.slice(tab+1);
    if(tab<0||!['100644','100755'].includes(mode)||type!=='blob'||! /^[0-9a-f]{40}$/.test(hash)||!path||path.includes('\\')||path.split('/').some(x=>!x||x==='.'||x==='..'||x.toLowerCase()==='.git')||path.includes(':'))throw Error('Unsupported pinned repository tree entry');
    return {path,hash};
  });
  if(entries.length>10000)throw Error('Pinned repository fixture exceeds entry limit');
  const seen=new Set();
  for(const {path} of entries){const key=path.toLowerCase();if(seen.has(key))throw Error('Case-colliding repository paths');seen.add(key);}
  const data=execFileSync('git',['-C',repo,'cat-file','--batch'],{input:entries.map(e=>e.hash).join('\n')+'\n',maxBuffer:32*1024*1024,stdio:['pipe','pipe','pipe']});
  let cursor=0;
  const out=Object.create(null);
  for(const {path,hash} of entries){
    const end=data.indexOf(10,cursor);
    if(end<0)throw Error('Incomplete Git blob header');
    const [got,type,sizeText]=data.subarray(cursor,end).toString('ascii').split(' ');
    const size=Number(sizeText);cursor=end+1;
    if(got!==hash||type!=='blob'||!Number.isSafeInteger(size)||size<0||size>1024*1024||cursor+size>=data.length||data[cursor+size]!==10)throw Error('Invalid Git blob payload');
    out[path]=Buffer.from(data.subarray(cursor,cursor+size));cursor+=size+1;
  }
  if(cursor!==data.length)throw Error('Unexpected Git blob stream suffix');
  return out;
}

export function sourceFiles(repo, task) {
  const commit = execFileSync('git', ['-C', repo, 'rev-parse', '--verify', BASE_COMMIT + '^{commit}'], { encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
  if (commit !== BASE_COMMIT) throw Error('Pinned benchmark commit unavailable; use a full clone or git fetch --unshallow.');
  if(task.fullRepository)return repositoryFiles(repo);
  return Object.fromEntries([...new Set([...targetFiles(task), ...(task.extra ?? [])])].map(file => [
    file, execFileSync('git', ['-C', repo, 'show', BASE_COMMIT + ':' + file], { encoding: 'utf8', maxBuffer: 1024*1024, stdio: ['ignore','pipe','pipe'] })
  ]));
}

// The hidden program is created outside the agent workspace after the agent exits.
export function testProgram(task, kind) {
  return [
    "import assert from 'node:assert/strict';",
    "import { resolve } from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    "const m=await import(pathToFileURL(resolve(process.cwd()," + JSON.stringify(task.target) + ")).href);",
    ...Object.entries(task.imports??{}).map(([name,file])=>'const '+name+'=await import(pathToFileURL(resolve(process.cwd(),'+JSON.stringify(file)+')).href);'),
    "try {", task[kind],
    "console.log('BENCH_PASS');",
    kind === 'hidden' ? "} catch (e) { if(e?.code==='ERR_ASSERTION'){console.error('BENCH_ASSERTION');process.exitCode=1;}else{const name=['SyntaxError','ReferenceError','TypeError','RangeError','URIError','EvalError'].includes(e?.name)?e.name:'ERROR';console.error('BENCH_RUNTIME_'+name);process.exitCode=2;} }" : "} catch (e) { if(e?.code==='ERR_ASSERTION'){console.error('BENCH_ASSERTION');process.exitCode=1;}else{console.error('BENCH_RUNTIME_ERROR');process.exitCode=2;} }"
  ].join('\n') + '\n';
}
