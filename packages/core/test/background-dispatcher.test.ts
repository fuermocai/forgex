/**
 * 后台任务与调度器的集成：后台结果透传、资源锁与"结果未知"前置拒绝。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ApprovalManager, AuditLogger, MemoryAuditSink, WorkspaceGuard, createDefaultPolicySettings } from '@forgex/security';
import type { BackgroundTaskService, ToolCall, ToolDefinition } from '@forgex/shared';
import { EventBus } from '../src/events/event-bus.js';
import { ToolDispatcher } from '../src/runtime/tool-dispatcher.js';
import { BackgroundTaskManager } from '../src/runtime/background/background-task-manager.js';
import { ToolRegistry } from '../../tools/src/registry/tool-registry.js';
import { createRunCommandTool } from '../../tools/src/execution/run-command.js';

let root: string;
let dirs: string[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'forgex-bg-dispatch-'));
  dirs.push(root);
});

afterEach(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  dirs = [];
});

async function outputDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'forgex-bg-out-'));
  dirs.push(dir);
  return dir;
}

const writeProbe: ToolDefinition<Record<string, never>> = {
  name: 'write_probe',
  description: 'test write tool',
  parameters: z.object({}),
  riskLevel: 'write',
  // 探针不落本地文件，只验证后台资源占用；声明 virtual 以跳过"写工具必须给路径"的预检
  pathScope: 'virtual',
  timeoutMs: 2_000,
  maxOutputBytes: 1024,
  getResourceAccess: () => [{ resource: '*', mode: 'exclusive' }],
  async execute() {
    return { ok: true, summary: 'written' };
  },
};

function makeDispatcher(manager: BackgroundTaskManager) {
  const settings = createDefaultPolicySettings({
    workspaceRoots: [root],
    mode: 'trusted',
    requireApprovalForExecute: false,
    requireApprovalForWrite: false,
  });
  const workspace = new WorkspaceGuard({ roots: [root], writableRoots: [root], protectedPaths: ['.git'] });
  const registry = new ToolRegistry([
    createRunCommandTool({ background: manager }) as never,
    writeProbe as never,
  ]);
  return new ToolDispatcher({
    registry,
    settings,
    workspace,
    approvals: new ApprovalManager({ handler: () => true }),
    audit: new AuditLogger({ sinks: [new MemoryAuditSink()] }),
    events: new EventBus(),
    cwd: root,
    backgroundTasks: manager,
  });
}

const command = (args: string[]): ToolCall => ({
  id: `call-${Math.random().toString(36).slice(2, 8)}`,
  type: 'function',
  function: {
    name: 'run_command',
    arguments: JSON.stringify({ program: process.execPath, args, runInBackground: true }),
  },
});

const writeCall: ToolCall = { id: 'call-write', type: 'function', function: { name: 'write_probe', arguments: '{}' } };

describe('后台任务 × ToolDispatcher', () => {
  it('后台结果透传 taskId，任务运行期间冲突调用被拒绝，结束后恢复', async () => {
    await writeFile(join(root, 'slow.js'), 'setTimeout(() => process.exit(0), 1500)', 'utf8');
    const manager = new BackgroundTaskManager({ outputDir: await outputDir() });
    const dispatcher = makeDispatcher(manager);
    const signal = new AbortController().signal;

    const started = await dispatcher.execute(command(['slow.js']), { sessionId: 's-bg', signal });
    expect(started.ok).toBe(true);
    expect(started.backgroundTaskId).toBeTruthy();

    const blocked = await dispatcher.execute(writeCall, { sessionId: 's-bg', signal });
    expect(blocked.ok).toBe(false);
    expect(blocked.error?.code).toBe('BACKGROUND_TASK_RUNNING');

    await manager.waitForTask(started.backgroundTaskId!, { timeoutMs: 10_000 });

    const allowed = await dispatcher.execute(writeCall, { sessionId: 's-bg', signal });
    expect(allowed.ok).toBe(true);
    await manager.close();
  }, 20_000);

  it('存在结果未知的后台任务时，非只读调用被前置拒绝（管理工具仍可用）', async () => {
    const dir = await outputDir();
    const crashed = new BackgroundTaskManager({ outputDir: dir });
    await crashed.startCommand({
      sessionId: 's-bg',
      toolName: 'run_command',
      program: 'deploy',
      timeoutMs: 60_000,
      run: () => new Promise(() => undefined),
    });

    const restarted = new BackgroundTaskManager({ outputDir: dir });
    expect(restarted.restore().filter((task) => task.status === 'unknown')).toHaveLength(1);

    const dispatcher = makeDispatcher(restarted);
    const signal = new AbortController().signal;

    const blocked = await dispatcher.execute(writeCall, { sessionId: 's-bg', signal });
    expect(blocked.ok).toBe(false);
    expect(blocked.error?.code).toBe('BACKGROUND_OUTCOME_UNKNOWN');
    expect(blocked.error?.message).toContain('background_stop');

    const backgroundTools = restarted.listTasks({ includeTerminal: true });
    expect(backgroundTools).toHaveLength(1);
    await restarted.close();
  });
});
