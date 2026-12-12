import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ChatRequest, ChatResponse, ModelProvider } from '@forgex/models';
import type { ToolCall } from '@forgex/shared';
import { createForgeXRuntime, defineForgeXTool, ForgeXError } from '../src/index.js';
import type { ForgeXRuntimeOptions } from '../src/index.js';

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forgex-sdk-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function textReply(content: string): ChatResponse {
  return { message: { role: 'assistant', content }, finishReason: 'stop', usage, streamed: false };
}

function toolCallReply(name: string, args: Record<string, unknown>): ChatResponse {
  const call: ToolCall = {
    id: `call-${name}`,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
  return {
    message: { role: 'assistant', content: null, tool_calls: [call] },
    finishReason: 'tool_calls',
    usage,
    streamed: false,
  };
}

/** 依次返回预设回复，用完后重复最后一条，避免并行/额外调用耗尽脚本。 */
function provider(...replies: ChatResponse[]): ModelProvider {
  let index = 0;
  return {
    name: 'test',
    config: {
      baseUrl: 'http://127.0.0.1/v1',
      model: 'test-model',
      contextWindow: 8192,
      maxOutputTokens: 256,
      temperature: 0,
      timeoutMs: 1000,
      maxRetries: 0,
      stream: false,
    },
    chat: vi.fn(async (_request: ChatRequest) => replies[Math.min(index++, replies.length - 1)]!),
  };
}

function runtimeOptions(overrides: Partial<ForgeXRuntimeOptions> & Pick<ForgeXRuntimeOptions, 'provider'>): ForgeXRuntimeOptions {
  return { workspaceRoot: tempDir(), ...overrides };
}

async function expectForgeXError(operation: () => unknown, code: string): Promise<void> {
  let caught: unknown;
  try {
    await operation();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ForgeXError);
  expect((caught as ForgeXError).code).toBe(code);
}

describe('ForgeX SDK runtime', () => {
  it('run → close 生命周期：结果映射正确、close 幂等、关闭后拒绝运行', async () => {
    const runtime = createForgeXRuntime(runtimeOptions({ provider: provider(textReply('hello')) }));

    const result = await runtime.agent.run('hi');
    expect(result.text).toBe('hello');
    expect(result.reason).toBe('completed');
    expect(result.sessionId).toBe(runtime.agent.sessionId);
    expect(result.toolResults).toEqual([]);

    await runtime.close();
    await runtime.close();
    await expectForgeXError(() => runtime.agent.run('again'), 'RUNTIME_CLOSED');
    await expectForgeXError(() => Promise.resolve(runtime.sessions.list()), 'RUNTIME_CLOSED');
  });

  it('共享持久化库时不同 workspace 的会话互相不可见', async () => {
    const sessionPath = join(tempDir(), 'sessions.jsonl');
    const rootA = tempDir();

    const runtimeA = createForgeXRuntime({
      workspaceRoot: rootA,
      provider: provider(textReply('a')),
      persistence: { sessionPath },
    });
    const runA = await runtimeA.agent.run('hi');

    // B 在 A 写入之后打开同一个库，因此能读到 A 的会话记录。
    const runtimeB = createForgeXRuntime({
      workspaceRoot: tempDir(),
      provider: provider(textReply('b')),
      persistence: { sessionPath },
    });

    expect(runtimeB.sessions.list().map((session) => session.id)).not.toContain(runA.sessionId);
    await expectForgeXError(() => Promise.resolve(runtimeB.sessions.get(runA.sessionId)), 'SECURITY_ERROR');
    await expectForgeXError(() => Promise.resolve(runtimeB.sessions.getMessages(runA.sessionId)), 'SECURITY_ERROR');
    await expectForgeXError(
      () => Promise.resolve(createForgeXRuntime({
        workspaceRoot: tempDir(),
        provider: provider(textReply('c')),
        persistence: { sessionPath },
        sessionId: runA.sessionId,
      })),
      'SECURITY_ERROR',
    );

    await runtimeA.close();
    await runtimeB.close();
  });

  it('没有审批 handler 时，需要审批的写工具不会执行', async () => {
    const execute = vi.fn(async () => ({ ok: true as const, summary: 'wrote' }));
    const writeTool = defineForgeXTool({
      name: 'write_widget',
      description: 'write a widget',
      parameters: z.object({ name: z.string() }),
      riskLevel: 'write',
      alwaysRequireApproval: true,
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      execute,
    });
    const runtime = createForgeXRuntime(runtimeOptions({
      provider: provider(toolCallReply('write_widget', { name: 'w1' }), textReply('done')),
      tools: [writeTool],
    }));

    const result = await runtime.agent.run('write it');

    expect(execute).not.toHaveBeenCalled();
    expect(result.toolResults).toHaveLength(1);
    expect(result.toolResults?.[0]?.result.ok).toBe(false);
    expect(result.toolResults?.[0]?.result.error?.code).toBe('APPROVAL_DENIED');

    await runtime.close();
  });

  it('配置错误与会话错误都映射为带稳定 code 的 ForgeXError', async () => {
    await expectForgeXError(() => createForgeXRuntime({ workspaceRoot: '' }), 'INVALID_CONFIGURATION');
    await expectForgeXError(
      () => createForgeXRuntime(runtimeOptions({ provider: undefined, model: undefined })),
      'INVALID_CONFIGURATION',
    );
    await expectForgeXError(
      () => createForgeXRuntime(runtimeOptions({ provider: { name: 'bad' } as unknown as ModelProvider })),
      'INVALID_CONFIGURATION',
    );

    const runtime = createForgeXRuntime(runtimeOptions({ provider: provider(textReply('ok')) }));
    await expectForgeXError(() => Promise.resolve(runtime.sessions.getMessages('missing')), 'SESSION_NOT_FOUND');
    await expectForgeXError(() => Promise.resolve(runtime.sessions.list(0)), 'INVALID_INPUT');
    await expectForgeXError(() => runtime.agent.run('   '), 'INVALID_INPUT');
    await expectForgeXError(() => runtime.agent.enqueueInput('x', 'invalid' as never), 'INVALID_INPUT');
    await runtime.close();
  });
});
