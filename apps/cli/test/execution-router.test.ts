import { describe, expect, it } from 'vitest';
import { createFastStep, resolveExecutionPath } from '../src/task-run/execution-router.js';

describe('execution router', () => {
  it('defaults to the existing plan path and rejects incompatible fast flags', () => {
    expect(resolveExecutionPath(undefined, false)).toBe('plan');
    expect(resolveExecutionPath('fast', false)).toBe('fast');
    expect(() => resolveExecutionPath('fast', true)).toThrow();
    expect(() => resolveExecutionPath('unknown', false)).toThrow();
  });
  it('builds one coding step without adding remote, deployment or worker tools', () => {
    const step = createFastStep('Fix src/a.ts and run the test');
    expect(step.description).toContain('Fix src/a.ts');
    expect(step.required_tools).toContain('read_file');
    expect(step.required_tools).toContain('edit_file');
    expect(step.required_tools).toContain('run_command');
    expect(step.required_tools).not.toContain('ssh_execute');
    expect(step.verification.type).toBe('tool_return_ok');
    expect(step.max_attempts).toBe(1);
  });
});
