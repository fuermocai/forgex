import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stdout } from 'node:process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createLogger } from '@forgex/shared';
import { configCommand } from '../src/commands/config.js';
import { loadConfig } from '../src/config/load-config.js';

const silent = createLogger({ level: 'silent' });
let dir: string;
let output: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgex-mcp-config-'));
  output = '';
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('MCP config', () => {
  it('applies defaults and resolves a relative server cwd against the launch cwd', async () => {
    await writeFile(join(dir, 'forgex.config.json'), JSON.stringify({
      mcp: { servers: [{ id: 'filesystem', command: 'node', cwd: './mcp-server' }] },
    }), 'utf8');

    const loaded = loadConfig({ cwd: dir, env: {}, skipGlobal: true, skipCredentials: true, logger: silent });
    expect(loaded.config.mcp.servers).toEqual([{
      id: 'filesystem',
      enabled: true,
      command: 'node',
      args: [],
      cwd: resolve(dir, 'mcp-server'),
      inheritEnv: [],
      allowSensitiveEnv: false,
      timeoutMs: 30_000,
      startupTimeoutMs: 15_000,
      maxOutputBytes: 32_768,
    }]);
  });

  it('rejects server IDs that collide after the adapter normalization', async () => {
    await writeFile(join(dir, 'forgex.config.json'), JSON.stringify({
      mcp: { servers: [
        { id: 'local-tools', command: 'node' },
        { id: 'local_tools', command: 'node' },
      ] },
    }), 'utf8');

    expect(() => loadConfig({ cwd: dir, env: {}, skipGlobal: true, skipCredentials: true, logger: silent }))
      .toThrowError(/MCP server IDs must be unique after normalization/);
  });

  it('redacts MCP env values in `forgex config` output', async () => {
    const secret = 'mcp-test-secret-value';
    await writeFile(join(dir, 'forgex.config.json'), JSON.stringify({
      mcp: { servers: [{ id: 'local-tools', command: 'node', env: { ACCESS_TOKEN: secret } }] },
    }), 'utf8');

    vi.spyOn(stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      output += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof stdout.write);

    expect(configCommand({ command: 'config', positionals: [], flags: {} }, { cwd: dir })).toBe(0);
    expect(output).toContain('***已配置***');
    expect(output).not.toContain(secret);
  });
});
