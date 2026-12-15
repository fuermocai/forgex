import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const CAP = 16 * 1024 * 1024;
const keepEnv = /^(PATH|PATHEXT|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|LANG|LC_.*|TERM|APPDATA|LOCALAPPDATA|XDG_.*|CODEX_HOME|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS)$/i;

export function localEnv(source = process.env) {
  return Object.fromEntries(Object.entries(source).filter(([key,value]) => value !== undefined && keepEnv.test(key)));
}

export function codexCommand() {
  if (process.platform !== 'win32') return 'codex';
  // Prefer a native executable. No shell command interpolation.
  try {
    const candidates=execFileSync('where.exe',['codex.exe'],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim().split(/\r?\n/);
    const binary=candidates.find(p=>p.toLowerCase().endsWith('.exe')&&existsSync(p));
    if(binary)return binary;
  } catch {}
  throw Error('Windows requires codex.exe on PATH for this runner (npm .cmd shims are not supported). Use Linux/WSL or add the native Codex executable to PATH.');
}

export function runProcess(command, args, { cwd, env=localEnv(), timeoutMs=300000, input, signal }={}) {
  return new Promise(resolveResult=>{
    const started=Date.now();
    let stdout='', stderr='', timedOut=false, aborted=false, overflow=false, bytes=0, spawnFailed=false, killing=false, finished=false;
    const child=spawn(command,args,{cwd,env,shell:false,windowsHide:true,detached:process.platform!=='win32',stdio:['pipe','pipe','pipe']});
    function kill(){
      if(killing||finished)return; killing=true;
      if(!child.pid)return;
      if(process.platform==='win32'){
        const killer=spawn('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore',windowsHide:true});
        killer.on('error',()=>{try{child.kill('SIGKILL')}catch{}});
      }else{try{process.kill(-child.pid,'SIGKILL')}catch{try{child.kill('SIGKILL')}catch{}}}
    }
    const onAbort=()=>{aborted=true;kill();};
    const timer=setTimeout(()=>{timedOut=true;kill();},timeoutMs);
    const finish=(code,exitSignal)=>{
      if(finished)return; finished=true; clearTimeout(timer); signal?.removeEventListener('abort',onAbort);
      resolveResult({code,signal:exitSignal,stdout,stderr,timedOut,aborted,overflow,spawnFailed,durationMs:Date.now()-started});
    };
    const collect=(which,chunk)=>{
      bytes+=Buffer.byteLength(chunk);
      if(bytes>CAP){overflow=true;kill();return;}
      if(which==='stdout')stdout+=chunk;else stderr+=chunk;
    };
    child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
    child.stdout.on('data',chunk=>collect('stdout',chunk));
    child.stderr.on('data',chunk=>collect('stderr',chunk));
    child.stdin.on('error',()=>{});
    child.on('error',()=>{spawnFailed=true;});
    child.on('close',finish);
    signal?.addEventListener('abort',onAbort,{once:true});
    if(signal?.aborted)onAbort();
    child.stdin.end(input??'');
  });
}

export function processFailure(result) {
  if(result.aborted)return 'aborted';
  if(result.timedOut)return 'timeout';
  if(result.overflow)return 'output_limit';
  if(result.spawnFailed)return 'spawn_failed';
  const output=result.stderr+'\n'+result.stdout;
  if(result.code!==0 && /rate.limit|usage limit|quota exceeded|insufficient.quota|billing.hard.limit|insufficient.balance|too many requests|status(?: code)?[: ]+429|额度不足|用量上限/i.test(output))return 'usage_limit';
  if(result.code!==0 && /unauthorized|invalid.api.key|incorrect.api.key|authentication_error|not logged in|authentication failed|login required|status(?: code)?[: ]+401|未授权|未连接/i.test(output))return 'auth_failed';
  return result.code===0?null:'agent_exit_nonzero';
}
