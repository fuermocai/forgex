import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GitStatusResult, ProjectSelection, SshHostProfile } from '../src/shared/desktop-api.js';
import { DesktopRuntime } from '../src/main/desktop-runtime.js';
import type { RecentProjectStore } from '../src/main/recent-project-store.js';
import type { DesktopSshService } from '../src/main/desktop-ssh-service.js';
import type { SshHostStore } from '../src/main/ssh-host-store.js';

describe('DesktopRuntime remote-project read APIs', () => {
  it('returns safe empty local task data and no Git snapshot for a remote project', async () => {
    const remoteProjectsRoot = join(tmpdir(), 'forgex-remote-projects');
    const projectPath = join(remoteProjectsRoot, 'pms-linux-abc123');
    const project: ProjectSelection = {
      path: projectPath,
      name: 'agent_task',
      remote: {
        hostId: 'pms-linux',
        hostName: 'pms-linux',
        remoteRoot: '/mnt/hdd/var/local/ai-bid-engine/agent_task',
      },
    };
    const recentProjects = { list: () => [project] } as unknown as RecentProjectStore;
    const host: SshHostProfile = {
      id: 'pms-linux',
      name: 'pms-linux',
      host: 'example.test',
      port: 22,
      username: 'pms',
      privateKeyPath: 'C:/keys/pms',
      remoteRoot: '/home/pms',
      hostKeyFingerprint: 'SHA256:trusted-fingerprint',
    };
    const sshHosts = { list: () => [host] } as unknown as SshHostStore;
    const remoteStatus: GitStatusResult = {
      root: project.remote.remoteRoot,
      branch: 'main',
      ahead: 0,
      behind: 0,
      entries: [],
    };
    const sshService = {
      gitStatus: async () => remoteStatus,
      gitDiff: async () => 'diff --git a/README.md b/README.md\n',
    } as unknown as DesktopSshService;
    const runtime = new DesktopRuntime(
      () => undefined,
      recentProjects,
      sshHosts,
      sshService,
      remoteProjectsRoot,
      join(remoteProjectsRoot, '..', 'chat-workspace'),
    );
    Object.assign(runtime, { projectPath: resolve(projectPath) });

    expect(runtime.listTasks()).toEqual([]);
    expect(runtime.listWorkflows()).toEqual([]);
    await expect(runtime.getGitStatus()).resolves.toEqual(remoteStatus);
    await expect(runtime.getGitDiff({ path: 'README.md', staged: false }))
      .resolves.toContain('diff --git');
  });
});
