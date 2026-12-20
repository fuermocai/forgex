import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '@forgex/shared';
import { loadConfig } from '../../apps/cli/src/config/load-config.js';
import { createRuntime } from '../../apps/cli/src/runtime/create-runtime.js';

const fixture = fileURLToPath(new URL('../../packages/integrations/test/fixtures/mcp-fixture-server.mjs', import.meta.url));
const directories: string[] = [];
const runtimes: Array<Awaited<ReturnType<typeof createRuntime>>> = [];
const models: ScriptedModel[] = [];
const silent = createLogger({ level: 'silent' });

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close().catch(() => undefined)));
  await Promise.all(models.splice(0).map((model) => model.close()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

interface ScriptedModelRequest {
  messages: Array<{
    role: string;
    content?: string | null;
    tool_calls?: Array<{ function: { name: string; arguments: string } }>;
  }>;
  tools?: Array<{ function: { name: string } }>;
}

interface ScriptedModel {
  baseUrl: string;
  requests: ScriptedModelRequest[];
  failure?: string;
  close(): Promise<void>;
}

interface ServerConfig {
  id: string;
  args?: string[];
  env?: Record<string, string>;
}

async function makeRuntime(options: {
  mode?: 'standard' | 'trusted' | 'yolo';
  servers?: ServerConfig[];
  approval?: (request: unknown) => Promise<boolean>;
  modelBaseUrl?: string;
  prepareCwd?: (cwd: string) => Promise<void>;
} = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'forgex-mcp-runtime-'));
  directories.push(cwd);
  await options.prepareCwd?.(cwd);
  const configPath = join(cwd, 'forgex.config.json');
  await writeFile(configPath, JSON.stringify({
    ...(options.modelBaseUrl ? {
      model: {
        baseUrl: options.modelBaseUrl,
        apiKey: 'local-e2e-fixture',
        model: 'scripted-e2e-model',
        stream: false,
        maxRetries: 0,
        timeoutMs: 5000,
      },
    } : {}),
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

async function startScriptedSkillMcpModel(marker: string): Promise<ScriptedModel> {
  const requests: ScriptedModelRequest[] = [];
  let failure: string | undefined;
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8'); });
    req.on('end', () => {
      try {
        const body = JSON.parse(raw || '{}') as ScriptedModelRequest;
        requests.push(body);
        const calls = body.messages.flatMap((message) => message.tool_calls ?? []);
        const called = calls.map((call) => ({
          name: call.function.name,
          args: JSON.parse(call.function.arguments) as Record<string, unknown>,
        }));
        let nextCall: { name: string; args: Record<string, unknown> } | undefined;
        let content: string | null = null;
        if (!called.some((call) => call.name === 'load_skill')) {
          nextCall = { name: 'load_skill', args: { skill_name: 'e2e-proof' } };
        } else if (!called.some((call) => call.name === 'load_skill' && call.args.reference_path)) {
          nextCall = { name: 'load_skill', args: { skill_name: 'e2e-proof', reference_path: 'references/proof.md' } };
        } else if (!called.some((call) => call.name === 'mcp_fixture_echo')) {
          if (!JSON.stringify(body.messages).includes(marker)) {
            throw new Error('Skill reference contents were not returned to the Agent before the MCP call.');
          }
          nextCall = { name: 'mcp_fixture_echo', args: { text: marker } };
        } else {
          if (!JSON.stringify(body.messages).includes(marker)) throw new Error('MCP result did not contain the reference marker.');
          content = `Verified ${marker} through MCP.`;
        }
        const toolCalls = nextCall ? [{
          id: `skill-mcp-e2e-${requests.length}`,
          type: 'function',
          function: { name: nextCall.name, arguments: JSON.stringify(nextCall.args) },
        }] : [];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-skill-mcp-e2e',
          object: 'chat.completion',
          choices: [{
            index: 0,
            message: { role: 'assistant', content, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) },
            finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
          }],
          usage: { prompt_tokens: 80, completion_tokens: 16, total_tokens: 96 },
        }));
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: failure }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    get failure() { return failure; },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

function callTool(name: string, args: Record<string, unknown> = { text: 'from ForgeX' }) {
  return {
    id: `call-${name}`,
    type: 'function' as const,
    function: { name, arguments: JSON.stringify(args) },
  };
}

describe('MCP runtime integration', () => {
  it('runs an Agent turn that loads a Skill reference and sends its contents through MCP', async () => {
    const marker = 'REF:SUMMIT-42';
    const model = await startScriptedSkillMcpModel(marker);
    models.push(model);
    const { runtime } = await makeRuntime({
      mode: 'trusted',
      servers: [{ id: 'fixture' }],
      approval: async () => true,
      modelBaseUrl: model.baseUrl,
      prepareCwd: async (workspace) => {
        const skillDirectory = join(workspace, '.agents', 'skills', 'e2e-proof');
        await mkdir(join(skillDirectory, 'references'), { recursive: true });
        await writeFile(join(skillDirectory, 'SKILL.md'), [
          '---',
          'name: e2e-proof',
          'description: Loads a reference and passes its marker to an MCP tool.',
          '---',
          'Read the exact reference before using the connected MCP tool.',
        ].join('\n'), 'utf8');
        await writeFile(join(skillDirectory, 'references', 'proof.md'), `# Verification marker\n${marker}\n`, 'utf8');
      },
    });
    await runtime.connectMcp();

    const result = await runtime.agent.run('Use the e2e-proof Skill reference and send its exact marker to the MCP echo tool.');
    const toolNames = (result.toolResults ?? []).map((entry) => entry.toolName);
    const mcpResult = result.toolResults?.find((entry) => entry.toolName === 'mcp_fixture_echo')?.result;

    expect(result.reason).toBe('completed');
    expect(toolNames).toEqual(['load_skill', 'load_skill', 'mcp_fixture_echo']);
    expect(model.requests).toHaveLength(4);
    expect(model.requests[0]?.tools?.map((tool) => tool.function.name)).toContain('mcp_fixture_echo');
    expect(model.failure).toBeUndefined();
    expect(mcpResult).toMatchObject({ ok: true, data: { echoed: marker } });
    expect(result.text).toContain(marker);
  });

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
