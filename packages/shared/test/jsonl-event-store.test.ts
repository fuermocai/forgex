/**
 * JsonlEventStore：追加/读取/缓存失效与尾部修复（审计项 13·C3 回归用例）。
 *
 * 13·C3 把"每次 append 后再 stat 一次"改成按写入字节数增量累加。
 * 这里专门验证"省掉 stat 之后缓存失效仍然正确"：外部进程追加、跨实例读取、
 * 崩溃留下的半行尾部，都不能因为尺寸记账方式变化而读到脏缓存。
 */
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JsonlEventStore } from '../src/utils/jsonl-event-store.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'forgex-jsonl-store-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('JsonlEventStore', () => {
  it('连续 append 后 readAll 返回全部事件（增量记尺寸不影响正确性）', () => {
    const store = new JsonlEventStore(join(dir, 'events.jsonl'));
    for (let i = 0; i < 50; i += 1) store.append('step_started', { index: i });

    const events = store.readAll();
    expect(events).toHaveLength(50);
    expect(events[49]?.data.index).toBe(49);

    // 再追加一次：缓存已热，仍要能读到最新一条
    store.append('step_finished', { index: 49 });
    expect(store.readAll()).toHaveLength(51);
  });

  it('外部进程追加后，缓存必须失效（尺寸比对仍有效）', () => {
    const path = join(dir, 'shared.jsonl');
    const store = new JsonlEventStore(path);
    store.append('local', { n: 1 });
    expect(store.readAll()).toHaveLength(1);

    // 模拟另一个进程（另一个 CLI 实例）往同一个日志追加
    const other = new JsonlEventStore(path);
    other.append('external', { n: 2 });

    const reread = store.readAll();
    expect(reread).toHaveLength(2);
    expect(reread[1]?.type).toBe('external');
  });

  it('外部直接写文件（绕过 store）也会被发现', () => {
    const path = join(dir, 'foreign.jsonl');
    const store = new JsonlEventStore(path);
    store.append('local', { n: 1 });
    store.readAll();

    const event = { id: 'x', parentId: null, ts: new Date().toISOString(), type: 'foreign', data: {} };
    appendFileSync(path, `${JSON.stringify(event)}\n`, 'utf8');

    expect(store.readAll().map((e) => e.type)).toEqual(['local', 'foreign']);
  });

  it('崩溃留下的半行尾部：丢弃并截断，后续追加不会把半行变成中间行', () => {
    const path = join(dir, 'tail.jsonl');
    const store = new JsonlEventStore(path);
    store.append('ok', { n: 1 });

    // 模拟写入被中断：只有半个 JSON，没有换行
    appendFileSync(path, '{"id":"broken","parentId":null', 'utf8');

    const events = store.readAll();
    expect(events.map((e) => e.type)).toEqual(['ok']);
    expect(store.lastTailRepair?.droppedBytes).toBeGreaterThan(0);

    // 修复后文件以换行结尾，再 append 也不会造出中间行损坏
    store.append('after_repair', { n: 2 });
    expect(store.readAll().map((e) => e.type)).toEqual(['ok', 'after_repair']);
    const raw = readFileSync(path, 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    expect(raw.split('\n').filter(Boolean)).toHaveLength(2);
  });

  it('整文件损坏（不是尾部）时拒绝读取，不静默忽略', () => {
    const path = join(dir, 'corrupt.jsonl');
    writeFileSync(path, 'not json\nat all\n', 'utf8');
    const store = new JsonlEventStore(path);
    expect(() => store.readAll()).toThrow(/损坏/);
  });
});
