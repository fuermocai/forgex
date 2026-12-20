/**
 * 渲染端图片附件归一化。
 *
 * 在浏览器侧把用户选择/粘贴/拖入的图片缩放并重新编码：
 *  - 长边限制 1568px（视觉模型推荐的常见上限）；
 *  - 重新编码会剥离 EXIF 等元数据；
 *  - 输出纯 base64 + 宽高，主进程再做一次安全校验。
 */
import type { DesktopImageAttachment } from '../shared/desktop-api.js';

export const ACCEPTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export const MAX_ATTACHMENTS = 4;
export const MAX_IMAGE_DIMENSION = 1568;
export const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
export const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
export const ACCEPT_ATTR = ACCEPTED_IMAGE_TYPES.join(',');

export function isAcceptedImageType(type: string): boolean {
  return (ACCEPTED_IMAGE_TYPES as readonly string[]).includes(type);
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('图片编码失败'));
    }, mimeType, quality);
  });
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      if (comma < 0) reject(new Error('图片读取失败'));
      else resolve(result.slice(comma + 1));
    };
    reader.readAsDataURL(blob);
  });
}

export async function normalizeImageFile(file: File): Promise<DesktopImageAttachment> {
  if (!isAcceptedImageType(file.type)) {
    throw new Error('仅支持 PNG / JPEG / WebP / GIF 图片');
  }
  if (file.size > MAX_SOURCE_BYTES) {
    throw new Error(`图片文件过大（上限 ${Math.floor(MAX_SOURCE_BYTES / 1024 / 1024)}MB）`);
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('无法解码该图片文件');
  }
  try {
    const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('无法创建图片画布');
    context.drawImage(bitmap, 0, 0, width, height);

    // PNG/GIF 可能带透明通道，优先 PNG；其余用 JPEG 压缩体积。输出超过上限时退到 JPEG。
    const preferred: DesktopImageAttachment['mimeType'] = file.type === 'image/jpeg' || file.type === 'image/webp' ? 'image/jpeg' : 'image/png';
    let blob = await canvasToBlob(canvas, preferred, preferred === 'image/jpeg' ? 0.85 : undefined);
    let mimeType = preferred;
    if (blob.size > MAX_OUTPUT_BYTES && preferred !== 'image/jpeg') {
      blob = await canvasToBlob(canvas, 'image/jpeg', 0.82);
      mimeType = 'image/jpeg';
    }
    if (blob.size > MAX_OUTPUT_BYTES) {
      throw new Error('图片压缩后仍超过 2MB 限制');
    }
    const data = await blobToBase64(blob);
    return {
      type: 'image',
      mimeType,
      data,
      width,
      height,
      ...(file.name ? { name: file.name.slice(0, 120) } : {}),
    };
  } finally {
    bitmap.close();
  }
}

export function imagePreviewUrl(image: Pick<DesktopImageAttachment, 'mimeType' | 'data'>): string {
  return `data:${image.mimeType};base64,${image.data}`;
}
