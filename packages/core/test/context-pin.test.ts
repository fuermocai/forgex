/**
 * 上下文压缩的 pin 机制（审计项 14·X2）。
 *
 * 目标：早期写下来的显式约束（"不要改测试"、"必须保留 X"）不会因为按新近度
 * 淘汰而先被丢掉；同时 pin 不能把请求顶到 CONTEXT_OVERFLOW——只剩 pin 时仍会收敛。
 */
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '@forgex/shared';
import { ContextManager } from '../src/context/context-manager.js';

function big(tokens: number): string {
  return 'log line: something happened here\n'.repeat(Math.ceil((tokens * 4) / 32));
}

const manager = (overrides: Partial<Parameters<typeof ContextManager.prototype.constructor>[0]> = {}) =>
  new ContextManager({
    systemPrompt: 'sys',
    contextWindow: 2048,
    maxOutputTokens: 256,
    safetyMarginTokens: 0,
    ...overrides,
  });

describe('ContextManager pin 机制', () => {
  it('压缩时先丢未 pin 的旧轮次，约束消息留在上下文里', () => {
    const ctx = manager();
    ctx.append({ role: 'user', content: 'first task' });
    ctx.append({ role: 'assistant', content: big(1200) });
    ctx.append({ role: 'user', content: '不要修改测试文件，也不要改 package.json' });
    ctx.append({ role: 'assistant', content: big(1200) });
    ctx.append({ role: 'user', content: 'next step' });

    const result = ctx.build();
    expect(result.compressed).toBe(true);
    expect(result.pinned).toBe(1);
    expect(result.withinBudget).toBe(true);
    // 约束仍在
    expect(result.messages.some((m) => m.content?.includes('不要修改测试文件'))).toBe(true);
    // 最早的普通任务轮次被丢掉了
    expect(result.messages.some((m) => m.content === 'first task')).toBe(false);
  });

  it('constraint markers 识别英文约束', () => {
    const ctx = manager();
    ctx.append({ role: 'user', content: 'Please never touch src/legacy.ts' });
    const result = ctx.build();
    expect(result.pinned).toBe(1);
  });

  it('只剩 pin 消息且仍超预算时，最后仍会收敛到预算内', () => {
    const ctx = manager({ contextWindow: 1024, maxOutputTokens: 256 });
    const huge = `必须完整保留这段说明：${big(1400)}`;
    ctx.append({ role: 'user', content: huge });

    const result = ctx.build();
    expect(result.withinBudget).toBe(true);
    expect(result.compressed).toBe(true);
    // 收敛后仍保留 pin 身份（内容被压缩但消息还在）
    expect(result.pinned).toBe(1);
  });

  it('自定义 isPinned 可以接管判定', () => {
    const ctx = manager({ isPinned: (message: ChatMessage) => message.content?.startsWith('KEEP:') === true });
    ctx.append({ role: 'user', content: 'KEEP: 只改 a.ts' });
    ctx.append({ role: 'user', content: '随便聊聊' });
    const result = ctx.build();
    expect(result.pinned).toBe(1);
  });
});
