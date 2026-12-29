import { createHash } from 'node:crypto';
import { BlobStore } from './blob-store.ts';

/** 与会话批次独立，旧图片和文本按内容地址回源。只在主库未命中时尝试旧库。 */
export class FallbackBlobStore extends BlobStore {
  private readonly primary: BlobStore;
  private readonly legacy: BlobStore;
  private readonly pending = new Map<string, Promise<void>>();
  private readonly failures = new Map<string, unknown>();
  constructor(primary: BlobStore, legacy: BlobStore) {
    super(primary.baseDir);
    this.primary = primary;
    this.legacy = legacy;
  }
  override saveBase64(mimeType: string, data: string) {
    return this.primary.saveBase64(mimeType, data);
  }
  override saveText(text: string) {
    return this.primary.saveText(text);
  }
  override has(id: string) {
    return this.primary.has(id) || this.legacy.has(id);
  }
  override hasText(id: string) {
    return this.primary.hasText(id) || this.legacy.hasText(id);
  }
  override readBuffer(id: string) {
    const hit = this.primary.readBuffer(id);
    if (hit) {
      return hit;
    }
    const old = this.legacy.readBuffer(id);
    if (old) {
      const bytes = Buffer.from(old.buffer);
      this.backfill(id, bytes, () => this.saveBase64(old.mimeType, bytes.toString('base64')).blobId);
    }
    return old;
  }
  override readText(id: string) {
    const hit = this.primary.readText(id);
    if (hit !== null) {
      return hit;
    }
    const old = this.legacy.readText(id);
    if (old !== null) {
      this.backfill(id, old, () => this.saveText(old).artifactId);
    }
    return old;
  }
  private backfill(id: string, data: string | Buffer, save: () => string) {
    if (createHash('sha256').update(data).digest('hex') !== id.split('.')[0]) {
      throw new Error('Legacy blob integrity check failed: ' + id);
    }
    if (this.pending.has(id)) {
      return;
    }
    const task = Promise.resolve()
      .then(() => {
        if (save() !== id) {
          throw new Error('Blob address changed: ' + id);
        }
        this.failures.delete(id);
      })
      .catch((error) => {
        this.failures.set(id, error);
        console.error('[FallbackBlobStore] 回填失败:', id, error);
      })
      .finally(() => this.pending.delete(id));
    this.pending.set(id, task);
  }
  async flush() {
    await Promise.all(this.pending.values());
    if (this.failures.size) {
      throw new AggregateError([...this.failures.values()], 'Blob backfill failed');
    }
  }
}
