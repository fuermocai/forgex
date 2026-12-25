/**
 * EvidenceStore 单元测试（v0.3.0 Phase 5）。
 *
 * 覆盖：
 *   - put / get 往返一致（含字节数、预览、sessionId）
 *   - makePreview 截断规则
 *   - renderEvidencePlaceholder 输出模型可读引用
 *   - getRef 不读原文、listBySession 按时间升序
 *   - delete / purgeSession / count
 *   - 非法输入抛 EVIDENCE_STORE_ERROR
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import {
  EvidenceStore,
  isEvidenceKind,
  makePreview,
  renderEvidencePlaceholder,
  newEvidenceId,
  PREVIEW_MAX_CHARS,
  EVIDENCE_KINDS,
} from '../src/context/evidence-store.js';

describe('EvidenceKind 守卫', () => {
  it('识别全部合法类别', () => {
    expect(EVIDENCE_KINDS).toHaveLength(5);
    for (const kind of EVIDENCE_KINDS) {
      expect(isEvidenceKind(kind)).toBe(true);
    }
  });

  it('拒绝非法类别', () => {
    expect(isEvidenceKind('secret')).toBe(false);
    expect(isEvidenceKind('')).toBe(false);
    expect(isEvidenceKind(null)).toBe(false);
  });
});

describe('makePreview', () => {
  it('短内容原样返回（去首尾空白）', () => {
    expect(makePreview('  hello  ')).toBe('hello');
  });

  it('超长内容截断并加省略号', () => {
    const long = 'x'.repeat(PREVIEW_MAX_CHARS + 50);
    const preview = makePreview(long);
    expect(preview.length).toBe(PREVIEW_MAX_CHARS + 1); // +1 是 …
    expect(preview.endsWith('…')).toBe(true);
  });
});

describe('newEvidenceId', () => {
  it('带 ev_ 前缀且唯一', () => {
    const a = newEvidenceId();
    const b = newEvidenceId();
    expect(a.startsWith('ev_')).toBe(true);
    expect(a).not.toBe(b);
  });
});

describe('renderEvidencePlaceholder', () => {
  it('包含 id、kind、字节数与预览', () => {
    const text = renderEvidencePlaceholder({
      id: 'ev_123',
      kind: 'tool_output',
      byteLen: 12345,
      preview: '前几行日志',
      createdAt: '2026-10-23T00:00:00.000Z',
    });
    expect(text).toContain('evidence_id=ev_123');
    expect(text).toContain('kind=tool_output');
    expect(text).toContain('12345');
    expect(text).toContain('前几行日志');
  });
});

describe('EvidenceStore', () => {
  let store: EvidenceStore;

  beforeEach(() => {
    store = new EvidenceStore(':memory:');
  });

  afterEach(() => {
    store.close();
  });

  it('put 后可 get 完整记录', () => {
    const ref = store.put({
      kind: 'tool_output',
      content: 'a'.repeat(5000),
      sessionId: 'sess-1',
    });
    expect(ref.id.startsWith('ev_')).toBe(true);
    expect(ref.byteLen).toBe(5000);
    expect(ref.preview.length).toBeLessThanOrEqual(PREVIEW_MAX_CHARS + 1);
    expect(ref.sessionId).toBe('sess-1');

    const record = store.get(ref.id)!;
    expect(record.content).toBe('a'.repeat(5000));
    expect(record.kind).toBe('tool_output');
    expect(record.sessionId).toBe('sess-1');
  });

  it('中文内容字节数按 UTF-8 计', () => {
    const ref = store.put({ kind: 'log_excerpt', content: '汉字' });
    expect(ref.byteLen).toBe(6);
  });

  it('get 未命中返回 null', () => {
    expect(store.get('ev_ghost')).toBeNull();
  });

  it('空内容与非法类别被拒绝', () => {
    for (const bad of [
      () => store.put({ kind: 'tool_output', content: '' }),
      () => store.put({ kind: 'bad_kind' as never, content: 'x' }),
    ]) {
      let code = '';
      try {
        bad();
      } catch (err) {
        code = (err as { code?: string }).code ?? '';
      }
      expect(code).toBe('EVIDENCE_STORE_ERROR');
    }
  });

  it('getRef 返回引用且不含原文', () => {
    const ref = store.put({ kind: 'diff', content: 'x'.repeat(10000), sessionId: 's' });
    const loaded = store.getRef(ref.id)!;
    expect(loaded.id).toBe(ref.id);
    expect(loaded.byteLen).toBe(10000);
    expect('content' in loaded).toBe(false);
  });

  it('listBySession 按创建时间升序', () => {
    const r1 = store.put({ kind: 'other', content: 'first', sessionId: 's1' });
    const r2 = store.put({ kind: 'other', content: 'second', sessionId: 's1' });
    store.put({ kind: 'other', content: 'other session', sessionId: 's2' });

    const list = store.listBySession('s1');
    expect(list.map((r) => r.id)).toEqual([r1.id, r2.id]);
    expect(list.every((r) => r.sessionId === 's1')).toBe(true);
  });

  it('delete 删除单条，重复删除返回 false', () => {
    const ref = store.put({ kind: 'other', content: 'x' });
    expect(store.delete(ref.id)).toBe(true);
    expect(store.delete(ref.id)).toBe(false);
    expect(store.get(ref.id)).toBeNull();
  });

  it('purgeSession 只清理指定 session', () => {
    store.put({ kind: 'other', content: 'a', sessionId: 's1' });
    store.put({ kind: 'other', content: 'b', sessionId: 's1' });
    store.put({ kind: 'other', content: 'c', sessionId: 's2' });
    store.put({ kind: 'other', content: 'no session' });

    expect(store.purgeSession('s1')).toBe(2);
    expect(store.count('s1')).toBe(0);
    expect(store.count()).toBe(2);
  });

  it('count 支持全量与按 session', () => {
    expect(store.count()).toBe(0);
    store.put({ kind: 'other', content: 'a', sessionId: 's1' });
    store.put({ kind: 'other', content: 'b' });
    expect(store.count()).toBe(2);
    expect(store.count('s1')).toBe(1);
    expect(store.count('nope')).toBe(0);
  });
});

describe('保留策略与引用计数（14·X4）', () => {
  const put = (instance: EvidenceStore, content: string, sessionId?: string) =>
    instance.put({ kind: 'tool_output', content, ...(sessionId ? { sessionId } : {}) });

  it('超过条数上限时从最旧开始淘汰，保留最新记录', () => {
    const capped = new EvidenceStore(':memory:', { maxRecords: 2 });
    const first = put(capped, 'first');
    const second = put(capped, 'second');
    const third = put(capped, 'third');
    const result = capped.prune();

    expect(result.deleted).toBe(1);
    expect(capped.get(first.id)).toBeNull();
    expect(capped.get(second.id)).not.toBeNull();
    expect(capped.get(third.id)).not.toBeNull();
    expect(capped.stats().records).toBe(2);
    capped.close();
  });

  it('超过字节上限时自动淘汰，freedBytes 与实际删除一致', () => {
    const capped = new EvidenceStore(':memory:', { maxBytes: 20 });
    const first = put(capped, 'a'.repeat(10));
    const second = put(capped, 'b'.repeat(10));
    const third = put(capped, 'c'.repeat(10));
    // put 时已超过字节上限，自动淘汰最旧的一条
    expect(capped.get(first.id)).toBeNull();
    expect(capped.get(second.id)).not.toBeNull();
    expect(capped.get(third.id)).not.toBeNull();
    expect(capped.stats().bytes).toBe(20);

    const result = capped.prune();
    expect(result.deleted).toBe(0);
    expect(result.remainingBytes).toBe(20);
    capped.close();
  });

  it('仍在被引用的证据不会被 prune 清除，delete 默认拒绝', () => {
    const capped = new EvidenceStore(':memory:', { maxRecords: 1 });
    const first = put(capped, 'a'.repeat(10));
    expect(capped.retain(first.id)).toBe(true);
    expect(capped.retainCount(first.id)).toBe(1);
    put(capped, 'b'.repeat(10));

    const result = capped.prune();
    expect(result.skippedRetained).toBe(1);
    expect(capped.get(first.id)).not.toBeNull();

    expect(() => capped.delete(first.id)).toThrowError(/仍被引用/);
    expect(capped.delete(first.id, { force: true })).toBe(true);
    expect(capped.get(first.id)).toBeNull();
    capped.close();
  });

  it('release 后计数归零即可正常删除，且不会出现负数', () => {
    const capped = new EvidenceStore(':memory:');
    const ref = put(capped, 'x');
    capped.retain(ref.id, 2);
    expect(capped.retainCount(ref.id)).toBe(2);
    capped.release(ref.id, 5);
    expect(capped.retainCount(ref.id)).toBe(0);
    capped.release(ref.id, 1);
    expect(capped.retainCount(ref.id)).toBe(0);
    expect(capped.delete(ref.id)).toBe(true);
    capped.close();
  });

  it('受保护会话的证据在 prune 时跳过', () => {
    // 条数上限只靠显式 prune 触发（字节上限才有 put 时自动淘汰），便于观察跳过行为
    const capped = new EvidenceStore(':memory:', { maxRecords: 1 });
    const live = put(capped, 'live', 'sess-active');
    capped.protectSession('sess-active');
    const ended = put(capped, 'ended', 'sess-ended');

    const result = capped.prune();
    expect(result.skippedProtected).toBe(1);
    expect(result.deleted).toBe(1);
    expect(capped.get(live.id)).not.toBeNull();
    expect(capped.get(ended.id)).toBeNull();

    // 会话结束、解除保护后，再超限就会被淘汰
    capped.unprotectSession('sess-active');
    put(capped, 'next', 'sess-next');
    capped.prune();
    expect(capped.get(live.id)).toBeNull();
    capped.close();
  });

  it('retentionMs 按时间淘汰过期证据', () => {
    const capped = new EvidenceStore(':memory:', { retentionMs: 60_000 });
    const ref = put(capped, 'old');
    expect(capped.prune().deleted).toBe(0);
    expect(capped.prune(Date.now() + 120_000).deleted).toBe(1);
    expect(capped.get(ref.id)).toBeNull();
    capped.close();
  });
});
