/**
 * run_command 的后台执行入口测试。
 *
 * 关注点：工具只负责"接受任务 + 交出执行体"，不等待命令结束；
 * 真正的执行仍然走既有执行器，并且执行体拿到的是后台任务自己的信号。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  BackgroundCommandStartRequest,
  BackgroundCommandResult,
  BackgroundTaskService,
  BackgroundTaskSnapshot,
  PolicySettings,
  ToolContext,
} from '@forgex/shared';
import { createDefaultPolicySettings, WorkspaceGuard } from '@forgex/security';
import { createRunCommandTool } from '../src/execution/run-command.js';

let root: string;
let settings: PolicySettings;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'forgex-bg-cmd-'));
  settings = createDefaultPolicySettings({ workspaceRoots: [root], mode: 'trusted', requireApprovalForExecute: false });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function makeCtx(): ToolContext {
  return {
    sessionId: 'session-bg',
    workspaceRoot: root,
    cwd: root,
    signal: new AbortController().signal,
    auditId: 'audit-bg',
    workspace: new WorkspaceGuard({ roots: [root], writableRoots: [root], protectedPaths: ['.git'] }),
    policy: settings,
  };
}

function makeService() {
  const requests: BackgroundCommandStartRequest[] = [];
  const service: BackgroundTaskService = {
    startCommand: vi.fn(async (request: BackgroundCommandStartRequest): Promise<BackgroundTaskSnapshot> => {
      requests.push(request);
      return {
        id: 'bg_test',
        sessionId: request.sessionId,
        toolName: request.toolName,
        status: 'running',
        blocking: request.blocking !== false,
        createdAt: Date.now(),
        ...(request.program ? { program: request.program } : {}),
      };
    }),
    listTasks: () => [],
    readOutput: () => ({
      taskId: 'bg_test', status: 'running', text: '', nextOffset: 0, eof: false, totalBytes: 0, truncated: false, untrusted: true,
    }),
    waitForTask: async () => ({
      id: 'bg_test', sessionId: 'session-bg', toolName: 'run_command', status: 'completed', blocking: true, createdAt: Date.now(),
    }),
    stopTask: async () => true,
  };
  return { service, requests };
}

describe('run_command 后台执行', () => {
  it('runInBackground 立即返回任务 id，不等待命令结束', async () => {
    const { service, requests } = makeService();
    const tool = createRunCommandTool({ background: service });

    const outcome = await tool.execute({ program: 'pnpm', args: ['install'], runInBackground: true, daemon: false }, makeCtx());

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.backgroundTaskId).toBe('bg_test');
    expect(outcome.summary).toContain('bg_test');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      sessionId: 'session-bg',
      toolName: 'run_command',
      blocking: true,
      program: 'pnpm',
    });
  });

  it('daemon 任务标记为非阻塞，并保留后台超时上限', async () => {
    const { service, requests } = makeService();
    const tool = createRunCommandTool({ background: service, maxBackgroundMs: 120_000 });

    await tool.execute({ program: 'node', args: ['server.js'], runInBackground: true, daemon: true }, makeCtx());

    expect(requests[0]?.blocking).toBe(false);
    expect(requests[0]?.timeoutMs).toBe(120_000);
  });

  it('执行体复用既有执行器：真实跑完后返回退出码与输出', async () => {
    const { service, requests } = makeService();
    const tool = createRunCommandTool({ background: service });
    await writeFile(join(root, 'hello.js'), 'process.stdout.write("hello")', 'utf8');
    await tool.execute({ program: process.execPath, args: ['hello.js'], runInBackground: true }, makeCtx());

    const request = requests[0]!;
    const chunks: string[] = [];
    const result: BackgroundCommandResult = await request.run(
      new AbortController().signal,
      (chunk) => chunks.push(chunk.text),
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(`${result.stdout}${chunks.join('')}`).toContain('hello');
    // Node 执行器会实时流式写入，Rust/沙箱执行器则在结束时一次性写入
    expect(typeof result.streamed).toBe('boolean');
  });

  it('未启用后台服务时明确拒绝，而不是静默降级为前台', async () => {
    const tool = createRunCommandTool();
    const outcome = await tool.execute({ program: 'node', args: ['-v'], runInBackground: true }, makeCtx());

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe('BACKGROUND_UNAVAILABLE');
  });
});
