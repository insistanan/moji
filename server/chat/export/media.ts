import { join } from 'node:path';
import { imageId as IMAGE_ID } from '@shared/media/images.ts';
import { AgentServiceError } from '@agent/errors.ts';
import { blobs } from '../../agent.ts';

export type MediaRequest = {
  imageId: string;
  crop?: [number, number, number, number];
  width: number;
  quality?: number;
};

export type MediaResult = {
  mime: 'image/jpeg';
  buffer: Buffer;
  width: number;
  height: number;
};

const MAX_SOURCE_PIXELS = 40_000_000;
const MAX_INFLIGHT_PIXELS = 40_000_000;

// 按到达顺序分配，避免大图一直被小图插队。等待期间只保留文件路径和元数据。
const waiting = new Set<{ pixels: number; resume: () => void }>();
let available = MAX_INFLIGHT_PIXELS;
function schedule() {
  for (const job of waiting) {
    if (job.pixels > available) break;
    waiting.delete(job);
    available -= job.pixels;
    job.resume();
  }
}

function acquire(pixels: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const job = {
      pixels,
      resume() {
        signal?.removeEventListener('abort', cancel);
        resolve();
      },
    };
    function cancel() {
      waiting.delete(job);
      reject(signal?.reason);
      schedule();
    }
    waiting.add(job);
    signal?.addEventListener('abort', cancel, { once: true });
    schedule();
  });
}

async function openImage(imageId: string) {
  if (!IMAGE_ID.test(imageId)) throw new AgentServiceError('IMAGE_ID_INVALID', '图片标识无效。', 400);
  if (!blobs.has(imageId)) throw new AgentServiceError('IMAGE_MISSING', '图片已不可用，请检查或删除该图片。', 409);
  const { default: sharp } = await import('sharp');
  const image = sharp(join(blobs.baseDir, imageId), { limitInputPixels: MAX_SOURCE_PIXELS });
  try {
    const { autoOrient, hasAlpha } = await image.metadata();
    return { image, hasAlpha, ...autoOrient };
  } catch (error) {
    console.error('导出图片读取失败', error);
    throw new AgentServiceError('IMAGE_INVALID', '无法读取图片，请检查文件或重新选材。', 422);
  }
}

export async function measureImage(imageId: string) {
  const { width, height } = await openImage(imageId);
  return { width, height };
}

export async function processImage(input: MediaRequest, signal?: AbortSignal): Promise<MediaResult> {
  signal?.throwIfAborted();
  const { image, width, height, hasAlpha } = await openImage(input.imageId);
  // 裁切百分比参照校正方向后的尺寸；同一管线只编码一次。
  image.autoOrient();
  if (input.crop) {
    const [x, y, w, h] = input.crop;
    if (w <= 0 || h <= 0 || x < 0 || y < 0 || x + w > 100.01 || y + h > 100.01)
      throw new AgentServiceError('IMAGE_CROP_INVALID', '裁切范围无效。', 400);
    const left = Math.min(width - 1, Math.round((x / 100) * width));
    const top = Math.min(height - 1, Math.round((y / 100) * height));
    image.extract({
      left,
      top,
      width: Math.min(width - left, Math.max(1, Math.round((w / 100) * width))),
      height: Math.min(height - top, Math.max(1, Math.round((h / 100) * height))),
    });
  }
  const targetWidth = Math.max(120, Math.min(2400, Math.round(input.width)));
  image.resize({ width: targetWidth, withoutEnlargement: true, fit: 'inside' });
  if (hasAlpha) image.flatten({ background: '#ffffff' });
  const quality = Math.max(50, Math.min(90, input.quality ?? 80));
  const pixels = width * height;
  if (pixels > MAX_INFLIGHT_PIXELS) throw new AgentServiceError('IMAGE_INVALID', '图片尺寸过大。', 422);
  await acquire(pixels, signal);
  try {
    signal?.throwIfAborted();
    const { data, info } = await image
      .jpeg({ quality, progressive: true, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
    signal?.throwIfAborted();
    return { mime: 'image/jpeg', buffer: data, width: info.width, height: info.height };
  } finally {
    available += pixels;
    schedule();
  }
}
