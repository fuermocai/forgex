import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger, type RemoteHostConfig } from '@forgex/shared';
import { loadConfig } from '../src/config/load-config.js';
import { createRuntime } from '../src/runtime/create-runtime.js';

const silent = createLogger({ level: 'silent' });
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function host(name: string, overrides: Partial<RemoteHostConfig> = {}): RemoteHostConfig {
  return {
    host: name,
    username: 'root',
    privateKeyPath: '/keys/id_ed25519',
    hostKeyFingerprint: 'SHA256:0123456789abcdef',
    ...overrides,
  };
}

describe('runtime ssh hosts', () => {
  it('配置文件没有 remoteHosts 时，宿主注入的主机会注册 ssh_inspect', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'forgex-ssh-injected-'));
    directories.push(dir);
    const loaded = loadConfig({ cwd: dir, env: {}, skipGlobal: true, skipCredentials: true, logger: silent });

    const runtime = createRuntime({ cwd: dir, loaded, logger: silent, remoteHosts: [host('10.0.0.5')] });
    try {
      expect(runtime.settings.remoteHosts?.map((item) => item.host)).toEqual(['10.0.0.5']);
      expect(runtime.agent.dispatcher.registeredToolNames()).toContain('ssh_inspect');
    } finally {
      await runtime.close();
    }
  });

  it('配置了 remoteRoot 的注入主机会注册远端执行与文件工具', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'forgex-ssh-remote-root-'));
    directories.push(dir);
    const loaded = loadConfig({ cwd: dir, env: {}, skipGlobal: true, skipCredentials: true, logger: silent });

    const runtime = createRuntime({
      cwd: dir,
      loaded,
      logger: silent,
      remoteHosts: [host('10.0.0.5', { remoteRoot: '/srv/app' })],
    });
    try {
      expect(runtime.agent.dispatcher.registeredToolNames()).toEqual(expect.arrayContaining([
        'ssh_exec', 'ssh_read_file', 'ssh_list_dir', 'ssh_write_file', 'ssh_edit_file',
      ]));
    } finally {
      await runtime.close();
    }
  });

  it('远端项目模式只注册 ssh_* 与通用工具，不注册本地文件与命令工具', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'forgex-remote-workspace-'));
    directories.push(dir);
    const loaded = loadConfig({ cwd: dir, env: {}, skipGlobal: true, skipCredentials: true, logger: silent });

    const runtime = createRuntime({
      cwd: dir,
      loaded,
      logger: silent,
      remoteHosts: [host('10.0.0.5', { remoteRoot: '/srv/app' })],
      workspaceMode: 'remote',
    });
    try {
      const names = runtime.agent.dispatcher.registeredToolNames();
      expect(names).toEqual(expect.arrayContaining(['ssh_inspect', 'ssh_exec', 'ssh_read_file', 'web_search']));
      for (const local of ['read_file', 'list_directory', 'grep_search', 'edit_file', 'write_file', 'run_command', 'git_status', 'git_diff']) {
        expect(names).not.toContain(local);
      }
    } finally {
      await runtime.close();
    }
  });

  it('远端项目模式下，注入的项目绑定 remoteRoot 覆盖配置里的同名主机', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'forgex-ssh-remote-override-'));
    directories.push(dir);
    await writeFile(join(dir, 'forgex.config.json'), JSON.stringify({
      security: {
        remoteHosts: [{ ...host('10.0.0.5'), remoteRoot: '/home/pms' }],
      },
    }), 'utf8');
    const loaded = loadConfig({ cwd: dir, env: {}, skipGlobal: true, skipCredentials: true, logger: silent });

    const runtime = createRuntime({
      cwd: dir,
      loaded,
      logger: silent,
      remoteHosts: [host('10.0.0.5', { remoteRoot: '/mnt/hdd/agent_task' })],
      workspaceMode: 'remote',
    });
    try {
      const hosts = runtime.settings.remoteHosts ?? [];
      expect(hosts).toHaveLength(1);
      // 项目绑定的目录必须胜出，否则远端工具会用配置里的 /home/pms 当授权根
      expect(hosts[0]?.remoteRoot).toBe('/mnt/hdd/agent_task');
    } finally {
      await runtime.close();
    }
  });

  it('注入主机与配置按 host+端口+用户名去重，配置文件里的条目优先', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'forgex-ssh-merged-'));
    directories.push(dir);
    const configuredKey = join(dir, 'id_ed25519');
    await writeFile(join(dir, 'forgex.config.json'), JSON.stringify({
      security: {
        remoteHosts: [{ ...host('10.0.0.5'), privateKeyPath: configuredKey }],
      },
    }), 'utf8');
    const loaded = loadConfig({ cwd: dir, env: {}, skipGlobal: true, skipCredentials: true, logger: silent });

    const runtime = createRuntime({
      cwd: dir,
      loaded,
      logger: silent,
      remoteHosts: [host('10.0.0.5'), host('10.0.0.6')],
    });
    try {
      const hosts = runtime.settings.remoteHosts ?? [];
      expect(hosts.map((item) => item.host)).toEqual(['10.0.0.5', '10.0.0.6']);
      expect(hosts[0]?.privateKeyPath).toBe(configuredKey);
    } finally {
      await runtime.close();
    }
  });
});
