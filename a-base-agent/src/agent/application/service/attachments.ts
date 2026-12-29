import type { ImageAttachment } from '#agent/protocol/types.ts';
import { externalizeImage } from '#agent/runtime/context/message-media.ts';
import { ImageSourceError, validateImageBytes } from '#agent/runtime/context/model-images.ts';
import type { BlobStore } from '#agent/storage/blob-store.ts';
import { decodeImageBase64 } from '#agent/storage/media-codec.ts';
import { AgentServiceError } from './service-error.ts';

function readSource(image: ImageAttachment, store?: BlobStore): Buffer {
  const { mimeType, blobId, data } = image;
  if (blobId) {
    const saved = store?.readBuffer(blobId);
    if (!saved) {
      throw new ImageSourceError('引用的图片资源不存在或已失效');
    }
    if (saved.mimeType !== mimeType) {
      throw new ImageSourceError('引用的图片与声明的格式不匹配');
    }
    return saved.buffer;
  }
  if (!data) {
    throw new ImageSourceError('图片必须提供有效 data 或 blobId');
  }
  try {
    return decodeImageBase64(mimeType, data);
  } catch (error) {
    if (error instanceof TypeError) {
      throw new ImageSourceError(error.message, { cause: error });
    }
    throw error;
  }
}

/** 批量预检不写入原图，串行解码限制同时占用的像素内存。 */
export async function validateAttachments(
  attachments: ImageAttachment[],
  store?: BlobStore
): Promise<ImageAttachment[]> {
  const validated: ImageAttachment[] = [];
  for (const [index, image] of attachments.entries()) {
    try {
      const bytes = readSource(image, store);
      await validateImageBytes(bytes, image.mimeType);
      validated.push({
        mimeType: image.mimeType,
        ...(image.blobId ? { blobId: image.blobId } : { data: bytes.toString('base64') }),
        ...(image.displayOnly ? { displayOnly: true } : {}),
      });
    } catch (error) {
      if (error instanceof ImageSourceError) {
        throw new AgentServiceError('INVALID_ATTACHMENTS', `第 ${index + 1} 张图片：${error.message}`);
      }
      throw error;
    }
  }
  return validated;
}

export function saveAttachments(attachments: ImageAttachment[], store?: BlobStore): ImageAttachment[] {
  return store ? attachments.map((image) => externalizeImage(image, store)) : attachments;
}
