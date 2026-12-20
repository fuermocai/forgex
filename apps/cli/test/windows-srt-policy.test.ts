import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildWindowsSrtConfig,
  buildPowerShellLaunchCommand,
  resolveWindowsSrtWinExe,
} from '../src/runtime/windows-srt-policy.js';
import { isWindowsSrtBackend } from '../src/runtime/sandbox-backend.js';

describe('Windows SRT policy', () => {
  it('selects SRT only for the Windows SRT backend', () => {
    expect(isWindowsSrtBackend('win32', 'srt')).toBe(true);
    expect(isWindowsSrtBackend('win32', 'wsl-bubblewrap')).toBe(false);
    expect(isWindowsSrtBackend('linux', 'srt')).toBe(false);
  });

  it('只为存在的路径生成 deny 规则，避免 SRT 创建占位文件', () => {
    const config = buildWindowsSrtConfig('C:\\work\\repo', ['.env', '.git']);

    expect(config.filesystem.allowWrite).toEqual(['C:\\work\\repo']);
    // C:\work\repo 不存在时不得下发字面路径 deny：SRT 会对不存在的路径创建
    // 0 字节占位文件（曾生成 .env / .env.local / .ssh），导致 vite loadEnv EPERM。
    expect(config.filesystem.denyWrite).toEqual([]);
    expect(config.filesystem.denyRead).toEqual(['C:\\work\\repo\\.env.*']);
    expect(config.network).toMatchObject({
      allowedDomains: [],
      strictAllowlist: true,
      allowLocalBinding: false,
    });
    expect(config.windows?.backend).toBe('srt-win');
  });

  it.skipIf(process.platform !== 'win32')(
    'deny 真实存在的 .git/.env，但放行 node_modules 写入',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'forgex-srt-policy-'));
      try {
        mkdirSync(join(dir, '.git'));
        mkdirSync(join(dir, 'node_modules'));
        writeFileSync(join(dir, '.env'), 'SECRET=1\n');

        const config = buildWindowsSrtConfig(dir, ['.env', '.git', 'node_modules']);

        expect(config.filesystem.denyRead).toContain(join(dir, '.env'));
        // vite/vitest 需要写 node_modules 下的缓存；保护职责交给 PolicyEngine 的文件工具层
        expect(config.filesystem.denyWrite).toEqual([join(dir, '.git'), join(dir, '.env')]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('优先取 helper 同级的 srt-win，并保留显式覆盖与随包回退', () => {
    const helperUrl = pathToFileURL(join(tmpdir(), 'forgex-srt-runtime', 'windows-srt-helper.js')).href;
    const x64Exe = join(tmpdir(), 'forgex-srt-runtime', 'srt-win', 'x64', 'srt-win.exe');
    const arm64Exe = join(tmpdir(), 'forgex-srt-runtime', 'srt-win', 'arm64', 'srt-win.exe');

    expect(resolveWindowsSrtWinExe(helperUrl, {}, 'x64', (candidate) => candidate === x64Exe)).toBe(x64Exe);
    expect(resolveWindowsSrtWinExe(helperUrl, {}, 'arm64', (candidate) => candidate === arm64Exe)).toBe(arm64Exe);
    expect(resolveWindowsSrtWinExe(helperUrl, {}, 'x64', () => false)).toMatch(/srt-win\.exe$/);
    expect(
      resolveWindowsSrtWinExe(helperUrl, { FORGEX_SRT_WIN_EXE: 'C:\\custom\\srt-win.exe' }, 'x64', () => false),
    ).toBe('C:\\custom\\srt-win.exe');
  });

  it('passes a PowerShell encoded command with no raw program or argument text', () => {
    const command = buildPowerShellLaunchCommand({
      command: 'C:\\Program Files\\tool.exe',
      args: ['literal & text', '$(whoami)', '"quoted"'],
      env: { TOKEN: 'secret-value' },
      cwd: 'C:\\work\\repo',
      windowsVerbatimArguments: false,
    });

    expect(command).toMatch(/^powershell\.exe -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/);
    expect(command).not.toContain('literal');
    expect(command).not.toContain('secret-value');
    const encodedScript = command.split(' ').at(-1)!;
    const script = Buffer.from(encodedScript, 'base64').toString('utf16le');
    expect(script).toContain('CopyToAsync');
    expect(script).toContain('$programName -ieq "cmd.exe"');
    expect(script).not.toContain('ReadToEndAsync');
    // fail-closed：启动异常与缺失退出码都不能当成 exit 0
    expect(script).toContain('failed to start command');
    expect(script).toContain('if ($null -eq $exitCode)');
    expect(script).toContain('exit [int]$exitCode');
    expect(script).not.toContain('exit $process.ExitCode');
  });

  it.skipIf(process.platform !== 'win32')('启动失败时启动桥以退出码 1 结束', () => {
    const command = buildPowerShellLaunchCommand({
      command: 'C:\\forgex-missing\\definitely-not-here.exe',
      args: [],
      env: {},
      cwd: process.cwd(),
      windowsVerbatimArguments: false,
    });
    const [program, ...args] = command.split(' ');
    const result = spawnSync(program!, args, { encoding: 'utf8' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('failed to start command');
  });

  it.skipIf(process.platform !== 'win32')('透传子进程真实退出码', () => {
    const command = buildPowerShellLaunchCommand({
      command: process.execPath,
      args: ['-e', 'process.exit(7)'],
      env: {},
      cwd: process.cwd(),
      windowsVerbatimArguments: false,
    });
    const [program, ...args] = command.split(' ');
    const result = spawnSync(program!, args, { encoding: 'utf8' });

    expect(result.status).toBe(7);
  });
});
