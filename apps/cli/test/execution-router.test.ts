import { describe, expect, it } from 'vitest';
import { createFastStep, createRepairStep, resolveExecutionRoute, resolveExecutionPath } from '../src/task-run/execution-router.js';

describe('execution router', () => {
  it('defaults to the existing plan path and rejects incompatible fast flags', () => {
    expect(resolveExecutionPath(undefined, false)).toBe('plan');
    expect(resolveExecutionPath('fast', false)).toBe('fast');
    expect(() => resolveExecutionPath('fast', true)).toThrow();
    expect(() => resolveExecutionPath('unknown', false)).toThrow();
    expect(resolveExecutionPath('auto',false,'Fix src/a.ts typo')).toBe('fast');
    expect(resolveExecutionPath('auto',false,'Refactor src/a.ts and src/b.ts')).toBe('plan');
    expect(resolveExecutionPath('auto',false,'Improve parser src/a.ts; preserve compatibility')).toBe('fast');
    expect(resolveExecutionPath('auto',true,'Fix src/a.ts typo')).toBe('plan');
  });
  it('excludes explicit reference-only test lines and supports deterministic repair',()=>{
    const prompt='Fix the parser. Preserve compatibility.\nTarget source file: src/a.ts\nRun the existing public regression test with: node public-test.mjs\nDo not modify public-test.mjs or package.json.';
    expect(resolveExecutionRoute('auto',false,prompt,true)).toEqual({path:'repair',reason:'local_edit_configured_tests'});
    expect(resolveExecutionPath('auto',false,prompt)).toBe('fast');
    expect(resolveExecutionPath('auto',false,'Fix src/a.ts and src/b.ts',true)).toBe('plan');
    expect(()=>resolveExecutionPath('repair',false,prompt)).toThrow();
    const step=createRepairStep(prompt);
    expect(step.required_tools).toContain('edit_file_hashline');
    expect(step.required_tools).not.toContain('run_command');
    expect(step.required_tools).not.toContain('write_file');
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
