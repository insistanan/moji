/** 图片按内容寻址，避免历史和快照反复携带二进制数据。仅在组装模型请求时回填图片。 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isHighSurrogate, isLowSurrogate } from '#agent/core/utf16.ts';
import { decodeImageBase64, extForMime, isValidBlobId, isValidTextArtifactId, mimeForExt } from './media-codec.ts';

export interface SavedTextArtifact {
  artifactId: string;
  sizeBytes: number;
  totalChars: number;
  totalLines: number;
}

export interface TextArtifactSlice {
  artifactId: string;
  text: string;
  offset: number;
  length: number;
  totalChars: number;
  hasMore: boolean;
  nextOffset: number;
}

const DEFAULT_SLICE_LIMIT = 8_000;
const MAX_SLICE_LIMIT = 24_000;

function countLines(text: string): number {
  if (!text) {
    return 0;
  }
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lines++;
    }
  }
  return lines;
}

/** 在 UTF-16 代理对边界上安全切片，防止截出孤立代理字符。 */
function sliceUtf16Safe(
  text: string,
  start: number,
  end: number
): { slice: string; actualStart: number; actualEnd: number } {
  let s = Math.max(0, Math.min(start, text.length));
  let e = Math.max(s, Math.min(end, text.length));
  if (s > 0 && s < text.length && isLowSurrogate(text.charCodeAt(s)) && isHighSurrogate(text.charCodeAt(s - 1))) {
    s++;
  }
  if (e > s && e < text.length && isHighSurrogate(text.charCodeAt(e - 1)) && isLowSurrogate(text.charCodeAt(e))) {
    if (e === s + 1) {
      throw new RangeError('读取长度不足以容纳下一个 Unicode 字符，请增加 limit');
    }
    e--;
  }
  return { slice: text.slice(s, e), actualStart: s, actualEnd: e };
}

export class BlobStore {
  readonly baseDir: string;

  constructor(baseDir = './data/blobs') {
    this.baseDir = resolve(baseDir);
  }

  /** 将 base64 图片按 SHA-256 去重写入磁盘并返回 blobId。 */
  saveBase64(mimeType: string, rawBase64: string): { blobId: string; mimeType: string; sizeBytes: number } {
    const ext = extForMime(mimeType);
    if (!ext) {
      throw new Error(`Unsupported image mimeType for blob storage: ${mimeType}`);
    }
    const buffer = decodeImageBase64(mimeType, rawBase64);
    const hash = createHash('sha256').update(buffer).digest('hex');
    const blobId = `${hash}.${ext}`;
    const filePath = join(this.baseDir, blobId);
    this.writeContentAddressed(filePath, buffer);
    return { blobId, mimeType, sizeBytes: buffer.length };
  }

  /** 将超长 UTF-8 文本按 SHA-256 去重外置落盘，返回内容寻址的 .txt Artifact 句柄。 */
  saveText(text: string): SavedTextArtifact {
    const buffer = Buffer.from(text, 'utf8');
    const hash = createHash('sha256').update(buffer).digest('hex');
    const artifactId = `${hash}.txt`;
    const filePath = join(this.baseDir, artifactId);
    this.writeContentAddressed(filePath, buffer);
    return {
      artifactId,
      sizeBytes: buffer.length,
      totalChars: text.length,
      totalLines: countLines(text),
    };
  }

  /** 内容寻址文件已存在时直接复用；写入先落临时文件再原子重命名。 */
  private writeContentAddressed(filePath: string, buffer: Buffer): void {
    if (existsSync(filePath)) {
      return;
    }
    mkdirSync(this.baseDir, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, buffer);
    renameSync(tmpPath, filePath);
  }

  /** 判断图片 blobId 对应文件是否存在（非法 id 直接返回 false）。 */
  has(blobId: string): boolean {
    if (!isValidBlobId(blobId)) {
      return false;
    }
    return existsSync(join(this.baseDir, blobId));
  }

  /** 判断文本 Artifact 是否存在（非法 id 直接返回 false）。 */
  hasText(artifactId: string): boolean {
    if (!isValidTextArtifactId(artifactId)) {
      return false;
    }
    return existsSync(join(this.baseDir, artifactId));
  }

  /** 读取图片原始二进制与 MIME；blobId 非法或不存在时返回 null。 */
  readBuffer(blobId: string): { buffer: Buffer; mimeType: string } | null {
    if (!isValidBlobId(blobId)) {
      return null;
    }
    const filePath = join(this.baseDir, blobId);
    if (!existsSync(filePath)) {
      return null;
    }
    const ext = blobId.slice(blobId.lastIndexOf('.') + 1);
    const mimeType = mimeForExt(ext);
    if (!mimeType) {
      return null;
    }
    return { buffer: readFileSync(filePath), mimeType };
  }

  /** 读取图片 base64 字符串；blobId 非法或不存在时返回 null。 */
  readBase64(blobId: string): string | null {
    const found = this.readBuffer(blobId);
    return found ? found.buffer.toString('base64') : null;
  }

  /** 读取外置 UTF-8 文本 Artifact 全文；artifactId 非法或不存在时返回 null。 */
  readText(artifactId: string): string | null {
    if (!isValidTextArtifactId(artifactId)) {
      return null;
    }
    const filePath = join(this.baseDir, artifactId);
    if (!existsSync(filePath)) {
      return null;
    }
    return readFileSync(filePath, 'utf8');
  }

  /** 按受控字符区间读取外置文本 Artifact 片段，避免一次读入撑爆上下文。 */
  readTextSlice(
    artifactId: string,
    options: { offset?: number; limit?: number; maxLimit?: number } = {}
  ): TextArtifactSlice | null {
    const full = this.readText(artifactId);
    if (full === null) {
      return null;
    }
    const cap = Math.max(1, Math.min(options.maxLimit ?? MAX_SLICE_LIMIT, MAX_SLICE_LIMIT));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const limit = Math.max(1, Math.min(Math.floor(options.limit ?? DEFAULT_SLICE_LIMIT), cap));
    const { slice, actualStart, actualEnd } = sliceUtf16Safe(full, offset, offset + limit);
    return {
      artifactId,
      text: slice,
      offset: actualStart,
      length: slice.length,
      totalChars: full.length,
      hasMore: actualEnd < full.length,
      nextOffset: actualEnd,
    };
  }
}
