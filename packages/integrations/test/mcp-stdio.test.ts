import { afterEach, describe, expect, it } from 'vitest';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectMcpStdioServer, type McpStdioClient } from '../src/mcp/mcp-stdio-client.js';

const fixture = fileURLToPath(new URL('./fixtures/mcp-fixture-server.mjs', import.meta.url));
const clients: McpStdioClient[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function connect(options: {
  args?: string[];
  env?: Record<string, string>;
  inheritEnv?: string[];
  allowSensitiveEnv?: boolean;
  timeoutMs?: number;
  startupTimeoutMs?: number;
} = {}): Promise<McpStdioClient> {
  const client = await connectMcpStdioServer({
    serverId: 'fixture',
    command: process.execPath,
    args: [fixture, ...(options.args ?? [])],
    ...(options.env ? { env: options.env } : {}),
    ...(options.inheritEnv ? { inheritEnv: options.inheritEnv } : {}),
    ...(options.allowSensitiveEnv ? { allowSensitiveEnv: true } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.startupTimeoutMs !== undefined ? { startupTimeoutMs: options.startupTimeoutMs } : {}),
  });
  clients.push(client);
  return client;
}

describe('MCP stdio client', () => {
  it('initializes, discovers paginated tools, and passes call arguments and results through', async () => {
    const client = await connect();
    expect(client.tools.map((tool) => tool.name)).toEqual(['echo', 'slow']);
    const result = await client.callTool({ name: 'echo', arguments: { text: 'hello' } }, { signal: new AbortController().signal });
    expect(result).toEqual({
      structuredContent: { echoed: 'hello', callCount: 1 },
      content: [{ type: 'text', text: 'hello' }],
    });
  });

  it('preserves isError from tools/call and rejects undiscovered tool names', async () => {
    const client = await connect({ args: ['--is-error'] });
    const result = await client.callTool({ name: 'echo', arguments: { text: 'partial' } }, { signal: new AbortController().signal });
    expect(result.isError).toBe(true);
    await expect(client.callTool({ name: 'unknown', arguments: {} }, { signal: new AbortController().signal }))
      .rejects.toMatchObject({ code: 'MCP_PROTOCOL_ERROR' });
  });

  it('does not inherit arbitrary parent secrets unless explicitly allowlisted', async () => {
    const variableName = 'FORGEX_MCP_TEST_SECRET';
    const previousValue = process.env[variableName];
    process.env[variableName] = 'parent-secret-value';
    try {
      const defaultClient = await connect({
        args: ['--probe-env'],
        env: { MCP_FIXTURE_PROBE_ENV: variableName },
      });
      const defaultResult = await defaultClient.callTool(
        { name: 'echo', arguments: { text: 'default' } },
        { signal: new AbortController().signal },
      );
      expect(defaultResult.structuredContent).toMatchObject({ probedEnvValue: null });

      const blockedClient = await connect({
        args: ['--probe-env'],
        env: { MCP_FIXTURE_PROBE_ENV: variableName },
        inheritEnv: [variableName],
      });
      const blockedResult = await blockedClient.callTool(
        { name: 'echo', arguments: { text: 'blocked' } },
        { signal: new AbortController().signal },
      );
      // 名字看起来像凭据 → 默认拒绝继承，并报告被拒的变量名（09·P4）
      expect(blockedResult.structuredContent).toMatchObject({ probedEnvValue: null });
      expect(blockedClient.blockedEnvNames).toContain(variableName);

      const allowedClient = await connect({
        args: ['--probe-env'],
        env: { MCP_FIXTURE_PROBE_ENV: variableName },
        inheritEnv: [variableName],
        allowSensitiveEnv: true,
      });
      const allowedResult = await allowedClient.callTool(
        { name: 'echo', arguments: { text: 'allowlisted' } },
        { signal: new AbortController().signal },
      );
      expect(allowedResult.structuredContent).toMatchObject({ probedEnvValue: 'parent-secret-value' });
    } finally {
      if (previousValue === undefined) delete process.env[variableName];
      else process.env[variableName] = previousValue;
    }
  });

  it.each([
    ['non-JSON line', ['--bad-json']],
    ['JSON-RPC error response', ['--rpc-error']],
    ['oversized line', ['--oversized-line']],
    ['mismatched response id', ['--mismatch-id']],
    ['repeated cursor', ['--loop-cursor']],
  ])('fails closed on a %s', async (_name, args) => {
    await expect(connect({ args })).rejects.toMatchObject({ code: 'MCP_PROTOCOL_ERROR' });
  });

  it('reports startup timeout as a connection failure', async () => {
    await expect(connect({ args: ['--delay-initialize'], startupTimeoutMs: 80 }))
      .rejects.toMatchObject({ code: 'MCP_CONNECT_FAILED' });
  });

  it('rejects slow requests on timeout or AbortSignal cancellation', async () => {
    const timeoutClient = await connect({ timeoutMs: 50 });
    await expect(timeoutClient.callTool({ name: 'slow', arguments: {} }, { signal: new AbortController().signal }))
      .rejects.toMatchObject({ code: 'MCP_PROTOCOL_ERROR' });

    const abortClient = await connect();
    const controller = new AbortController();
    const request = abortClient.callTool({ name: 'slow', arguments: {} }, { signal: controller.signal });
    controller.abort();
    await expect(request).rejects.toMatchObject({ code: 'MCP_PROTOCOL_ERROR' });
  });

  it('rejects pending calls if the server exits, and closes idempotently', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'forgex-mcp-stdio-'));
    directories.push(directory);
    const stopFile = join(directory, 'stopped.txt');
    const client = await connect({ args: ['--exit-on-call'], env: { MCP_FIXTURE_STOP_FILE: stopFile } });
    await expect(client.callTool({ name: 'echo', arguments: { text: 'exit' } }, { signal: new AbortController().signal }))
      .rejects.toMatchObject({ code: 'MCP_PROTOCOL_ERROR' });
    await client.close();
    await client.close();
    await expect(access(stopFile)).resolves.toBeUndefined();
  });
});
