import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SshHostProfile } from '../src/shared/desktop-api.js';
import { DesktopSshService } from '../src/main/desktop-ssh-service.js';
import { DesktopGitService } from '../src/main/desktop-git-service.js';

const profile: SshHostProfile = {
  id: 'host-1',
  name: 'build-host',
  host: 'build.example.test',
  port: 22,
  username: 'forge',
  privateKeyPath: 'C:/keys/build-host',
  remoteRoot: '/srv/project',
  hostKeyFingerprint: 'SHA256:trusted-fingerprint',
};

function serviceFor(outputs: string[]) {
  const calls: Array<{ cwd: string; program: string; args: readonly string[] }> = [];
  const execProgram = vi.fn(async (_host: unknown, spec: { cwd: string; program: string; args: readonly string[] }) => {
    calls.push(spec);
    return {
      exitCode: 0,
      stdout: outputs.shift() ?? '',
      stderr: '',
      truncated: false,
      timedOut: false,
      durationMs: 1,
      action: 'exec:git',
      input: {},
    };
  });
  const service = new DesktopSshService();
  Object.assign(service, { client: { execProgram } });
  return { service, calls, execProgram };
}

describe('DesktopSshService remote Git reads', () => {
  it('parses remote branch and changed-file status', async () => {
    const { service, calls } = serviceFor([
      '## main...origin/main [ahead 1, behind 2]\0 M src/app.ts\0?? new file.txt\0',
    ]);

    const status = await service.gitStatus(profile, '/srv/project', new AbortController().signal);

    expect(status).toEqual({
      root: '/srv/project',
      branch: 'main',
      ahead: 1,
      behind: 2,
      entries: [
        { path: 'src/app.ts', indexStatus: ' ', worktreeStatus: 'M', conflicted: false },
        { path: 'new file.txt', indexStatus: '?', worktreeStatus: '?', conflicted: false },
      ],
    });
    expect(calls[0]).toMatchObject({
      cwd: '/srv/project',
      program: 'git',
      args: expect.arrayContaining(['status', '--porcelain=v1', '-z']),
    });
  });

  it('reads selected tracked-file diffs with literal Git pathspecs', async () => {
    const { service, calls } = serviceFor([
      '## main\0 M src/a file.ts\0',
      'diff --git a/src/a file.ts b/src/a file.ts\n',
    ]);

    const diff = await service.gitDiff(profile, '/srv/project', 'src/a file.ts', false, new AbortController().signal);

    expect(diff).toContain('diff --git');
    expect(calls[1]?.args).toContain('--literal-pathspecs');
    expect(calls[1]?.args.slice(-2)).toEqual(['--', 'src/a file.ts']);
  });

  it('rejects paths that escape the selected remote root before connecting', async () => {
    const { service, execProgram } = serviceFor([]);

    await expect(service.gitDiff(profile, '/srv/project', '../secrets.txt', false, new AbortController().signal))
      .rejects.toThrow('远端 Git 路径包含无效目录段');
    expect(execProgram).not.toHaveBeenCalled();
  });

  it('does not fetch contents of untracked remote files', async () => {
    const { service, calls } = serviceFor(['## main\0?? new.txt\0']);

    await expect(service.gitDiff(profile, '/srv/project', 'new.txt', false, new AbortController().signal))
      .rejects.toThrow('远端未跟踪文件暂不提供内容预览');
    expect(calls).toHaveLength(1);
  });
});

describe('DesktopGitService after sharing the status parser', () => {
  it('still reads a real local repository status and tracked-file diff', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'forgex-desktop-git-')));
    const git = (args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    try {
      git(['init', '--quiet', '-b', 'main']);
      git(['config', 'user.name', 'ForgeX Test']);
      git(['config', 'user.email', 'forgex-test@example.invalid']);
      await writeFile(join(root, 'tracked.ts'), 'export const value = 1;\n', 'utf8');
      git(['add', 'tracked.ts']);
      git(['commit', '--quiet', '-m', 'initial']);
      await writeFile(join(root, 'tracked.ts'), 'export const value = 2;\n', 'utf8');

      const service = new DesktopGitService();
      const status = await service.status(root);
      const diff = await service.diff(root, 'tracked.ts', false);

      expect(status.branch).toBe('main');
      expect(status.entries).toContainEqual({
        path: 'tracked.ts', indexStatus: ' ', worktreeStatus: 'M', conflicted: false,
      });
      expect(diff).toContain('-export const value = 1;');
      expect(diff).toContain('+export const value = 2;');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
