import type { ImageAttachment } from '#agent/protocol/types.ts';
import type { BlobStore } from '#agent/storage/blob-store.ts';
import { decodeImageBase64 } from '#agent/storage/media-codec.ts';

export type MediaStore = Pick<BlobStore, 'saveBase64' | 'readBase64'>;

export interface PreparedImage extends ImageAttachment {
  width: number;
  height: number;
  sizeBytes: number;
}

const MAX_EDGE = 1536;
const MAX_BYTES = 1024 * 1024;
const MAX_PIXELS = 64_000_000;

/** 仅图片源错误可在历史回放中标识为缺图。存储、依赖和编码故障仍应中断请求。 */
export class ImageSourceError extends Error {}

/** 不让通用解码器尝试打开 SVG、PDF 等非位图。 */
function matchesSignature(data: Buffer, mimeType: string): boolean {
  switch (mimeType) {
    case 'image/png':
      return data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    case 'image/jpeg':
      return data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
    case 'image/webp':
      return data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP';
    case 'image/gif':
      return data.toString('ascii', 0, 3) === 'GIF';
    default:
      return false;
  }
}

export function readImageData(image: ImageAttachment, store?: MediaStore): string {
  const data = image.data ?? (image.blobId && store?.readBase64(image.blobId));
  if (!data) {
    throw new ImageSourceError(`Image blob unavailable: ${image.blobId ?? 'missing source'}`);
  }
  return data;
}

function invalidImage(cause: unknown): never {
  throw new ImageSourceError('无法读取图片，请检查文件是否损坏或尺寸过大。', { cause });
}

async function openImage(bytes: Buffer, mimeType: string) {
  if (!matchesSignature(bytes, mimeType)) {
    throw new ImageSourceError('图片内容与声明的格式不匹配，请检查原图。');
  }
  const { default: sharp } = await import('sharp');
  const source = sharp(bytes, { limitInputPixels: MAX_PIXELS, pages: 1 });
  const meta = await source.metadata().catch(invalidImage);
  if (`image/${meta.format}` !== mimeType) {
    throw new ImageSourceError('图片格式无法识别，请检查原图。');
  }
  return { source, meta };
}

/** 仅检查元数据无法发现像素数据截断。验证首帧但不保留解码后的像素。 */
export async function validateImageBytes(bytes: Buffer, mimeType: string): Promise<void> {
  const { source } = await openImage(bytes, mimeType);
  await source.resize(1, 1).raw().toBuffer().catch(invalidImage);
}

async function prepareModelImage(image: ImageAttachment, store?: MediaStore): Promise<PreparedImage> {
  const data = readImageData(image, store);
  let bytes: Buffer;
  try {
    bytes = decodeImageBase64(image.mimeType, data);
  } catch (cause) {
    if (cause instanceof TypeError) {
      throw new ImageSourceError(cause.message, { cause });
    }
    throw cause;
  }
  const { source, meta } = await openImage(bytes, image.mimeType);
  if (Math.max(meta.width, meta.height) <= MAX_EDGE && bytes.length <= MAX_BYTES && (meta.pages ?? 1) === 1) {
    return {
      mimeType: image.mimeType,
      ...(image.blobId && !image.data ? { blobId: image.blobId } : { data: bytes.toString('base64') }),
      sizeBytes: bytes.length,
      width: meta.width,
      height: meta.height,
    };
  }
  for (let edge = MAX_EDGE; edge > 0; edge = Math.floor(edge * 0.75)) {
    const result = await source
      .clone()
      .autoOrient()
      .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: 'white' })
      .jpeg({ quality: 85 })
      .toBuffer({ resolveWithObject: true });
    if (result.data.length <= MAX_BYTES) {
      const encoded = result.data.toString('base64');
      const preview = store
        ? store.saveBase64('image/jpeg', encoded)
        : { mimeType: 'image/jpeg', data: encoded, sizeBytes: result.data.length };
      return { ...preview, width: result.info.width, height: result.info.height };
    }
  }
  throw new Error('图片无法缩小到模型输入预算内，请减小尺寸。');
}

/** 按内容地址缓存副本。钩子可原地改图，只有内容和来源都未改变时才能复用已回填的副本。 */
export class ModelImages {
  private readonly copies = new Map<string, PreparedImage>();
  private readonly hydrated = new WeakMap<ImageAttachment, PreparedImage>();
  private readonly store?: MediaStore;

  constructor(store?: MediaStore) {
    this.store = store;
  }

  rememberHydrated(image: ImageAttachment) {
    const { width, height, sizeBytes, data, mimeType, blobId } = image;
    if (data && width && height && sizeBytes) {
      this.hydrated.set(image, { width, height, sizeBytes, data, mimeType, blobId });
    }
  }

  async prepare(image: ImageAttachment): Promise<PreparedImage> {
    const snapshot = this.hydrated.get(image);
    if (
      snapshot &&
      snapshot.data === image.data &&
      snapshot.mimeType === image.mimeType &&
      snapshot.blobId === image.blobId
    ) {
      return snapshot;
    }
    const key = image.blobId && !image.data ? `${image.mimeType}:${image.blobId}` : undefined;
    const cached = key && this.copies.get(key);
    if (cached) {
      return cached;
    }
    const copy = await prepareModelImage(image, this.store);
    if (key && copy.blobId) {
      this.copies.set(key, copy);
    }
    return copy;
  }
}
