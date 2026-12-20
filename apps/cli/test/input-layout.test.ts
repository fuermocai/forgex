import { describe, expect, it } from 'vitest';
import { layoutComposerInput } from '../src/ui/input-layout.js';

describe('layoutComposerInput', () => {
  it('wraps CJK text by terminal cells', () => {
    expect(layoutComposerInput('你好abc', 5, 4).lines.map((line) => line.text)).toEqual(['你好', 'abc']);
  });

  it('places the cursor at the next visual row on a wrap boundary', () => {
    const layout = layoutComposerInput('abcd', 2, 2);
    expect(layout.lines.map((line) => [line.text, line.cursorCol])).toEqual([['ab', 2], ['cd', 0]]);
    expect(layout.cursorRow).toBe(1);
  });

  it('preserves empty logical lines and the trailing empty line', () => {
    expect(layoutComposerInput('a\n\n', 3, 8).lines.map((line) => line.text)).toEqual(['a', '', '']);
  });

  it('keeps the cursor row available for the renderer vertical window', () => {
    const layout = layoutComposerInput('a\nb\nc\nd\ne\nf', 10, 8);
    const maxRows = 3;
    const first = Math.max(0, Math.min(layout.cursorRow - maxRows + 1, layout.lines.length - maxRows));
    expect(layout.lines.slice(first, first + maxRows).map((line) => line.text)).toEqual(['d', 'e', 'f']);
  });
});
