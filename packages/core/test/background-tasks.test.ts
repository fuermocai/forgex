/**
 * 后台任务管理器测试：状态机、通知、输出落盘与恢复语义。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent, BackgroundCommandResult } from '@forgex/shared';
import { BackgroundTaskManager } from '../src/runtime/background/background-task-manager.js';

let dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'forgex-bg-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  dirs = [];
});

function result(overrides: Partial<BackgroundCommandResult> = {}): BackgroundCommandResult {
  return {
    code: 0,
    stdout: '',
    stderr: '',
    truncated: false,
    timedOut: false,
    aborted: false,
    durationMs: 5,
    ...overrides,
  };
}

describe('BackgroundTaskManager', () => {
  it('接受任务后立即返回 running/queued，完成时推送通知并落盘输出', async () => {
    const events: AgentEvent[] = [];
    const manager = new BackgroundTaskManager({ outputDir: await tempDir(), onEvent: (event) => events.push(event) });
    let finish!: (value: BackgroundCommandResult) => void;
    const pending = new Promise<BackgroundCommandResult>((resolve) => { finish = resolve; });

    const task = await manager.startCommand({
      sessionId: 's1',
      toolName: 'run_command',
      program: 'demo',
      timeoutMs: 5_000,
      run: async (_signal, onOutput) => {
        onOutput({ stream: 'stdout', text: 'building...\n' });
        return pending;
      },
    });

    expect(['queued', 'running']).toContain(task.status);
    expect(manager.hasPendingBlockingTasks('s1')).toBe(true);

    finish(result({ stdout: 'done\n' }));
    const settled = await manager.waitForTask(task.id, { timeoutMs: 2_000 });
    expect(settled.status).toBe('completed');
    expect(settled.exitCode).toBe(0);
    expect(manager.hasPendingBlockingTasks('s1')).toBe(false);

    const page = manager.readOutput(task.id);
    expect(page.text).toContain('building...');
    expect(page.text).toContain('done');
    expect(page.untrusted).toBe(true);

    const notifications = manager.drainNotifications('s1');
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({ taskId: task.id, status: 'completed' });
    // 通知只交付一次
    expect(manager.drainNotifications('s1')).toHaveLength(0);
    // 跨会话不投递
    expect(manager.drainNotifications('other')).toHaveLength(0);

    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['background:queued', 'background:started', 'background:output', 'background:completed']),
    );
    await manager.close();
  });

  it('非零退出码标记 failed，daemon 任务不阻塞本轮结束', async () => {
    const manager = new BackgroundTaskManager({ outputDir: await tempDir() });
    const task = await manager.startCommand({
      sessionId: 's1',
      toolName: 'run_command',
      program: 'demo',
      blocking: false,
      timeoutMs: 5_000,
      run: async () => result({ code: 2, stderr: 'boom', durationMs: 7 }),
    });

    expect(manager.hasPendingBlockingTasks('s1')).toBe(false);
    const settled = await manager.waitForTask(task.id, { timeoutMs: 2_000 });
    expect(settled.status).toBe('failed');
    expect(settled.exitCode).toBe(2);
    expect(settled.blocking).toBe(false);
    expect(manager.drainNotifications('s1')[0]).toMatchObject({ status: 'failed', exitCode: 2 });
    await manager.close();
  });

  it('取消会 abort 执行信号并标记 cancelled', async () => {
    const manager = new BackgroundTaskManager({ outputDir: await tempDir() });
    const task = await manager.startCommand({
      sessionId: 's1',
      toolName: 'run_command',
      timeoutMs: 60_000,
      run: (signal) => new Promise<BackgroundCommandResult>((resolve) => {
        signal.addEventListener('abort', () => resolve(result({ code: null, aborted: true })), { once: true });
      }),
    });

    expect(await manager.stopTask(task.id)).toBe(true);
    const settled = await manager.waitForTask(task.id, { timeoutMs: 2_000 });
    expect(settled.status).toBe('cancelled');
    expect(manager.isActive(task.id)).toBe(false);
    expect(manager.drainNotifications('s1')[0]).toMatchObject({ status: 'cancelled' });
    await manager.close();
  });

  it('输出超过上限时截断并分页读取', async () => {
    const manager = new BackgroundTaskManager({ outputDir: await tempDir(), maxOutputBytes: 1024 });
    const payload = 'x'.repeat(4096);
    const task = await manager.startCommand({
      sessionId: 's1',
      toolName: 'run_command',
      timeoutMs: 5_000,
      maxOutputBytes: 1024,
      run: async () => result({ stdout: payload }),
    });
    await manager.waitForTask(task.id, { timeoutMs: 2_000 });

    const first = manager.readOutput(task.id, { maxBytes: 256 });
    expect(first.totalBytes).toBe(1024);
    expect(first.truncated).toBe(true);
    expect(first.text).toHaveLength(256);
    expect(first.nextOffset).toBe(256);

    const second = manager.readOutput(task.id, { offsetBytes: first.nextOffset, maxBytes: 4096 });
    expect(second.eof).toBe(true);
    expect(second.text).toHaveLength(768);
    await manager.close();
  });

  it('排队满时直接拒绝新任务，而不是无限堆积（12·B1）', async () => {
    const manager = new BackgroundTaskManager({ maxConcurrentTasks: 1, maxQueuedTasks: 2 });
    const hang = (signal: AbortSignal): Promise<BackgroundCommandResult> => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve(result({ code: null, aborted: true })), { once: true });
    });

    // 1 个运行 + 2 个排队 = 容量上限
    const running = await manager.startCommand({ sessionId: 's1', toolName: 'run_command', timeoutMs: 60_000, run: hang });
    await manager.startCommand({ sessionId: 's1', toolName: 'run_command', timeoutMs: 60_000, run: hang });
    await manager.startCommand({ sessionId: 's1', toolName: 'run_command', timeoutMs: 60_000, run: hang });

    await expect(
      manager.startCommand({ sessionId: 's1', toolName: 'run_command', timeoutMs: 60_000, run: hang }),
    ).rejects.toMatchObject({ code: 'BACKGROUND_QUEUE_FULL' });

    // 被拒绝的任务不进入任务表（不会有"幽灵 queued"记录）
    expect(manager.listTasks({ sessionId: 's1' })).toHaveLength(3);
    await manager.stopTask(running.id);
    await manager.close();
  });

  it('运行时重启后未结束的任务恢复为 unknown，且必须显式放弃', async () => {
    const dir = await tempDir();
    const crashed = new BackgroundTaskManager({ outputDir: dir });
    const task = await crashed.startCommand({
      sessionId: 's1',
      toolName: 'run_command',
      program: 'deploy',
      timeoutMs: 60_000,
      run: () => new Promise<BackgroundCommandResult>(() => undefined),
    });
    // 模拟进程异常退出：不做 close（否则会正常 abort 并落终态）

    const restarted = new BackgroundTaskManager({ outputDir: dir });
    const restored = restarted.restore();
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({ id: task.id, status: 'unknown' });
    expect(restarted.hasUnknownTasks()).toBe(true);
    // unknown 仍然占用资源，禁止自动重试
    expect(restarted.isActive(task.id)).toBe(true);
    expect(restarted.drainNotifications('s1')).toHaveLength(0);

    expect(await restarted.stopTask(task.id, '核对后放弃')).toBe(true);
    expect(restarted.getTask(task.id)?.status).toBe('cancelled');
    expect(restarted.hasUnknownTasks()).toBe(false);
    await restarted.close();
  });
});
