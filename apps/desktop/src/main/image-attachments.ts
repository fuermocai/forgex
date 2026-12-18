/**
 * 桌面端图片附件校验与归一化（主进程边界）。
 *
 * 渲染端已经做过缩放与转码，但 IPC 入参不可信：
 *  - 只接受白名单 MIME，并通过文件头魔数确认真实类型（不信任声明的 mimeType）；
 *  - 限制每轮张数、单张大小与总大小，避免会话记录与模型请求被撑爆；
 *  - base64 必须是无 data: 前缀的纯数据。
 */
import type { ChatImageAttachment, ImageMimeType } from '../../../../packages/shared/src/types/index.js';
import { isImageMimeType } from '../../../../packages/shared/src/utils/image.js';

export const MAX_IMAGES_PER_MESSAGE = 4;
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_MESSAGE_CHARS = 100_000;

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** 识别图片真实类型；无法识别返回 null */
export function detectImageMimeType(bytes: Uint8Array): ImageMimeType | null {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return 'image/gif';
  }
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp';
  }
  return null;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 100_000 ? value : undefined;
}

/** 校验并归一化单张图片附件，返回新的对象（不保留调用方引用） */
export function parseImageAttachment(raw: unknown, index: number): { attachment: ChatImageAttachment; bytes: number } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`第 ${index + 1} 张图片格式无效`);
  }
  const record = raw as Record<string, unknown>;
  if (!isImageMimeType(record.mimeType)) {
    throw new Error(`第 ${index + 1} 张图片类型不受支持（仅支持 PNG / JPEG / WebP / GIF）`);
  }
  if (typeof record.data !== 'string' || record.data.length === 0) {
    throw new Error(`第 ${index + 1} 张图片数据为空`);
  }
  // 先按 base64 编码长度做上限检查，避免对超大字符串跑正则
  if (record.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4) {
    throw new Error(`第 ${index + 1} 张图片超过 ${Math.floor(MAX_IMAGE_BYTES / 1024 / 1024)}MB 限制`);
  }
  if (record.data.startsWith('data:') || !BASE64_PATTERN.test(record.data)) {
    throw new Error(`第 ${index + 1} 张图片数据不是有效的 base64`);
  }
  const buffer = Buffer.from(record.data, 'base64');
  if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) {
    throw new Error(`第 ${index + 1} 张图片超过 ${Math.floor(MAX_IMAGE_BYTES / 1024 / 1024)}MB 限制`);
  }
  const detected = detectImageMimeType(buffer);
  if (!detected) {
    throw new Error(`第 ${index + 1} 张图片内容无法识别为受支持的图片格式`);
  }
  const width = positiveInt(record.width);
  const height = positiveInt(record.height);
  const name = typeof record.name === 'string' && record.name.trim()
    ? record.name.trim().slice(0, 120)
    : undefined;
  const attachment: ChatImageAttachment = {
    type: 'image',
    mimeType: detected,
    data: record.data,
    ...(name ? { name } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
  return { attachment, bytes: buffer.length };
}

export interface ParsedSendMessage {
  text: string;
  images: ChatImageAttachment[];
}

/** 解析并校验 sendMessage 入参：兼容旧的纯字符串调用，也支持 { text, images } */
export function parseSendMessageInput(input: unknown): ParsedSendMessage {
  if (typeof input === 'string') {
    if (input.length > MAX_MESSAGE_CHARS) throw new Error('消息超出长度限制');
    return { text: input, images: [] };
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('消息格式无效');
  }
  const record = input as Record<string, unknown>;
  if (typeof record.text !== 'string') throw new Error('消息格式无效');
  if (record.text.length > MAX_MESSAGE_CHARS) throw new Error('消息超出长度限制');
  const rawImages = record.images;
  if (rawImages !== undefined && !Array.isArray(rawImages)) throw new Error('图片附件格式无效');
  const list = (rawImages ?? []) as unknown[];
  if (list.length > MAX_IMAGES_PER_MESSAGE) {
    throw new Error(`每轮最多发送 ${MAX_IMAGES_PER_MESSAGE} 张图片`);
  }
  const images: ChatImageAttachment[] = [];
  let totalBytes = 0;
  list.forEach((item, index) => {
    const parsed = parseImageAttachment(item, index);
    totalBytes += parsed.bytes;
    if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
      throw new Error(`本轮图片总大小超过 ${Math.floor(MAX_TOTAL_IMAGE_BYTES / 1024 / 1024)}MB 限制`);
    }
    images.push(parsed.attachment);
  });
  if (!record.text.trim() && images.length === 0) throw new Error('消息不能为空');
  return { text: record.text, images };
}
