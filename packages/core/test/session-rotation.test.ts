/**
 * 会话轮换测试。
 *
 * 覆盖设计约定：
 *  - 阈值固定为上下文窗口的 90%，阈值以下不轮换；
 *  - 轮换只在本轮正常结束后发生，取消/失败不切换；
 *  - 新会话记录 parentSessionId，交接消息持久化到新会话，父会话记录与消息不被覆盖；
 *  - 轮换后新的对话消息进入新会话（两种聊天模式共用同一 Agent 门面）；
 *  - 超长交接材料被截断，不会造成连续轮换；
 *  - 摘要不再额外调用模型，超预算请求仍由确定性压缩保护。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateMessageProtocol, type AgentEvent, type PolicySettings, type ToolCall } from '@forgex/shared';
import { createProvider, type ModelProvider } from '@forgex/models';
import { ApprovalManager, AuditLogger, WorkspaceGuard, createDefaultPolicySettings } from '@forgex/security';
import { ToolRegistry, createBuiltinTools } from '@forgex/tools';
import { Agent, CONTEXT_ROTATION_THRESHOLD, ContextManager, SessionStore } from '../src/index.js';

/* ------------------------------------------------------------------ */
/* 本地假模型（只做一次请求→一次响应，便于断言模型调用次数）            */
/* ------------------------------------------------------------------ */

interface ModelReply {
  content?: string | null;
  toolCalls?: ToolCall[];
  delayMs?: number;
}

interface FakeModel {
  baseUrl: string;
  requests: Array<{ messages: Array<{ role: string; content: string | null }> }>;
  close: () => Promise<void>;
}

async function startFakeModel(reply: ModelReply | ((index: number) => ModelReply)): Promise<FakeModel> {
  const requests: FakeModel['requests'] = [];
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as FakeModel['requests'][number];
      requests.push(body);
      const current = typeof reply === 'function' ? reply(requests.length - 1) : reply;
      const finish = (): void => {
        if (res.writableEnded || res.destroyed) return;
        const toolCalls = (current.toolCalls ?? []).map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.function.name, arguments: call.function.arguments },
        }));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-rotation',
          object: 'chat.completion',
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: current.content ?? (toolCalls.length > 0 ? null : ''),
              ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
            },
            finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
          }],
          usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
        }));
      };
      if (current.delayMs) setTimeout(finish, current.delayMs);
      else finish();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

/* ------------------------------------------------------------------ */
/* 夹具                                                                */
/* ------------------------------------------------------------------ */

let root: string;
let settings: PolicySettings;
let store: SessionStore;
let fake: FakeModel | null = null;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'forgex-rotation-'));
  await writeFile(join(root, 'a.ts'), 'export const answer = 42;\n', 'utf8');
  settings = createDefaultPolicySettings({ workspaceRoots: [root], mode: 'standard' });
  store = new SessionStore(':memory:');
});

afterEach(async () => {
  await fake?.close();
  fake = null;
  store.close();
  await rm(root, { recursive: true, force: true });
});

function createAgent(options: { baseUrl: string; contextWindow?: number; maxOutputTokens?: number }): {
  agent: Agent;
  events: AgentEvent[];
} {
  const provider: ModelProvider = createProvider({
    baseUrl: options.baseUrl,
    model: 'fake-model',
    // 默认窗口要能容纳系统提示词 + 工具声明，否则请求会直接溢出预算
    contextWindow: options.contextWindow ?? 32768,
    maxOutputTokens: options.maxOutputTokens ?? 1024,
    temperature: 0,
    timeoutMs: 5000,
    maxRetries: 0,
    stream: false,
  });
  const agent = new Agent({
    provider,
    registry: new ToolRegistry(createBuiltinTools()),
    settings,
    workspace: new WorkspaceGuard({
      roots: settings.workspaceRoots,
      writableRoots: settings.writableRoots,
      protectedPaths: settings.protectedPaths,
    }),
    approvals: new ApprovalManager({ handler: () => false, timeoutMs: 200 }),
    audit: new AuditLogger({ sinks: [store] }),
    store,
    cwd: root,
  });
  const events: AgentEvent[] = [];
  agent.events.on((event) => events.push(event));
  return { agent, events };
}

/** 生成足够大的用户输入，使压缩前占用超过 90% 阈值 */
function hugeInput(chars = 6000): string {
  return `请分析以下日志：${'错误日志片段'.repeat(Math.ceil(chars / 6))}`;
}

/* ------------------------------------------------------------------ */
/* ContextManager：阈值与交接材料                                      */
/* ------------------------------------------------------------------ */

describe('会话轮换阈值', () => {
  it('阈值固定为 0.9，阈值以下不触发', () => {
    const manager = new ContextManager({ systemPrompt: 'system', contextWindow: 2000, maxOutputTokens: 256 });
    manager.append({ role: 'user', content: '一个小问题' });
    manager.append({ role: 'assistant', content: '一个小回答' });
    manager.build();

    expect(CONTEXT_ROTATION_THRESHOLD).toBe(0.9);
    expect(manager.rotationUsageRatio()).toBeLessThan(0.9);
    expect(manager.shouldRotate()).toBe(false);
  });

  it('达到 90% 时触发', () => {
    const manager = new ContextManager({ systemPrompt: 'system', contextWindow: 2000, maxOutputTokens: 256 });
    // 1800 token 的消息 / 2000 token 窗口 = 90%
    manager.append({ role: 'user', content: 'x'.repeat(7200) });

    expect(manager.usageRatio()).toBeGreaterThanOrEqual(0.9);

    // 确定性压缩会把当前值压回预算内，但峰值仍达到阈值 → 触发轮换
    manager.build();
    expect(manager.peakUsageRatio).toBeGreaterThanOrEqual(0.9);
    expect(manager.shouldRotate()).toBe(true);
  });

  it('压缩后当前值下降，但峰值仍触发轮换判据', () => {
    const manager = new ContextManager({
      systemPrompt: 'system',
      contextWindow: 2000,
      maxOutputTokens: 256,
      safetyMarginTokens: 0,
    });
    for (let i = 0; i < 6; i += 1) {
      manager.append({ role: 'user', content: `第 ${i} 轮：${'内容'.repeat(300)}` });
      manager.append({ role: 'assistant', content: '好的' });
    }
    const built = manager.build();

    expect(built.compressed).toBe(true);
    expect(manager.usageRatio()).toBeLessThanOrEqual(1);
    expect(manager.peakUsageRatio).toBeGreaterThan(manager.usageRatio());
    expect(manager.shouldRotate()).toBe(true);
  });

  it('交接材料由本地规则生成、带上父会话并受 token 上限约束', () => {
    const manager = new ContextManager({ systemPrompt: 'system', contextWindow: 8192, maxOutputTokens: 1024 });
    for (let i = 0; i < 40; i += 1) {
      manager.append({ role: 'user', content: `任务 ${i}：${'细节'.repeat(200)}` });
      manager.append({ role: 'assistant', content: `结论 ${i}` });
      manager.append({ role: 'tool', tool_call_id: `c_${i}`, name: 'read_logs', content: '日志' });
    }

    const brief = manager.handoffBrief({ parentSessionId: 's_parent', maxTokens: 400 });
    expect(brief.text).toContain('[会话交接材料]');
    expect(brief.text).toContain('父会话：s_parent');
    expect(brief.text).toContain('未调用模型');
    expect(brief.truncated).toBe(true);
    expect(brief.estimatedTokens).toBeLessThanOrEqual(420);
    expect(brief.messageCount).toBe(120);
  });
});

/* ------------------------------------------------------------------ */
/* Agent：端到端轮换                                                   */
/* ------------------------------------------------------------------ */

describe('会话轮换（Agent）', () => {
  it('本轮正常结束且上下文达到 90% 时轮换，并给出新会话 ID', async () => {
    fake = await startFakeModel({ content: '分析完成' });
    const { agent, events } = createAgent({ baseUrl: fake.baseUrl });
    const fromSessionId = agent.sessionId;

    const result = await agent.run(hugeInput(30000));

    expect(result.reason).toBe('completed');
    expect(result.rotation).toBeDefined();
    expect(result.rotation!.fromSessionId).toBe(fromSessionId);
    expect(result.rotation!.toSessionId).not.toBe(fromSessionId);
    expect(result.rotation!.threshold).toBe(0.9);
    expect(result.rotation!.usageRatio).toBeGreaterThanOrEqual(0.9);
    // Agent 对外暴露的会话 id 已切到新会话
    expect(agent.sessionId).toBe(result.rotation!.toSessionId);

    const rotated = events.find((event) => event.type === 'session:rotated');
    expect(rotated).toBeDefined();
    expect(rotated).toMatchObject({
      fromSessionId,
      toSessionId: result.rotation!.toSessionId,
      threshold: 0.9,
    });
  });

  it('新会话记录父会话 ID，交接消息持久化，父会话消息不被删除或覆盖', async () => {
    fake = await startFakeModel({ content: '分析完成' });
    const { agent } = createAgent({ baseUrl: fake.baseUrl });
    const fromSessionId = agent.sessionId;

    await agent.run(hugeInput(30000));
    const toSessionId = agent.sessionId;
    expect(toSessionId).not.toBe(fromSessionId);

    const parentSession = store.getSession(fromSessionId);
    const childSession = store.getSession(toSessionId);
    expect(parentSession).not.toBeNull();
    expect(childSession?.parentSessionId).toBe(fromSessionId);
    expect(parentSession?.status).toBe('active');

    // 父会话消息仍完整保留，且协议合法
    const parentMessages = store.getMessages(fromSessionId);
    expect(parentMessages.length).toBeGreaterThanOrEqual(2);
    expect(parentMessages[0]!.role).toBe('user');
    expect(validateMessageProtocol(parentMessages)).toEqual([]);

    // 新会话首条消息就是交接材料
    const childMessages = store.getMessages(toSessionId);
    expect(childMessages).toHaveLength(1);
    expect(childMessages[0]!.role).toBe('user');
    expect(childMessages[0]!.content).toContain('[会话交接材料]');
    expect(childMessages[0]!.content).toContain(fromSessionId);

    // 轮换事件只追加
    const rotations = store.getRotations(fromSessionId);
    expect(rotations).toHaveLength(1);
    expect(rotations[0]).toMatchObject({ parentSessionId: fromSessionId, sessionId: toSessionId, reason: 'context_threshold' });
  });

  it('阈值以下不轮换', async () => {
    fake = await startFakeModel({ content: '收到' });
    const { agent, events } = createAgent({ baseUrl: fake.baseUrl });
    const before = agent.sessionId;

    const result = await agent.run('你好，简单问题');

    expect(result.reason).toBe('completed');
    expect(result.rotation).toBeUndefined();
    expect(agent.sessionId).toBe(before);
    expect(events.some((event) => event.type === 'session:rotated')).toBe(false);
    expect(store.getRotations()).toHaveLength(0);
  });

  it('取消的轮次不轮换', async () => {
    fake = await startFakeModel({ content: '很慢的回答', delayMs: 2000 });
    const { agent, events } = createAgent({ baseUrl: fake.baseUrl });
    const before = agent.sessionId;
    const controller = new AbortController();

    const running = agent.run(hugeInput(), { signal: controller.signal });
    await vi.waitFor(() => expect(fake?.requests).toHaveLength(1));
    controller.abort();
    const result = await running;

    expect(result.reason).toBe('aborted');
    expect(result.rotation).toBeUndefined();
    expect(agent.sessionId).toBe(before);
    expect(events.some((event) => event.type === 'session:rotated')).toBe(false);
  });

  it('轮换后新消息进入新会话（纯文本与 TUI 两种模式共用同一门面）', async () => {
    fake = await startFakeModel({ content: '分析完成' });
    const { agent } = createAgent({ baseUrl: fake.baseUrl });
    const fromSessionId = agent.sessionId;
    await agent.run(hugeInput(30000));
    const toSessionId = agent.sessionId;
    const parentCountBefore = store.getMessages(fromSessionId).length;

    // 两种聊天模式（plain / Ink TUI）都通过 Agent.run 驱动，这里分别模拟各一轮
    await agent.run('纯文本模式下的后续指令');
    await agent.run('TUI 模式下的后续指令');

    const childMessages = store.getMessages(toSessionId);
    const childUsers = childMessages.filter((message) => message.role === 'user').map((message) => message.content ?? '');
    expect(childUsers[0]).toContain('[会话交接材料]');
    expect(childUsers.some((text) => text.includes('纯文本模式下的后续指令'))).toBe(true);
    expect(childUsers.some((text) => text.includes('TUI 模式下的后续指令'))).toBe(true);

    // 父会话没有新增消息，也没有被覆盖
    expect(store.getMessages(fromSessionId)).toHaveLength(parentCountBefore);
    expect(agent.sessionId).toBe(toSessionId);
  });

  it('超长交接材料被截断，不会造成连续轮换', async () => {
    fake = await startFakeModel({ content: '分析完成' });
    const { agent, events } = createAgent({ baseUrl: fake.baseUrl });

    // 反复累积超长历史，让交接材料必然命中上限
    for (let i = 0; i < 3; i += 1) {
      const round = await agent.run(hugeInput(30000));
      expect(round.reason).toBe('completed');
    }

    const status = agent.rotationStatus();
    expect(status.lastRotation).not.toBeNull();
    // 轮换后的新会话必须回到阈值以下，且不会立刻再次轮换
    expect(status.shouldRotate).toBe(false);
    expect(status.usageRatio).toBeLessThan(0.9);

    const handoff = store.getMessages(agent.sessionId)[0]!.content ?? '';
    expect(handoff.length).toBeLessThan(8000);

    const rotationCount = events.filter((event) => event.type === 'session:rotated').length;
    const result = await agent.run('轮换后的新问题');
    expect(result.reason).toBe('completed');
    expect(result.rotation).toBeUndefined();
    expect(events.filter((event) => event.type === 'session:rotated')).toHaveLength(rotationCount);
  });

  it('轮换状态接口暴露会话 ID、占用比例与阈值', () => {
    const manager = new ContextManager({ systemPrompt: 'system', contextWindow: 4096, maxOutputTokens: 1024 });
    manager.append({ role: 'user', content: 'x'.repeat(20000) });
    manager.build();
    expect(manager.rotationUsageRatio()).toBeGreaterThanOrEqual(0.9);
    expect(manager.windowTokens).toBe(4096);
  });
});

/* ------------------------------------------------------------------ */
/* 压缩：不再额外调用模型，超预算仍被确定性压缩保护                     */
/* ------------------------------------------------------------------ */

describe('摘要压缩不再调用模型', () => {
  it('超预算请求由确定性压缩兜底，模型调用次数不增加', async () => {
    fake = await startFakeModel({ content: '分析完成' });
    // 内置工具 schema 约 3556 token，窗口太小预算装不下 schema 会直接 CONTEXT_OVERFLOW；
    // 16384 窗口足以容纳 schema，同时超长输入仍会触发确定性压缩。
    const { agent, events } = createAgent({ baseUrl: fake.baseUrl, contextWindow: 16384, maxOutputTokens: 1024 });

    const result = await agent.run(hugeInput(30000));

    expect(result.reason).toBe('completed');
    // 只有正常的模型请求，没有额外的摘要请求
    expect(fake.requests).toHaveLength(result.iterations);
    expect(events.some((event) => event.type === 'notice' && event.message.includes('确定性压缩'))).toBe(true);
    // 确定性压缩后请求没有溢出
    expect(result.error).toBeUndefined();
  });
});
