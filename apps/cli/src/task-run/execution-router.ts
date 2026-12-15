import { createStep, type TaskStep } from '@forgex/core';
import { ForgeError } from '@forgex/shared';

export type ExecutionPath = 'plan' | 'fast';

export function resolveExecutionPath(value: string | undefined, incompatible: boolean, prompt = ''): ExecutionPath {
  if (value !== undefined && value !== 'plan' && value !== 'fast' && value !== 'auto') {
    throw new ForgeError('CONFIG_INVALID', '--execution must be plan, fast or auto');
  }
  if (value === 'fast' && incompatible) {
    throw new ForgeError('CONFIG_INVALID', '--execution fast cannot be combined with --plan, --resume, --workflow or --requirements');
  }
  if (value === 'auto') {
    if (incompatible) return 'plan';
    // Conservative local heuristic, no additional model request. An explicit
    // narrow source path and local edit intent are necessary, not sufficient.
    const paths = new Set((prompt.match(/[\w./\\-]+\.(?:tsx?|jsx?|py|rs|go|java|cs|vue|css|html|json|toml|ya?ml|md)\b/gi) ?? []).map(p=>p.replace(/\\/g,'/').replace(/^\.\//,'')));
    const complex = /重构|迁移|架构|跨模块|部署|权限|安全|数据库|兼容|所有|多个|保留|边界|解析|refactor|migrat|architect|deploy|security|permission|database|compatib|preserve|edge case|pars(?:e|ing|er)|multiple|across|all files/i.test(prompt);
    const localEdit = /修复|修改|替换|调整|fix|change|replace|update/i.test(prompt);
    return prompt.length<=1000 && paths.size===1 && localEdit && !complex ? 'fast' : 'plan';
  }
  return value ?? 'plan';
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
