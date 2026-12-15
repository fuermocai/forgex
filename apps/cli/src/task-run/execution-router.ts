import { createStep, type TaskStep } from '@forgex/core';
import { ForgeError } from '@forgex/shared';

export type ExecutionPath = 'plan' | 'fast';

export function resolveExecutionPath(value: string | undefined, incompatible: boolean): ExecutionPath {
  if (value !== undefined && value !== 'plan' && value !== 'fast') {
    throw new ForgeError('CONFIG_INVALID', '--execution must be plan or fast');
  }
  if (value === 'fast' && incompatible) {
    throw new ForgeError('CONFIG_INVALID', '--execution fast cannot be combined with --plan, --resume, --workflow or --requirements');
  }
  return value ?? 'plan';
}

/** Coding-only one-step path. The normal policy and dispatcher still decide every action. */
export function createFastStep(prompt: string): TaskStep {
  return createStep({
    task_id: 'fast',
    description: prompt + '\n\nComplete the requested local code change in one continuous turn. Read only necessary files; edit the source; run the specified test when available. Correct failed tools only when safe; never claim success without actual tool evidence. Do not change tests to make them pass.',
    required_tools: ['read_file','list_directory','grep_search','edit_file','write_file','git_status','git_diff','run_command'],
    risk_level: 'run',
    max_attempts: 1,
    verification: { type: 'tool_return_ok' },
  });
}
