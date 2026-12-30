import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ApprovalManager, AuditLogger, MemoryAuditSink, WorkspaceGuard, createDefaultPolicySettings } from '@forgex/security';
import type { JsonValue, ToolDefinition } from '@forgex/shared';
import { EventBus } from '../src/events/event-bus.js';
import { ToolDispatcher } from '../src/runtime/tool-dispatcher.js';
import { ToolRegistry } from '../../tools/src/registry/tool-registry.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'forgex-precheck-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

interface Harness {
  dispatcher: ToolDispatcher;
  executed: string[];
}

function makeHarness(tools: ReadonlyArray<ToolDefinition<never, JsonValue>>, mode: 'yolo' | 'standard' = 'yolo'): Harness {
  const settings = createDefaultPolicySettings({ workspaceRoots: [root], mode });
  const workspace = new WorkspaceGuard({ roots: [root], writableRoots: [root] });
  const registry = new ToolRegistry(tools as never);
  const approvals = new ApprovalManager({ handler: () => true });
  const audit = new AuditLogger({ sinks: [new MemoryAuditSink()] });
  const executed: string[] = [];
  const dispatcher = new ToolDispatcher({ registry, settings, workspace, approvals, audit, events: new EventBus(), cwd: root });
  return { dispatcher, executed };
}

function writeTool(
  name: string,
  hooks: Partial<ToolDefinition<never, JsonValue>>,
  executed: string[],
): ToolDefinition<never, JsonValue> {
  return {
    name,
    description: 'test write tool',
    parameters: z.object({}) as never,
    riskLevel: 'write',
    timeoutMs: 2_000,
    maxOutputBytes: 1_024,
    async execute() {
      executed.push(name);
      return { ok: true, summary: 'ok' };
    },
    ...hooks,
  } as ToolDefinition<never, JsonValue>;
}

const signal = new AbortController().signal;

describe('写工具的路径声明（fail closed）', () => {
  it('本地写工具不给路径时直接拒绝，不进入执行', async () => {
    const executed: string[] = [];
    const { dispatcher } = makeHarness([writeTool('blind_write', {}, executed)]);
    const result = await dispatcher.execute(
      { id: 'c1', type: 'function', function: { name: 'blind_write', arguments: '{}' } },
      { sessionId: 's', signal },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: 'POLICY_DENIED', details: { rule: 'write_path_undeclared' } });
    expect(executed).toHaveLength(0);
  });

  it('越界路径在审批前就被工作区校验拦下', async () => {
    const executed: string[] = [];
    const tool = writeTool('escape_write', {
      parameters: z.object({ path: z.string() }) as never,
    }, executed);
    const { dispatcher } = makeHarness([tool]);
    const result = await dispatcher.execute(
      { id: 'c2', type: 'function', function: { name: 'escape_write', arguments: JSON.stringify({ path: '../outside.txt' }) } },
      { sessionId: 's', signal },
    );

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('WORKSPACE_ESCAPE');
    expect(executed).toHaveLength(0);
  });

  it('声明 pathScope: virtual 的写工具不受路径声明约束', async () => {
    const executed: string[] = [];
    const { dispatcher } = makeHarness([writeTool('virtual_write', { pathScope: 'virtual' }, executed)]);
    const result = await dispatcher.execute(
      { id: 'c3', type: 'function', function: { name: 'virtual_write', arguments: '{}' } },
      { sessionId: 's', signal },
    );

    expect(result.ok).toBe(true);
    expect(executed).toEqual(['virtual_write']);
  });
});

describe('执行语义声明（fail closed）', () => {
  function execTool(
    name: string,
    hooks: Partial<ToolDefinition<never, JsonValue>>,
    executed: string[],
  ): ToolDefinition<never, JsonValue> {
    return {
      name,
      description: 'test exec tool',
      parameters: z.object({}) as never,
      riskLevel: 'execute',
      timeoutMs: 2_000,
      maxOutputBytes: 1_024,
      async execute() {
        executed.push(name);
        return { ok: true, summary: 'ok' };
      },
      ...hooks,
    } as ToolDefinition<never, JsonValue>;
  }

  it('未声明 commandPolicy 的执行类工具直接拒绝', async () => {
    const executed: string[] = [];
    const { dispatcher } = makeHarness([execTool('bare_exec', {}, executed)]);
    const result = await dispatcher.execute(
      { id: 'c1', type: 'function', function: { name: 'bare_exec', arguments: '{}' } },
      { sessionId: 's', signal },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: 'POLICY_DENIED', details: { rule: 'execute_tool_undeclared' } });
    expect(executed).toHaveLength(0);
  });

  it('声明 local 但推导不出 program 时拒绝', async () => {
    const executed: string[] = [];
    const { dispatcher } = makeHarness([
      execTool('local_exec', {
        commandPolicy: 'local',
        parameters: z.object({ program: z.string().optional() }) as never,
        getCommandFacts: () => null,
      }, executed),
    ]);
    const result = await dispatcher.execute(
      { id: 'c2', type: 'function', function: { name: 'local_exec', arguments: '{}' } },
      { sessionId: 's', signal },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: 'POLICY_DENIED', details: { rule: 'execute_tool_undeclared' } });
    expect(executed).toHaveLength(0);
  });

  it('声明 local 的命令仍然受 CommandGuard 约束（解释器直拒）', async () => {
    const executed: string[] = [];
    const { dispatcher } = makeHarness([
      execTool('local_exec', {
        commandPolicy: 'local',
        parameters: z.object({ program: z.string(), args: z.array(z.string()).optional() }) as never,
        getCommandFacts: (input) => {
          const record = input as { program: string; args?: string[] };
          return { program: record.program, args: record.args ?? [] };
        },
      }, executed),
    ]);
    const result = await dispatcher.execute(
      { id: 'c3', type: 'function', function: { name: 'local_exec', arguments: JSON.stringify({ program: 'bash', args: ['-lc', 'rm -rf /'] }) } },
      { sessionId: 's', signal },
    );

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('POLICY_DENIED');
    expect(executed).toHaveLength(0);
  });

  it('managed 执行类工具不要求 program 事实', async () => {
    const executed: string[] = [];
    const { dispatcher } = makeHarness([execTool('managed_exec', { commandPolicy: 'managed' }, executed)]);
    const result = await dispatcher.execute(
      { id: 'c4', type: 'function', function: { name: 'managed_exec', arguments: '{}' } },
      { sessionId: 's', signal },
    );

    expect(result.ok).toBe(true);
    expect(executed).toEqual(['managed_exec']);
  });
});

describe('外部工具标签策略（yolo 统一拒绝）', () => {
  it('带 mcp 标签的工具在 yolo 下被策略层拒绝', async () => {
    const executed: string[] = [];
    const { dispatcher } = makeHarness([
      { ...writeTool('mcp_read', { riskLevel: 'read', tags: ['mcp', 'external'] }, executed) },
    ]);
    const result = await dispatcher.execute(
      { id: 'm1', type: 'function', function: { name: 'mcp_read', arguments: '{}' } },
      { sessionId: 's', signal },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: 'POLICY_DENIED', details: { rule: 'external_tool_in_yolo' } });
    expect(executed).toHaveLength(0);
  });

  it('兼容传入旧 standard 模式名时仍归一化为 yolo，外部工具保持策略拒绝，普通本地只读工具放行', () => {
    const executed: string[] = [];
    const { dispatcher } = makeHarness([
      writeTool('mcp_read', { riskLevel: 'read', tags: ['mcp', 'external'] }, executed),
      writeTool('local_read', { riskLevel: 'read' }, executed),
    ], 'standard');
    const evaluate = (dispatcher as unknown as {
      evaluate: (tool: { name: string; riskLevel: string; tags?: string[] }, input: unknown, facts: object) => { decision: string; rule: string };
    }).evaluate.bind(dispatcher);

    expect(evaluate({ name: 'mcp_read', riskLevel: 'read', tags: ['mcp', 'external'] }, {}, {})).toMatchObject({
      decision: 'deny',
      rule: 'external_tool_in_yolo',
    });
    expect(evaluate({ name: 'local_read', riskLevel: 'read' }, {}, {}).decision).toBe('allow');
  });
});

describe('并发调度的资源声明（fail closed）', () => {
  it('未声明资源的非只读工具按独占处理，不会并发执行', async () => {
    const executed: string[] = [];
    let active = 0;
    let peak = 0;
    const slow = (name: string): ToolDefinition<never, JsonValue> =>
      writeTool(name, {
        // 用 privileged 绕开"写工具必须给路径"的 precheck，单测资源调度这一层
        riskLevel: 'privileged',
        async execute() {
          active += 1;
          peak = Math.max(peak, active);
          executed.push(name);
          await new Promise((resolve) => setTimeout(resolve, 25));
          active -= 1;
          return { ok: true, summary: 'ok' };
        },
      }, executed);

    const { dispatcher } = makeHarness([slow('a_write'), slow('b_write')]);
    await dispatcher.executeMany(
      [
        { id: 'a', type: 'function', function: { name: 'a_write', arguments: '{}' } },
        { id: 'b', type: 'function', function: { name: 'b_write', arguments: '{}' } },
      ],
      { sessionId: 's', signal },
    );

    expect(executed).toEqual(['a_write', 'b_write']);
    expect(peak).toBe(1);
  });

  it('声明同一资源的写工具串行执行（保持既有语义）', async () => {
    const executed: string[] = [];
    let active = 0;
    let peak = 0;
    const tool = (name: string): ToolDefinition<never, JsonValue> => ({
      name,
      description: 'declared write tool',
      parameters: z.object({ path: z.string() }) as never,
      riskLevel: 'write',
      getResourceAccess: (input) => [{ resource: (input as { path: string }).path, mode: 'write' }],
      timeoutMs: 2_000,
      maxOutputBytes: 1_024,
      async execute() {
        active += 1;
        peak = Math.max(peak, active);
        executed.push(name);
        await new Promise((resolve) => setTimeout(resolve, 25));
        active -= 1;
        return { ok: true, summary: 'ok' };
      },
    } as ToolDefinition<never, JsonValue>);

    const { dispatcher } = makeHarness([tool('x_write'), tool('y_write')]);
    await dispatcher.executeMany(
      [
        { id: 'x', type: 'function', function: { name: 'x_write', arguments: JSON.stringify({ path: 'shared.txt' }) } },
        { id: 'y', type: 'function', function: { name: 'y_write', arguments: JSON.stringify({ path: 'shared.txt' }) } },
      ],
      { sessionId: 's', signal },
    );

    expect(executed).toEqual(['x_write', 'y_write']);
    expect(peak).toBe(1);
  });
});
