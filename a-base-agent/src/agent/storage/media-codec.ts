/**
 * 媒体编码与校验工具：图片 MIME/扩展名映射、blobId 安全校验与 base64 解码。
 * 供 BlobStore、附件处理、远程工具 schema 与 HTTP 资源入口共用，避免路径穿越与非法媒体入库。
 */
const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

const BLOB_ID_REGEX = /^[a-f0-9]{64}\.(png|jpg|webp|gif)$/;
const TEXT_ARTIFACT_ID_REGEX = /^[a-f0-9]{64}\.txt$/;

/** blobId 对应的文件扩展名（无则返回 undefined）。 */
export function extForMime(mimeType: string): string | undefined {
  return MIME_TO_EXT[mimeType];
}

/** 扩展名对应的 MIME（无则返回 undefined）。 */
export function mimeForExt(ext: string): string | undefined {
  return EXT_TO_MIME[ext];
}

/** 校验图片 blobId 是否符合内容寻址格式，防止路径穿越。 */
export function isValidBlobId(blobId: string): boolean {
  return BLOB_ID_REGEX.test(blobId);
}

/** 校验外置文本 Artifact ID 是否符合内容寻址格式（64 位小写 SHA-256 + .txt），防止路径穿越。 */
export function isValidTextArtifactId(artifactId: string): boolean {
  return TEXT_ARTIFACT_ID_REGEX.test(artifactId);
}

/** Buffer 的 base64 解码会忽略非法字符；先严格校验，防止损坏的资源被保存。 */
export function decodeImageBase64(mimeType: string, raw: string): Buffer {
  if (!MIME_TO_EXT[mimeType]) {
    throw new TypeError('不支持的图片 MIME 类型');
  }
  let clean = raw.trim();
  if (clean.startsWith('data:')) {
    const prefix = `data:${mimeType};base64,`;
    if (!clean.startsWith(prefix)) {
      throw new TypeError('图片 data URL 的 MIME 或编码格式不匹配');
    }
    clean = clean.slice(prefix.length);
  }
  if (
    !clean ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(clean) ||
    clean.length % 4 === 1 ||
    (clean.includes('=') && clean.length % 4 !== 0)
  ) {
    throw new TypeError('图片 base64 格式无效');
  }
  const buffer = Buffer.from(clean, 'base64');
  if (buffer.length === 0 || buffer.toString('base64').replace(/=+$/, '') !== clean.replace(/=+$/, '')) {
    throw new TypeError('图片 base64 格式无效');
  }
  return buffer;
}
