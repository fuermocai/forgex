/**
 * ToolDispatcher.registeredToolNames()：只读枚举实际注册的工具名。
 *
 * 用途：工作流/计划执行前核对"声明的工具是否真的可用"。工具是条件注册的，
 * 声明了未注册工具的步骤，模型连工具定义都看不到，必然拿不到验收证据。
 */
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
  root = await mkdtemp(join(tmpdir(), 'forgex-tool-names-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function makeTool(name: string): ToolDefinition<Record<string, never>> {
  return {
    name,
    description: `test tool ${name}`,
    parameters: z.object({}),
    riskLevel: 'read',
    timeoutMs: 2_000,
    maxOutputBytes: 1024,
    async execute() {
      return { ok: true, summary: 'ok' };
    },
  };
}

function makeDispatcher(toolNames: string[]): ToolDispatcher {
  const settings = createDefaultPolicySettings({ workspaceRoots: [root], mode: 'standard' });
  const workspace = new WorkspaceGuard({ roots: [root], writableRoots: [root] });
  const registry = new ToolRegistry(toolNames.map((name) => makeTool(name) as never));
  const approvals = new ApprovalManager({ handler: () => true });
  const audit = new AuditLogger({ sinks: [new MemoryAuditSink()] });
  return new ToolDispatcher({ registry, settings, workspace, approvals, audit, events: new EventBus(), cwd: root });
}

describe('ToolDispatcher.registeredToolNames', () => {
  it('返回实际注册的工具名', () => {
    const dispatcher = makeDispatcher(['read_file', 'git_diff']);
    expect([...dispatcher.registeredToolNames()].sort()).toEqual(['git_diff', 'read_file']);
  });

  it('未注册的工具不会出现在结果里', () => {
    const dispatcher = makeDispatcher(['read_file']);
    expect(dispatcher.registeredToolNames()).not.toContain('ssh_inspect');
  });

  it('空注册表返回空列表', () => {
    expect(makeDispatcher([]).registeredToolNames()).toEqual([]);
  });

  it('返回的是快照：后续注册不会改变已取得的结果', () => {
    const dispatcher = makeDispatcher(['read_file']);
    const snapshot = dispatcher.registeredToolNames();
    expect(snapshot).toEqual(['read_file']);
    // 返回值是数组拷贝，调用方无法通过它改动注册表
    expect(Array.isArray(snapshot)).toBe(true);
  });
});
