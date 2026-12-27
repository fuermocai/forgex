import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ApprovalManager, AuditLogger, MemoryAuditSink, WorkspaceGuard, createDefaultPolicySettings } from '@forgex/security';
import type { ToolDefinition } from '@forgex/shared';
import { EventBus } from '../src/events/event-bus.js';
import { ToolDispatcher } from '../src/runtime/tool-dispatcher.js';
import { ToolRegistry } from '../../tools/src/registry/tool-registry.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'forgex-tool-permission-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function dispatcherFor(tool: ToolDefinition<any>, onApproval: () => void) {
  const settings = createDefaultPolicySettings({ workspaceRoots: [root] });
  const workspace = new WorkspaceGuard({ roots: [root], writableRoots: [root] });
  const approvals = new ApprovalManager({ handler: () => { onApproval(); return false; } });
  const audit = new AuditLogger({ sinks: [new MemoryAuditSink()] });
  return new ToolDispatcher({
    registry: new ToolRegistry([tool as never]),
    settings,
    workspace,
    approvals,
    audit,
    events: new EventBus(),
    cwd: root,
  });
}

describe('ToolDispatcher open permission', () => {
  it('executes an allowed tool without requesting per-action approval', async () => {
    let calls = 0;
    let approvals = 0;
    const tool: ToolDefinition<Record<string, never>> = {
      name: 'open_tool',
      description: 'test tool',
      parameters: z.object({}),
      riskLevel: 'execute',
      commandPolicy: 'managed',
      timeoutMs: 2_000,
      maxOutputBytes: 1024,
      async execute() {
        calls += 1;
        return { ok: true, summary: 'executed' };
      },
    };
    const dispatcher = dispatcherFor(tool, () => { approvals += 1; });
    const result = await dispatcher.execute({
      id: 'call-1',
      type: 'function',
      function: { name: 'open_tool', arguments: '{}' },
    }, { sessionId: 'session-a', signal: new AbortController().signal });

    expect(result.ok).toBe(true);
    expect(calls).toBe(1);
    expect(approvals).toBe(0);
  });

  it('keeps hard command denials ahead of execution and approval', async () => {
    let calls = 0;
    let approvals = 0;
    const tool: ToolDefinition<{ program: string }> = {
      name: 'blocked_command',
      description: 'policy probe',
      parameters: z.object({ program: z.string() }),
      riskLevel: 'execute',
      commandPolicy: 'local',
      getCommandFacts: (input) => ({ program: input.program, args: [] }),
      timeoutMs: 2_000,
      maxOutputBytes: 1024,
      async execute() {
        calls += 1;
        return { ok: true, summary: 'executed' };
      },
    };
    const dispatcher = dispatcherFor(tool, () => { approvals += 1; });
    const result = await dispatcher.execute({
      id: 'call-2',
      type: 'function',
      function: { name: 'blocked_command', arguments: JSON.stringify({ program: 'shred' }) },
    }, { sessionId: 'session-a', signal: new AbortController().signal });

    expect(result).toMatchObject({ ok: false, error: { code: 'POLICY_DENIED' } });
    expect(calls).toBe(0);
    expect(approvals).toBe(0);
  });
});
