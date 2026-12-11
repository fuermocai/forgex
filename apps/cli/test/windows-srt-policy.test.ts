import { describe, expect, it } from 'vitest';
import {
  buildWindowsSrtConfig,
  buildPowerShellLaunchCommand,
} from '../src/runtime/windows-srt-policy.js';
import { isWindowsSrtBackend } from '../src/runtime/sandbox-backend.js';

describe('Windows SRT policy', () => {
  it('selects SRT only for the Windows SRT backend', () => {
    expect(isWindowsSrtBackend('win32', 'srt')).toBe(true);
    expect(isWindowsSrtBackend('win32', 'wsl-bubblewrap')).toBe(false);
    expect(isWindowsSrtBackend('linux', 'srt')).toBe(false);
  });

  it('limits writes to the workspace and denies protected paths and network by default', () => {
    const config = buildWindowsSrtConfig('C:\\work\\repo', ['.env', '.git']);

    expect(config.filesystem.allowWrite).toEqual(['C:\\work\\repo']);
    expect(config.filesystem.denyWrite).toEqual([
      'C:\\work\\repo\\.git',
      'C:\\work\\repo\\.env',
    ]);
    expect(config.filesystem.denyRead).toContain('C:\\work\\repo\\.env');
    expect(config.filesystem.denyRead).not.toContain('C:\\work\\repo\\node_modules');
    expect(config.network).toMatchObject({
      allowedDomains: [],
      strictAllowlist: true,
      allowLocalBinding: false,
    });
    expect(config.windows?.backend).toBe('srt-win');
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
  });
});
