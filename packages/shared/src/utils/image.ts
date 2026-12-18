/**
 * 图片附件工具。
 *
 * 约定：
 *  - `ChatImageAttachment.data` 只存纯 base64，不含 data: 前缀；
 *  - data URL 只在 provider 适配层按需组装，避免把前缀重复写进会话记录；
 *  - 图片 token 估算只用于上下文预算水位线，不作为计费依据。
 */
import { IMAGE_MIME_TYPES, type ChatImageAttachment, type ImageMimeType } from '../types/index.js';

/** 无宽高信息时的保守估算值 */
export const DEFAULT_IMAGE_TOKENS = 1500;
/** 单张图片 token 估算下限与上限 */
export const MIN_IMAGE_TOKENS = 85;
export const MAX_IMAGE_TOKENS = 1600;

export function isImageMimeType(value: unknown): value is ImageMimeType {
  return typeof value === 'string' && (IMAGE_MIME_TYPES as readonly string[]).includes(value);
}

/** 组装 data URL（OpenAI-compatible 的 image_url 与 OpenAI Responses 的 input_image 使用） */
export function imageDataUrl(image: Pick<ChatImageAttachment, 'mimeType' | 'data'>): string {
  return `data:${image.mimeType};base64,${image.data}`;
}

/**
 * 估算单张图片的 token：
 *  - 有宽高时按面积 / 750（Anthropic 公布的近似算法）；
 *  - 缺少宽高时使用保守默认值；
 *  - 结果夹在 [MIN_IMAGE_TOKENS, MAX_IMAGE_TOKENS] 之间，避免异常尺寸拉爆预算。
 */
export function estimateImageTokens(image: Pick<ChatImageAttachment, 'width' | 'height'>): number {
  const width = typeof image.width === 'number' && Number.isFinite(image.width) && image.width > 0 ? image.width : 0;
  const height = typeof image.height === 'number' && Number.isFinite(image.height) && image.height > 0 ? image.height : 0;
  if (width === 0 || height === 0) return DEFAULT_IMAGE_TOKENS;
  return Math.min(MAX_IMAGE_TOKENS, Math.max(MIN_IMAGE_TOKENS, Math.ceil((width * height) / 750)));
}
