/**
 * `forgex task bg`：结果未知的后台任务的非交互出口（审计项 12·B4）。
 *
 * 场景复现：进程在任务运行中崩溃 → 下次启动 restore() 把"仍在运行"的记录升级成
 * unknown → 调度器拒绝一切非只读调用。CI 里没有 `background_stop` 的人工回合，
 * 所以必须有一个显式、可审计的确认放弃入口。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BackgroundTaskManager } from '@forgex/core';
import { backgroundTasksCommand } from '../src/commands/task.js';
import type { ParsedArgs } from '../src/args.js';

let dir: string | undefined;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function args(flags: ParsedArgs['flags'] = {}): ParsedArgs {
  return { positionals: [], flags } as ParsedArgs;
}

/** 留下"运行时仍在执行"的落盘记录，模拟崩溃现场 */
async function seedRunningRecord(): Promise<{ dbPath: string; taskId: string }> {
  dir = mkdtempSync(join(tmpdir(), 'forgex-task-bg-'));
  const outputDir = join(dir, 'background');
  const manager = new BackgroundTaskManager({ outputDir });
  const task = await manager.startCommand({
    sessionId: 's1',
    toolName: 'run_command',
    timeoutMs: 60_000,
    run: () => new Promise(() => {}), // 永不返回，代表崩溃时仍在执行
  });
  return { dbPath: join(dir, 'session.db'), taskId: task.id };
}

describe('forgex task bg', () => {
  it('默认只报告 unknown，并以退出码 1 让 CI 失败', async () => {
    const { dbPath, taskId } = await seedRunningRecord();
    await expect(backgroundTasksCommand(dbPath, args(), false)).resolves.toBe(1);

    // 不带 flag 不得改动任何状态：再查一次仍是 unknown
    const manager = new BackgroundTaskManager({ outputDir: join(dir!, 'background') });
    const restored = manager.restore();
    expect(restored.some((task) => task.id === taskId && task.status === 'unknown')).toBe(true);
  });

  it('--confirm-unknown 把 unknown 推进到 cancelled，并留下记录', async () => {
    const { dbPath, taskId } = await seedRunningRecord();
    await expect(backgroundTasksCommand(dbPath, args({ 'confirm-unknown': true }), false)).resolves.toBe(0);

    const manager = new BackgroundTaskManager({ outputDir: join(dir!, 'background') });
    const restored = manager.restore();
    const task = restored.find((entry) => entry.id === taskId);
    expect(task?.status).toBe('cancelled');
    expect(task?.summary).toContain('确认放弃');
  });

  it('没有 unknown 时退出码为 0', async () => {
    dir = mkdtempSync(join(tmpdir(), 'forgex-task-bg-'));
    await expect(backgroundTasksCommand(join(dir, 'session.db'), args(), false)).resolves.toBe(0);
  });
});
