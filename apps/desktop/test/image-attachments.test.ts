import { describe, expect, it } from 'vitest';
import {
  MAX_IMAGES_PER_MESSAGE,
  detectImageMimeType,
  parseSendMessageInput,
} from '../src/main/image-attachments.js';

const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const jpegBytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const pngData = Buffer.from(pngBytes).toString('base64');
const jpegData = Buffer.from(jpegBytes).toString('base64');

describe('desktop 图片附件校验', () => {
  it('识别 PNG/JPEG 魔数', () => {
    expect(detectImageMimeType(pngBytes)).toBe('image/png');
    expect(detectImageMimeType(jpegBytes)).toBe('image/jpeg');
    expect(detectImageMimeType(Uint8Array.from([1, 2, 3, 4]))).toBeNull();
  });

  it('兼容旧的纯字符串入参', () => {
    expect(parseSendMessageInput('hello')).toEqual({ text: 'hello', images: [] });
  });

  it('接受合法图片并按魔数归一化 MIME', () => {
    const parsed = parseSendMessageInput({
      text: '看图',
      images: [{ type: 'image', mimeType: 'image/jpeg', data: pngData, width: 10, height: 20, name: 'a.png' }],
    });
    expect(parsed.text).toBe('看图');
    expect(parsed.images).toEqual([
      { type: 'image', mimeType: 'image/png', data: pngData, name: 'a.png', width: 10, height: 20 },
    ]);
  });

  it('允许只有图片没有文字', () => {
    const parsed = parseSendMessageInput({ text: '', images: [{ type: 'image', mimeType: 'image/png', data: pngData }] });
    expect(parsed.images).toHaveLength(1);
    expect(parseSendMessageInput({ text: '  ', images: [{ type: 'image', mimeType: 'image/png', data: jpegData }] }))
      .toMatchObject({ text: '  ', images: [{ mimeType: 'image/jpeg' }] });
  });

  it('拒绝空消息、超张数、非法 base64 与不支持的声明类型', () => {
    expect(() => parseSendMessageInput({ text: '   ' })).toThrow('消息不能为空');
    expect(() => parseSendMessageInput({
      text: 'x',
      images: Array.from({ length: MAX_IMAGES_PER_MESSAGE + 1 }, () => ({ mimeType: 'image/png', data: pngData })),
    })).toThrow(`每轮最多发送 ${MAX_IMAGES_PER_MESSAGE} 张图片`);
    expect(() => parseSendMessageInput({
      text: 'x',
      images: [{ mimeType: 'image/png', data: 'not base64!' }],
    })).toThrow('不是有效的 base64');
    expect(() => parseSendMessageInput({
      text: 'x',
      images: [{ mimeType: 'image/svg+xml', data: pngData }],
    })).toThrow('类型不受支持');
    expect(() => parseSendMessageInput({
      text: 'x',
      images: [{ mimeType: 'image/png', data: `data:image/png;base64,${pngData}` }],
    })).toThrow('不是有效的 base64');
  });
});
