import { describe, expect, it } from 'vitest';
import {
  DEFAULT_IMAGE_TOKENS,
  MAX_IMAGE_TOKENS,
  MIN_IMAGE_TOKENS,
  estimateImageTokens,
  estimateMessagesTokens,
  imageDataUrl,
} from '../src/index.js';

describe('image attachments', () => {
  it('组装 data URL 时保留 MIME 和纯 base64', () => {
    expect(imageDataUrl({ mimeType: 'image/png', data: 'AAAA' })).toBe('data:image/png;base64,AAAA');
  });

  it('按宽高估算图片 token，并限制在上下界内', () => {
    expect(estimateImageTokens({ width: 1000, height: 1000 })).toBe(1334);
    expect(estimateImageTokens({ width: 10, height: 10 })).toBe(MIN_IMAGE_TOKENS);
    expect(estimateImageTokens({ width: 10000, height: 10000 })).toBe(MAX_IMAGE_TOKENS);
    expect(estimateImageTokens({})).toBe(DEFAULT_IMAGE_TOKENS);
  });

  it('消息 token 估算包含图片附件', () => {
    const textOnly = [{ role: 'user', content: '看图' }];
    const withImage = [
      {
        role: 'user',
        content: '看图',
        images: [{ type: 'image' as const, mimeType: 'image/png' as const, data: 'AAAA', width: 100, height: 100 }],
      },
    ];
    expect(estimateMessagesTokens(withImage)).toBe(
      estimateMessagesTokens(textOnly) + estimateImageTokens({ width: 100, height: 100 }),
    );
  });
});
