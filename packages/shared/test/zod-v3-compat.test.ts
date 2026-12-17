import { describe, expect, it } from 'vitest';
import { z } from 'zod/v3';

describe('Zod v3 compatibility bounds', () => {
  it('rejects oversized bounded arrays before validating their items', () => {
    let checked = 0;
    const item = z.string().superRefine(() => { checked += 1; });

    const maxResult = z.array(item).max(1).safeParse(['first', 'second']);
    expect(maxResult.success).toBe(false);
    expect(checked).toBe(0);
    if (!maxResult.success) expect(maxResult.error.issues[0]?.code).toBe('too_big');

    const exactResult = z.array(item).length(1).safeParse(['first', 'second']);
    expect(exactResult.success).toBe(false);
    expect(checked).toBe(0);
    if (!exactResult.success) expect(exactResult.error.issues[0]?.code).toBe('too_big');
  });
});
