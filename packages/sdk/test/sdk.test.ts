import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ChatRequest, ChatResponse, ModelProvider } from '@forgex/models';
import type { ToolCall } from '@forgex/shared';
import { ForgeError } from '@forgex/shared';
import { createForgeXRuntime, defineForgeXTool, ForgeXError } from '../src/index.js';
import { toForgeXError } from '../src/errors.js';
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
      // 这个测试工具不落本地文件，声明 virtual 以免落入"写工具必须给出可校验路径"的检查
      pathScope: 'virtual',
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

  it('security.envAllowlist 覆盖默认白名单并暴露给工具上下文', async () => {
    const captured: string[][] = [];
    const probeTool = defineForgeXTool({
      name: 'probe_policy',
      description: 'read policy env allowlist from tool context',
      parameters: z.object({}),
      riskLevel: 'read',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      async execute(_input, context) {
        captured.push([...context.policy.envAllowlist]);
        return { ok: true as const, summary: 'probed', data: { envAllowlist: [...context.policy.envAllowlist] } };
      },
    });
    const runtime = createForgeXRuntime(runtimeOptions({
      provider: provider(toolCallReply('probe_policy', {}), textReply('done')),
      tools: [probeTool],
      security: { envAllowlist: ['PATH', 'FORGEX_PROBE_ONLY'] },
    }));

    const result = await runtime.agent.run('probe');

    expect(result.toolResults?.[0]?.result.ok).toBe(true);
    expect(captured).toEqual([['PATH', 'FORGEX_PROBE_ONLY']]);
    expect(result.toolResults?.[0]?.result.data).toEqual({ envAllowlist: ['PATH', 'FORGEX_PROBE_ONLY'] });
    await runtime.close();
  });

  it('未配置 security.envAllowlist 时工具上下文拿到默认白名单', async () => {
    let captured: readonly string[] = [];
    const probeTool = defineForgeXTool({
      name: 'probe_default_policy',
      description: 'read default policy env allowlist',
      parameters: z.object({}),
      riskLevel: 'read',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      async execute(_input, context) {
        captured = context.policy.envAllowlist;
        return { ok: true as const, summary: 'probed' };
      },
    });
    const runtime = createForgeXRuntime(runtimeOptions({
      provider: provider(toolCallReply('probe_default_policy', {}), textReply('done')),
      tools: [probeTool],
    }));

    const result = await runtime.agent.run('probe');

    expect(result.toolResults?.[0]?.result.ok).toBe(true);
    expect(captured).toContain('PATH');
    await runtime.close();
  });

  it('run options.images 透传给模型并允许只有图片的消息', async () => {
    const requests: ChatRequest[] = [];
    const imageProvider: ModelProvider = {
      name: 'image-test',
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
      chat: async (request) => {
        requests.push(request);
        return textReply('ok');
      },
    };
    const runtime = createForgeXRuntime(runtimeOptions({ provider: imageProvider }));
    const image = { type: 'image' as const, mimeType: 'image/png' as const, data: 'iVBORw0KGgo=', width: 1, height: 1 };

    const result = await runtime.agent.run('', { images: [image] });

    expect(result.reason).toBe('completed');
    expect(requests[0]?.messages.at(-1)).toMatchObject({ role: 'user', content: '', images: [image] });
    await runtime.close();
  });

  it('非法 images 映射为 INVALID_INPUT', async () => {
    const runtime = createForgeXRuntime(runtimeOptions({ provider: provider(textReply('ok')) }));
    await expectForgeXError(
      () => runtime.agent.run('看图', { images: [{ type: 'image', mimeType: 'image/png', data: '' }] as never }),
      'INVALID_INPUT',
    );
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

  it('ForgeXError 保留 code、details、retryable 与 cause，不把内部错误退化成裸文本', () => {
    // 04·S3：宿主必须能靠 code 区分"权限拒绝"与"工具失败"，并读到结构化 details
    const inner = new ForgeError('POLICY_DENIED', 'blocked by policy', {
      retryable: false,
      details: { tool: 'run_command', reason: 'deny list', token: 'sk-live-abcdef123456' },
    });
    const wrapped = toForgeXError(inner);
    expect(wrapped).toBeInstanceOf(ForgeXError);
    expect(wrapped.code).toBe('POLICY_DENIED');
    expect(wrapped.retryable).toBe(false);
    expect(wrapped.cause).toBe(inner);
    expect(wrapped.details).toMatchObject({ tool: 'run_command', reason: 'deny list' });
    // details 同样过脱敏，不能因为结构化就泄露凭据
    expect(String(wrapped.details?.token)).not.toContain('sk-live-abcdef123456');

    const plain = toForgeXError(new Error('boom'));
    expect(plain.code).toBe('SDK_ERROR');
    expect(plain.cause).toBeInstanceOf(Error);
  });
});
