/**
 * 远端项目模式下的工具注册：只保留 ssh_* 与通用联网/记忆工具。
 *
 * 远端项目的本地 cwd 只是占位目录，注册本地文件/命令/Git 工具会诱导模型
 * 读错目录并在没有项目内容的地方产生本地副作用，因此必须确实不出现。
 */
import { describe, expect, it } from 'vitest';
import type { RemoteHostConfig } from '@forgex/shared';
import { createBuiltinTools } from '../src/index.js';

const remoteHost: RemoteHostConfig = {
  host: '172.16.1.210',
  port: 22,
  username: 'pms',
  privateKeyPath: 'C:\\Users\\demo\\.ssh\\id_ed25519',
  hostKeyFingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  aliases: ['pms-linux'],
  remoteRoot: '/home/pms',
};

const LOCAL_ONLY_TOOLS = [
  'read_file',
  'list_directory',
  'grep_search',
  'edit_file',
  'edit_file_hashline',
  'write_file',
  'git_status',
  'git_diff',
  'run_command',
  'inspect_process',
  'read_logs',
  'hybrid_search',
];

function names(options: Parameters<typeof createBuiltinTools>[0]): string[] {
  return createBuiltinTools(options).map((tool) => tool.name);
}

describe('createBuiltinTools workspaceMode', () => {
  it('远端项目只注册 ssh_* 与通用工具', () => {
    const registered = names({ remoteHosts: [remoteHost], workspaceMode: 'remote' });
    for (const tool of [
      'ssh_inspect',
      'ssh_exec',
      'ssh_read_file',
      'ssh_list_dir',
      'ssh_write_file',
      'ssh_edit_file',
      'web_search',
      'github_query',
    ]) {
      expect(registered).toContain(tool);
    }
    for (const tool of LOCAL_ONLY_TOOLS) {
      expect(registered).not.toContain(tool);
    }
  });

  it('默认（本地项目）同时注册本地工具与 ssh 工具', () => {
    const registered = names({ remoteHosts: [remoteHost] });
    expect(registered).toContain('read_file');
    expect(registered).toContain('run_command');
    expect(registered).toContain('ssh_exec');
  });

  it('远端模式没有授权主机时不注册任何本地文件或命令工具', () => {
    const registered = names({ workspaceMode: 'remote' });
    expect(registered).not.toContain('ssh_exec');
    expect(registered).not.toContain('ssh_inspect');
    for (const tool of LOCAL_ONLY_TOOLS) {
      expect(registered).not.toContain(tool);
    }
  });
});
