import sharp from 'sharp';
import { AgentServiceError } from '@agent/index.ts';
import { blobs } from '../../agent.ts';

// 作品图片装配：只处理已批准的本地素材。方向校正、真实裁切、压缩、去除元数据，输出不含定位信息的字节。

export type MediaRequest = {
  imageId: string;
  crop?: [number, number, number, number];
  focus?: [number, number];
  width: number;
  quality?: number;
};

export type MediaResult = {
  mime: 'image/jpeg' | 'image/webp' | 'image/png';
  buffer: Buffer;
  width: number;
  height: number;
};

const IMAGE_ID = /^[a-f0-9]{64}\.(png|jpg|webp|gif)$/;
const MAX_SOURCE_PIXELS = 40_000_000;

function source(imageId: string) {
  if (!IMAGE_ID.test(imageId)) throw new AgentServiceError('IMAGE_ID_INVALID', '图片标识无效。', 400);
  const file = blobs.readBuffer(imageId);
  if (!file) throw new AgentServiceError('IMAGE_MISSING', '图片已不可用，请更换或删除该图。', 409);
  return file.buffer;
}

export async function measureImage(imageId: string) {
  const bytes = source(imageId);
  try {
    const meta = await sharp(bytes, { limitInputPixels: MAX_SOURCE_PIXELS }).metadata();
    const width = meta.orientation && meta.orientation >= 5 ? meta.height : meta.width;
    const height = meta.orientation && meta.orientation >= 5 ? meta.width : meta.height;
    if (!width || !height) throw new Error('图片尺寸无效');
    return { width, height };
  } catch (error) {
    console.error('导出图片读取失败', error instanceof Error ? error.name : '未知错误');
    throw new AgentServiceError('IMAGE_INVALID', '无法读取图片，请更换图片或减少选材。', 422);
  }
}

// crop 为相对原图的 [x%, y%, w%, h%]；focus 为裁切后保留的视觉焦点（百分比）。
export async function processImage(input: MediaRequest): Promise<MediaResult> {
  const bytes = source(input.imageId);
  // 先按 EXIF 方向校正并去掉元数据，再在真实像素上裁切、缩放。
  const oriented = await sharp(bytes, { limitInputPixels: MAX_SOURCE_PIXELS })
    .rotate()
    .toBuffer({ resolveWithObject: true });
  const width = oriented.info.width;
  const height = oriented.info.height;
  let pipeline = sharp(oriented.data, { limitInputPixels: MAX_SOURCE_PIXELS });
  if (input.crop) {
    const [x, y, w, h] = input.crop;
    if (w <= 0 || h <= 0 || x < 0 || y < 0 || x + w > 100.01 || y + h > 100.01)
      throw new AgentServiceError('IMAGE_CROP_INVALID', '裁切范围无效。', 400);
    const left = Math.min(width - 1, Math.round((x / 100) * width));
    const top = Math.min(height - 1, Math.round((y / 100) * height));
    const cropWidth = Math.min(width - left, Math.max(1, Math.round((w / 100) * width)));
    const cropHeight = Math.min(height - top, Math.max(1, Math.round((h / 100) * height)));
    pipeline = pipeline.extract({ left, top, width: cropWidth, height: cropHeight });
  }
  const targetWidth = Math.max(120, Math.min(2400, Math.round(input.width)));
  pipeline = pipeline.resize({ width: targetWidth, withoutEnlargement: true, fit: 'inside' });
  if (oriented.info.channels === 4 || oriented.info.channels === 2)
    pipeline = pipeline.flatten({ background: '#ffffff' });
  // 重新编码为 JPEG，去除 EXIF、ICC 定位与方向元数据，不保留原始文件名。
  const quality = Math.max(50, Math.min(90, input.quality ?? 80));
  const { data, info } = await pipeline
    .jpeg({ quality, progressive: true, mozjpeg: true })
    .toBuffer({ resolveWithObject: true });
  return { mime: 'image/jpeg', buffer: data, width: info.width, height: info.height };
}
