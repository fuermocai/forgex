import { describe, expect, it } from 'vitest';
import {
  createUnifiedDiff,
  createWritePreview,
  diffStat,
  estimateMessagesTokens,
  estimateTokens,
  truncateUtf8,
  validateMessageProtocol,
  type ChatMessage,
} from '../src/index.js';

describe('tokens', () => {
  it('中文按字估算，英文按 4 字符估算', () => {
    expect(estimateTokens('你好世界')).toBe(4);
    expect(estimateTokens('abcdefgh')).toBe(2);
  });

  it('消息估算包含协议开销', () => {
    const msgs = [
      { role: 'system', content: 'hi' },
      { role: 'user', content: 'hello' },
    ];
    expect(estimateMessagesTokens(msgs)).toBeGreaterThan(8);
  });
});

describe('text', () => {
  it('按 UTF-8 字节截断不会切坏中文', () => {
    const text = '中'.repeat(1000);
    const { text: out, truncated } = truncateUtf8(text, 100);
    expect(truncated).toBe(true);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(200);
    // 不应出现 Unicode 替换字符
    expect(out).not.toContain('\uFFFD');
  });

  it('未超限时原样返回', () => {
    expect(truncateUtf8('abc', 10)).toEqual({ text: 'abc', truncated: false });
  });
});

describe('diff', () => {
  it('keeps old and new line numbers across separate changes', () => {
    const before = 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\n';
    const after = before.replace('b\n', 'B\nextra\n').replace('j\n', '');
    const { preview } = createUnifiedDiff(before, after, 'demo.ts');
    expect(preview).toMatchObject({ path: 'demo.ts', added: 2, removed: 2, truncated: false });
    expect(preview?.lines).toContainEqual({ kind: 'del', oldLine: 2, text: 'b' });
    expect(preview?.lines).toContainEqual({ kind: 'add', newLine: 3, text: 'extra' });
    expect(preview?.lines).toContainEqual({ kind: 'equal', oldLine: 3, newLine: 4, text: 'c' });
    expect(preview?.lines).toContainEqual({ kind: 'del', oldLine: 10, text: 'j' });
    expect(preview?.lines.some((line) => line.gapBefore)).toBe(true);
    expect(createUnifiedDiff(before, before).preview).toBeUndefined();
  });

  it('bounds and redacts the display copy without changing the actual patch', () => {
    const content = 'password = hunter2\n"apiKey": "abcdefg123"\n\x1b[31mred\u202e\n' + '字'.repeat(800) + '\nrow\n'.repeat(100);
    const { preview, patch } = createUnifiedDiff('', content, 'demo.ts');
    expect(patch).toContain('hunter2');
    expect(preview?.truncated).toBe(true);
    expect(preview?.lines.length).toBeLessThanOrEqual(40);
    expect(preview?.lines.every((line) => line.text.length <= 241)).toBe(true);
    expect(JSON.stringify(preview)).not.toMatch(/hunter2|abcdefg123|\\u001b|\u202e/);
  });

  it('keeps both sides of a large replacement and the full patch for the tool', () => {
    const { preview, patch } = createUnifiedDiff('old\n'.repeat(75), 'new\n'.repeat(85));
    expect(preview).toMatchObject({ added: 85, removed: 75, truncated: true });
    expect(preview?.lines).toHaveLength(40);
    expect(preview?.lines[20]).toMatchObject({ kind: 'add', newLine: 1, gapBefore: true });
    expect(patch).toContain('@@ -1,75 +1,85 @@');
    expect(patch.split('\n')).toHaveLength(163);
  });

  it('omits sensitive files and masks credentials before clipping the code', () => {
    expect(createWritePreview('', 'KEY=abc', '.env.local')).toBeUndefined();
    expect(createUnifiedDiff('-----BEGIN OPENSSH PRIVATE KEY-----\nvalue', 'new').preview).toBeUndefined();
    const preview = createWritePreview('', '"apiKey": "' + 'secret value'.repeat(80) + '"\r\n\x1b[32mok\x1b[0m\r\n', 'a.ts');
    expect(preview?.lines.map((line) => line.text)).toEqual(['"apiKey": "***"…', 'ok']);
    expect(createWritePreview('x', '\n'.repeat(100_000), 'generated.txt')).toBeUndefined();
  });

  it('统计新增删除行', () => {
    const stat = diffStat('a\nb\nc\n', 'a\nB\nc\nd\n');
    expect(stat.added).toBe(2);
    expect(stat.removed).toBe(1);
  });

  it('生成 unified diff 且包含 hunk 头', () => {
    const { patch, hasChanges } = createUnifiedDiff('line1\nline2\nline3\n', 'line1\nlineX\nline3\n', 'demo.ts');
    expect(hasChanges).toBe(true);
    expect(patch).toContain('--- a/demo.ts');
    expect(patch).toContain('+++ b/demo.ts');
    expect(patch).toContain('@@');
    expect(patch).toContain('-line2');
    expect(patch).toContain('+lineX');
  });

  it('无变更时返回空 patch', () => {
    const { patch, hasChanges } = createUnifiedDiff('same\n', 'same\n');
    expect(hasChanges).toBe(false);
    expect(patch).toBe('');
  });
});

describe('protocol', () => {
  const call = (id: string) => ({
    role: 'assistant' as const,
    content: null,
    tool_calls: [{ id, type: 'function' as const, function: { name: 'read_file', arguments: '{}' } }],
  });

  it('配对完整时合法', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'hi' },
      call('c1'),
      { role: 'tool', tool_call_id: 'c1', name: 'read_file', content: 'ok' },
    ];
    expect(validateMessageProtocol(messages)).toEqual([]);
  });

  it('缺少 tool_result 会被发现', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'hi' }, call('c1')];
    const issues = validateMessageProtocol(messages);
    expect(issues[0]?.code).toBe('MISSING_TOOL_RESULT');
  });

  it('孤儿 tool_result 会被发现', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'hi' },
      { role: 'tool', tool_call_id: 'nope', content: 'x' },
    ];
    expect(validateMessageProtocol(messages)[0]?.code).toBe('ORPHAN_TOOL_RESULT');
  });

  it('同一消息内重复 tool_call_id 会被发现', () => {
    const message: ChatMessage = {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'dup', type: 'function', function: { name: 'a', arguments: '{}' } },
        { id: 'dup', type: 'function', function: { name: 'b', arguments: '{}' } },
      ],
    };
    const issues = validateMessageProtocol([message]);
    expect(issues.some((i) => i.code === 'DUPLICATE_TOOL_CALL_ID')).toBe(true);
  });
});
