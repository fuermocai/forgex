import { afterEach, describe, expect, it } from 'vitest';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '@forgex/shared';
import { loadConfig } from '../../apps/cli/src/config/load-config.js';
import { createRuntime } from '../../apps/cli/src/runtime/create-runtime.js';

const fixture = fileURLToPath(new URL('../../packages/integrations/test/fixtures/mcp-fixture-server.mjs', import.meta.url));
const directories: string[] = [];
const runtimes: Array<Awaited<ReturnType<typeof createRuntime>>> = [];
const silent = createLogger({ level: 'silent' });

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close().catch(() => undefined)));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

interface ServerConfig {
  id: string;
  args?: string[];
  env?: Record<string, string>;
}

async function makeRuntime(options: { mode?: 'standard' | 'trusted' | 'yolo'; servers?: ServerConfig[]; approval?: (request: unknown) => Promise<boolean> } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'forgex-mcp-runtime-'));
  directories.push(cwd);
  const configPath = join(cwd, 'forgex.config.json');
  await writeFile(configPath, JSON.stringify({
    security: { mode: options.mode ?? 'standard', workspaceRoots: [cwd] },
    memory: { enabled: false },
    mcp: {
      servers: (options.servers ?? []).map((server) => ({
        id: server.id,
        command: process.execPath,
        args: [fixture, ...(server.args ?? [])],
        ...(server.env ? { env: server.env } : {}),
      })),
    },
  }), 'utf8');
  const loaded = loadConfig({ cwd, configPath, env: {}, skipGlobal: true, skipCredentials: true, logger: silent });
  const runtime = createRuntime({
    cwd,
    loaded,
    logger: silent,
    ...(options.approval ? { approvalHandler: options.approval } : {}),
  });
  runtimes.push(runtime);
  return { cwd, runtime };
}

function callTool(name: string, args: Record<string, unknown> = { text: 'from ForgeX' }) {
  return {
    id: `call-${name}`,
    type: 'function' as const,
    function: { name, arguments: JSON.stringify(args) },
  };
}

describe('MCP runtime integration', () => {
  it('connects, registers MCP tools, and invokes them through ToolDispatcher after approval', async () => {
    const { runtime } = await makeRuntime({ mode: 'trusted', servers: [{ id: 'fixture' }], approval: async () => true });
    expect(runtime.agent.dispatcher.registeredToolNames()).not.toContain('mcp_fixture_echo');
    await runtime.connectMcp();
    expect(runtime.agent.dispatcher.registeredToolNames()).toContain('mcp_fixture_echo');
    const result = await runtime.agent.dispatcher.execute(callTool('mcp_fixture_echo'), {
      sessionId: runtime.agent.sessionId,
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ ok: true, data: { echoed: 'from ForgeX' } });
    await runtime.connectMcp();
    expect(runtime.agent.dispatcher.registeredToolNames().filter((name) => name === 'mcp_fixture_echo')).toHaveLength(1);
  });

  it('rejects the call when approval is denied', async () => {
    const { runtime } = await makeRuntime({ mode: 'trusted', servers: [{ id: 'fixture' }], approval: async () => false });
    await runtime.connectMcp();
    const result = await runtime.agent.dispatcher.execute(callTool('mcp_fixture_echo'), {
      sessionId: runtime.agent.sessionId,
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'APPROVAL_DENIED' } });
  });

  it('rejects MCP calls in yolo mode even when the approval handler would approve', async () => {
    const { runtime } = await makeRuntime({ mode: 'yolo', servers: [{ id: 'fixture' }], approval: async () => true });
    await runtime.connectMcp();
    const result = await runtime.agent.dispatcher.execute(callTool('mcp_fixture_echo'), {
      sessionId: runtime.agent.sessionId,
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'POLICY_DENIED' } });
  });

  it('marks server-reported tool errors as outcome-unknown', async () => {
    const { runtime } = await makeRuntime({
      mode: 'trusted',
      servers: [{ id: 'fixture', args: ['--is-error'] }],
      approval: async () => true,
    });
    await runtime.connectMcp();
    const result = await runtime.agent.dispatcher.execute(callTool('mcp_fixture_echo'), {
      sessionId: runtime.agent.sessionId,
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'MCP_TOOL_FAILED', outcomeUnknown: true } });
  });

  it('marks transport failure and cancellation as outcome-unknown', async () => {
    const crashed = await makeRuntime({
      mode: 'trusted',
      servers: [{ id: 'fixture', args: ['--exit-on-call'] }],
      approval: async () => true,
    });
    await crashed.runtime.connectMcp();
    const transportResult = await crashed.runtime.agent.dispatcher.execute(callTool('mcp_fixture_echo'), {
      sessionId: crashed.runtime.agent.sessionId,
      signal: new AbortController().signal,
    });
    expect(transportResult).toMatchObject({ ok: false, error: { code: 'MCP_TRANSPORT_FAILED', outcomeUnknown: true } });

    const slow = await makeRuntime({ mode: 'trusted', servers: [{ id: 'fixture' }], approval: async () => true });
    await slow.runtime.connectMcp();
    const controller = new AbortController();
    const pending = slow.runtime.agent.dispatcher.execute(callTool('mcp_fixture_slow', {}), {
      sessionId: slow.runtime.agent.sessionId,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);
    const cancellationResult = await pending;
    expect(cancellationResult).toMatchObject({ ok: false, error: { outcomeUnknown: true } });
  });

  it('does not start a process when no servers are configured', async () => {
    const { runtime } = await makeRuntime();
    await expect(runtime.connectMcp()).resolves.toBeUndefined();
    await expect(runtime.connectMcp()).resolves.toBeUndefined();
    expect(runtime.agent.dispatcher.registeredToolNames().some((name) => name.startsWith('mcp_'))).toBe(false);
  });

  it('closes already-open servers and registers no tools if any server fails startup', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'forgex-mcp-cleanup-'));
    directories.push(cwd);
    const stopFile = join(cwd, 'stopped.txt');
    const { runtime } = await makeRuntime({ servers: [
      { id: 'first', env: { MCP_FIXTURE_STOP_FILE: stopFile } },
      { id: 'broken', args: ['--bad-json'] },
    ] });
    await expect(runtime.connectMcp()).rejects.toMatchObject({ code: 'MCP_PROTOCOL_ERROR' });
    expect(runtime.agent.dispatcher.registeredToolNames().some((name) => name.startsWith('mcp_'))).toBe(false);
    await expect(access(stopFile)).resolves.toBeUndefined();
  });

  it('closes active MCP server processes when the runtime closes', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'forgex-mcp-close-'));
    directories.push(cwd);
    const stopFile = join(cwd, 'stopped.txt');
    const { runtime } = await makeRuntime({ servers: [{ id: 'fixture', env: { MCP_FIXTURE_STOP_FILE: stopFile } }] });
    await runtime.connectMcp();
    await runtime.close();
    await expect(access(stopFile)).resolves.toBeUndefined();
  });
});
