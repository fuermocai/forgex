import { createStep, type TaskStep } from '@forgex/core';
import { ForgeError } from '@forgex/shared';

export type ExecutionPath = 'plan' | 'fast' | 'repair';
export type RouteReason = 'default_plan' | 'explicit' | 'special_mode' | 'broad_or_ambiguous' | 'local_edit' | 'local_edit_configured_tests';
export interface ExecutionRoute { path: ExecutionPath; reason: RouteReason }
export const REPAIR_TOOLS = ['read_file','list_directory','grep_search','edit_file','edit_file_hashline','git_status','git_diff'] as const;

function targetPaths(prompt: string): Set<string> {
  // Exclude explicitly identified command/reference-only lines, not every
  // sentence mentioning a test. A route is not a security authorization.
  const relevant=prompt.split(/\r?\n/).filter(line=>!/^\s*(?:run (?:the )?(?:existing )?(?:public )?(?:regression )?tests?\b|(?:do not|don't|never) (?:modify|edit|change)\b|(?:不要|禁止|不得)修改|(?:执行|运行)测试)/i.test(line)).join('\n');
  const explicit=[...relevant.matchAll(/^\s*(?:target source file|target file|目标源码文件|目标文件)\s*[:：]\s*([^\r\n]+)$/gim)].map(m=>m[1]!.trim().replace(/^[\x60"']|[\x60"']$/g,''));
  const pathPattern=/[\w./\\-]+\.(?:tsx?|jsx?|mjs|cjs|py|rs|go|java|cs|vue|css|html|json|toml|ya?ml|md)\b/gi;
  const normalize=(p:string)=>p.replace(/\\/g,'/').replace(/^\.\//,'');
  const paths=new Set((relevant.match(pathPattern)??[]).map(normalize));
  // A bare filename referring to the same explicit target is not another file.
  if(explicit.length===1 && /^[\w./\\-]+\.[\w]+$/.test(explicit[0]!)){
    const target=normalize(explicit[0]!);
    const basename=target.split('/').at(-1)!;
    if(target!==basename)paths.delete(basename);
    paths.add(target);
  }
  return paths;
}

export function resolveExecutionRoute(value: string | undefined, incompatible: boolean, prompt = '', configuredTests = false): ExecutionRoute {
  if (value !== undefined && !['plan','fast','repair','auto'].includes(value)) throw new ForgeError('CONFIG_INVALID', '--execution must be plan, fast, repair or auto');
  if ((value === 'fast'||value==='repair') && incompatible) throw new ForgeError('CONFIG_INVALID', '--execution fast/repair cannot be combined with --plan, --resume, --workflow or --requirements');
  if(value==='repair'&&!configuredTests)throw new ForgeError('CONFIG_INVALID','--execution repair requires verification.auto=false and an explicit tests command');
  if(value!=='auto')return {path:(value??'plan') as ExecutionPath,reason:value?'explicit':'default_plan'};
  if(incompatible)return {path:'plan',reason:'special_mode'};
  const broad=/重构|迁移|架构|跨模块|部署|权限|数据库|多文件|全仓库|refactor|migrat|architect|deploy|permission|database|across (?:modules|files)|multiple files|all files|entire repo/i.test(prompt);
  const edit=/修复|修改|替换|调整|fix|change|replace|update|improve|extend|must never/i.test(prompt);
  if(prompt.length>1800||targetPaths(prompt).size!==1||broad||!edit)return {path:'plan',reason:'broad_or_ambiguous'};
  // Explicit tests opt into deterministic test/one-repair closure.
  return configuredTests?{path:'repair',reason:'local_edit_configured_tests'}:{path:'fast',reason:'local_edit'};
}

/** @deprecated Use resolveExecutionRoute to retain the route reason. Kept for compatibility. */
export function resolveExecutionPath(value: string | undefined, incompatible: boolean, prompt = '', configuredTests = false): ExecutionPath {
  return resolveExecutionRoute(value,incompatible,prompt,configuredTests).path;
}

/** Coding-only one-step path. The normal policy and dispatcher still decide every action. */
export function createFastStep(prompt: string): TaskStep {
  return createStep({
    task_id: 'fast',
    description: prompt + '\n\nComplete the requested local code change in one continuous turn. Read only necessary files; edit the source; run the specified test when available. Correct failed tools only when safe; never claim success without actual tool evidence. Do not change tests to make them pass.',
    required_tools: ['read_file','list_directory','grep_search','edit_file','edit_file_hashline','write_file','git_status','git_diff','run_command'],
    risk_level: 'run',
    max_attempts: 1,
    verification: { type: 'tool_return_ok' },
  });
}

/** Runtime runs configured tests after this step, then may feed failure back once. */
export function createRepairStep(prompt: string): TaskStep {
  return createStep({
    task_id:'repair',
    description:prompt+'\n\nMake the minimal source change satisfying all requirements. Read the necessary source, edit it, then finish. Do not run tests yourself: the runtime executes the configured verification commands and may return actual failure evidence once. Do not alter tests or configuration to pass.',
    required_tools:[...REPAIR_TOOLS],
    risk_level:'modify',
    max_attempts:1,
    verification:{type:'tool_return_ok'},
  });
}
