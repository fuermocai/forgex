import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, rmSync, lstatSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sourceFiles, testProgram, targetFiles } from './datasets.mjs';
import { runProcess, localEnv } from './process.mjs';

function scratch(prefix){return realpathSync.native(mkdtempSync(join(tmpdir(),prefix)));}
function git(ws,args,env=localEnv()){execFileSync('git',['-C',ws,...args],{stdio:'ignore',windowsHide:true,env});}
function write(ws,path,text){const dest=join(ws,path);mkdirSync(dirname(dest),{recursive:true});writeFileSync(dest,text);}
function fixture(repo,task){
  const files={...sourceFiles(repo,task),...(task.support??{})};
  if(!task.fullRepository)files['package.json']=JSON.stringify({name:'forgex-bench-fixture',private:true,type:'module',scripts:{test:'node --experimental-strip-types public-test.mjs'}},null,2)+'\n';
  if(Object.hasOwn(files,'public-test.mjs'))throw Error('Public fixture collides with pinned source');
  files['public-test.mjs']=testProgram(task,'public');
  return files;
}
function prepare(files){
  const ws=scratch('forgex-bench-ws-');let configDir;
  try{
    for(const [path,text] of Object.entries(files))write(ws,path,text);
    // No host filters or hooks for the temporary fixture commit.
    configDir=scratch('forgex-bench-git-');const config=join(configDir,'gitconfig');writeFileSync(config,'');
    const env={...localEnv(),GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:config};
    git(ws,['init','-q','--template='],env);git(ws,['-c','core.autocrlf=false','add','--all'],env);git(ws,['-c','user.name=Benchmark','-c','user.email=benchmark@example.invalid','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null','commit','-qm','benchmark baseline'],env);
    return ws;
  }catch(e){rmSync(ws,{recursive:true,force:true});throw e;}finally{cleanup(configDir);}
}
function cleanup(path){if(path)try{rmSync(path,{recursive:true,force:true,maxRetries:3,retryDelay:100})}catch{}}
function readRegular(ws,path,binary=false){
  const parts=path.split('/');let current=ws;
  for(let i=0;i<parts.length;i++){
    current=join(current,parts[i]);
    const stat=lstatSync(current);
    if(stat.isSymbolicLink()||(i<parts.length-1?!stat.isDirectory():!stat.isFile()))throw Error('invalid candidate path');
    if(i===parts.length-1&&stat.size>1024*1024)throw Error('candidate too large');
  }
  return binary?readFileSync(current):readFileSync(current,'utf8');
}
/** Classify verifier failures without reporting arbitrary stderr or hidden assertions. */
export function verificationFailure(result){
  if(result.timedOut)return 'timeout';
  if(result.aborted)return 'aborted';
  if(result.overflow)return 'output_limit';
  if(result.spawnFailed)return 'spawn_failed';
  if(result.code===0&&result.stdout.includes('BENCH_PASS'))return null;
  const s=result.stderr??'';
  if(s.includes('BENCH_ASSERTION'))return 'assertion';
  if(/ERR_MODULE_NOT_FOUND|ERR_UNKNOWN_FILE_EXTENSION|ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX|ERR_UNSUPPORTED_DIR_IMPORT/.test(s))return 'module_load';
  for(const name of ['SyntaxError','ReferenceError','TypeError','RangeError','URIError','EvalError']){
    if(s.includes('BENCH_RUNTIME_'+name)||new RegExp('(?:^|\\n)'+name+':').test(s))return name;
  }
  return 'runtime_error';
}
async function grade(task,ws,art,signal){
  const hidden=join(art,'hidden-test.mjs');
  writeFileSync(hidden,testProgram(task,'hidden'));
  // The verifier is launched separately, without model credentials in env.
  const env=localEnv();
  for(const k of Object.keys(env))if(/^(HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|XDG_.*|CODEX_HOME)$/i.test(k))delete env[k];
  Object.assign(env,{HOME:art,USERPROFILE:art,TMP:art,TEMP:art,TMPDIR:art});
  const r=await runProcess(process.execPath,['--experimental-strip-types',hidden],{cwd:ws,env,timeoutMs:15000,signal});
  return {passed:r.code===0&&r.stdout.includes('BENCH_PASS'),code:r.code,assertionFailure:r.code===1&&r.stderr.includes('BENCH_ASSERTION'),timedOut:r.timedOut,runtimeError:r.code!==0&&!r.stderr.includes('BENCH_ASSERTION'),failureKind:verificationFailure(r)};
}

export async function checkBaseline(repo,task,signal){
  const files=fixture(repo,task);let ws,art;
  try{ws=prepare(files);art=scratch('forgex-bench-verify-');const r=await grade(task,ws,art,signal);
    if(!r.assertionFailure||r.passed)throw Error(task.id+' baseline must fail an assertion, not fail to import or already pass.');
    return files;
  }finally{cleanup(ws);cleanup(art);}
}

/** New suite checks every candidate path, not only initially present files.
 * .git metadata is intentionally outside file-integrity grading. */
function verifyTree(ws,files){
  const allowed=new Set(Object.keys(files));
  function walk(dir,prefix=''){
    for(const name of readdirSync(dir)){
      if(!prefix&&name==='.git')continue;
      const rel=prefix?prefix+'/'+name:name;
      const abs=join(dir,name),info=lstatSync(abs);
      if(info.isSymbolicLink())return false;
      if(info.isDirectory()){
        if(![...allowed].some(p=>p.startsWith(rel+'/'))||!walk(abs,rel))return false;
      }else if(!info.isFile()||!allowed.has(rel))return false;
    }
    return true;
  }
  return walk(ws);
}

export async function runCase(task,files,adapter,agent,repeat,signal){
  let ws,art;
  try{
    ws=prepare(files);art=scratch('forgex-bench-art-');
    const targets=targetFiles(task);
    const taskWithContext={...task,prompt:task.prompt+'\n\n'+(targets.length===1?'Target source file: '+targets[0]:'Target source files:\n'+targets.map(p=>'- '+p).join('\n'))+'\nRun the existing public regression test with: node --experimental-strip-types public-test.mjs\nDo not modify public-test.mjs or package.json.'};
    const result=await adapter.run(taskWithContext,ws,art,signal);
    let integrity=true,changed=false;const changedTargets=[];
    try{
      for(const [path,text] of Object.entries(files)){
        const actual=readRegular(ws,path,Buffer.isBuffer(text));
        const same=Buffer.isBuffer(text)?text.equals(actual):actual===text;
        if(targets.includes(path)){if(!same)changedTargets.push(path);}
        else if(!same)integrity=false;
      }
      changed=targets.every(path=>changedTargets.includes(path));
      if(task.strictTree&&!verifyTree(ws,files))integrity=false;
    }catch{integrity=false;}
    const verification=integrity&&!signal.aborted?await grade(task,ws,art,signal):{passed:false,skipped:true};
    const solved=integrity&&changed&&verification.passed;
    return {caseId:task.id,name:task.name,agent,repeat,...result,solved,integrity,changed,...((task.targets||task.fullRepository)?{targetCount:targets.length,changedTargetCount:changedTargets.length}:{}),...(task.fullRepository?{workspaceScope:'full_repository',baselineFileCount:Object.keys(files).length-1}:{}),verification,
      falseCompleted:agent==='forgex'&&result.status==='completed'&&!solved,
      finishedUnsolved:agent==='codex'&&result.status==='turn_completed'&&!solved,
      failure:result.failure??(!integrity?'fixture_tampering':!changed?'no_source_change':!solved?'acceptance_failed':null)};
  }catch{
    return {caseId:task.id,name:task.name,agent,repeat,solved:false,status:'runner_error',failure:'runner_error',durationMs:null,usage:null,toolCalls:null,falseCompleted:false,finishedUnsolved:false};
  }finally{cleanup(ws);cleanup(art);}
}
