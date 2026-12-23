import { describe, expect, it } from 'vitest';
import { parseArgs } from '../src/args.js';
import { VerificationConfigSchema } from '../src/config/verification.js';
import { prepareRun } from '../src/task-run/run-preflight.js';

const verification = VerificationConfigSchema.parse({});

describe('run preflight', () => {
  it('preserves default planning and selected context profile', async () => {
    const result = await prepareRun(parseArgs(['run', 'Fix src/a.ts', '--context-profile', 'compact']), verification, false);
    expect(result).toMatchObject({ prompt: 'Fix src/a.ts', executionPath: 'plan', contextProfile: 'compact', specialMode: false });
  });

  it('rejects incompatible resume flags before runtime setup', async () => {
    await expect(prepareRun(parseArgs(['run', '--resume', 'run-1', '--worktree']), verification, false)).rejects.toThrow('--resume 不能与');
  });

  it('requires a configured tests command for explicit repair', async () => {
    await expect(prepareRun(parseArgs(['run', 'Fix src/a.ts', '--execution', 'repair']), verification, false)).rejects.toThrow('requires verification.auto=false');
    const configured = VerificationConfigSchema.parse({ auto: false, commands: [{ name: 'tests', program: 'node', args: ['test.js'] }] });
    expect(await prepareRun(parseArgs(['run', 'Fix src/a.ts', '--execution', 'repair']), configured, false)).toMatchObject({ executionPath: 'repair', configuredTests: true });
  });

  it('forces standard context for plan-only execution and denies unsupported profiles', async () => {
    expect(await prepareRun(parseArgs(['run', 'Read src/a.ts', '--plan', '--context-profile', 'compact']), verification, false)).toMatchObject({ planOnly: true, contextProfile: 'standard' });
    await expect(prepareRun(parseArgs(['run', 'Read src/a.ts', '--context-profile', 'invalid']), verification, false)).rejects.toThrow('--context-profile must be standard or compact');
  });
});
