import { describe, expect, it } from 'vitest';
import { appendStreamingPreview, renderStreamingPreview, formatTokens, truncateMiddle, describeToolInput } from '../src/ui/display-format.js';
import { moveCursorVertically } from '../src/ui/composer-view.js';

describe('TUI extracted display helpers', () => {
  it('keeps a bounded tail when rendering streaming output', () => {
    expect(renderStreamingPreview('first\nsecond\nthird', 2, 80)).toBe('… second\nthird');
    expect(appendStreamingPreview('first\nsecond', '\nthird', 2, 80)).toBe('… second\nthird');
    expect(renderStreamingPreview('abcdef', 2, 4)).toBe('…def');
  });
  it('formats token counts and truncates the middle of long labels', () => {
    expect(formatTokens(1500)).toBe('1.5k');
    expect(formatTokens(1500000)).toBe('1.5M');
    expect(formatTokens(Number.NaN)).toBe('0');
    expect(truncateMiddle('abcdefghij', 5)).toBe('ab…ij');
    expect(describeToolInput(null)).toBe('');
  });
  it('moves the cursor between logical lines and clamps short lines', () => {
    expect(moveCursorVertically('abc\nx\nxyz', 2, 1)).toBe(5);
    expect(moveCursorVertically('abc\nx\nxyz', 5, -1)).toBe(1);
  });
});
