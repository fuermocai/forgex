import { describe, expect, it } from 'vitest';
import { createFastStep, resolveExecutionPath } from '../src/task-run/execution-router.js';

describe('execution router', () => {
  it('defaults to the existing plan path and rejects incompatible fast flags', () => {
    expect(resolveExecutionPath(undefined, false)).toBe('plan');
    expect(resolveExecutionPath('fast', false)).toBe('fast');
    expect(() => resolveExecutionPath('fast', true)).toThrow();
    expect(() => resolveExecutionPath('unknown', false)).toThrow();
    expect(resolveExecutionPath('auto',false,'Fix src/a.ts typo')).toBe('fast');
    expect(resolveExecutionPath('auto',false,'Refactor src/a.ts and src/b.ts')).toBe('plan');
    expect(resolveExecutionPath('auto',false,'Improve parser src/a.ts; preserve compatibility')).toBe('plan');
    expect(resolveExecutionPath('auto',true,'Fix src/a.ts typo')).toBe('plan');
  });
  it('builds one coding step without adding remote, deployment or worker tools', () => {
    const step = createFastStep('Fix src/a.ts and run the test');
    expect(step.description).toContain('Fix src/a.ts');
    expect(step.required_tools).toContain('read_file');
    expect(step.required_tools).toContain('edit_file');
    expect(step.required_tools).toContain('edit_file_hashline');
    expect(step.required_tools).toContain('run_command');
    expect(step.required_tools).not.toContain('ssh_execute');
    expect(step.verification.type).toBe('tool_return_ok');
    expect(step.max_attempts).toBe(1);
  });
});
