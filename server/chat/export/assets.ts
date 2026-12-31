import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentServiceError } from '@agent/index.ts';
import type { PageSpec } from '@shared/export/page.ts';
import type { AssetManifest, ExportRecord } from '@shared/export/protocol.ts';
import { processImage } from './media.ts';
import { shortHash } from './sources.ts';
import { fail } from './store.ts';
export const TEMP_ROOT = 'data/exports-tmp';

export async function prepareAssets(record: ExportRecord, page: PageSpec, signal?: AbortSignal) {
  const brief = record.pendingBrief ?? record.brief;
  if (!brief) throw new Error('缺少已确认材料。');
  const imageByRef = new Map<string, { imageId: string }>();
  for (const point of brief.points) {
    for (const material of point.materials) {
      if (material.kind === 'image' && material.imageId) imageByRef.set(material.ref, { imageId: material.imageId });
    }
  }
  const assets: AssetManifest[] = [];
  const cache = new Map<string, AssetManifest>();
  const buffers = new Map<string, Buffer>();
  const files = new Map<string, Buffer>();
  for (const asset of page.assets) {
    signal?.throwIfAborted();
    const source = imageByRef.get(asset.source);
    if (!source) {
      throw new AgentServiceError('ASSET_MISSING', `资源 ${asset.id} 缺少已获准的图片。`, 422);
    }
    const key = `${source.imageId}|${asset.crop?.join(',') ?? ''}|${asset.focus?.join(',') ?? ''}`;
    const cached = cache.get(key);
    if (cached) {
      assets.push({ ...cached, assetId: asset.id });
      files.set(asset.id, buffers.get(key)!);
      continue;
    }
    const processed = await processImage({
      imageId: source.imageId,
      ...(asset.crop ? { crop: asset.crop } : {}),
      ...(asset.focus ? { focus: asset.focus } : {}),
      width: 1200,
      quality: 78,
    });
    const manifest: AssetManifest = {
      assetId: asset.id,
      ref: asset.source,
      width: processed.width,
      height: processed.height,
      mime: processed.mime,
      bytes: processed.buffer.length,
      hash: shortHash(processed.buffer.toString('base64')).slice(0, 16),
    };
    cache.set(key, manifest);
    buffers.set(key, processed.buffer);
    files.set(asset.id, processed.buffer);
    assets.push(manifest);
  }
  return { assets, files };
}
export function writeAssets(id: string, version: number, files: Map<string, Buffer>) {
  if (!files.size) return;
  const dir = join(TEMP_ROOT, id, String(version));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [assetId, buffer] of files) writeFileSync(join(dir, assetId + '.bin'), buffer);
}
export function resolveAsset(record: ExportRecord, version: number, assetId: string) {
  const id = record.id;
  const manifest = record.assets[String(version)]?.find((item) => item.assetId === assetId);
  if (!manifest) fail('ASSET_MISSING', '资源不存在。', 404);
  const direct = join(TEMP_ROOT, id, String(version), `${assetId}.bin`);
  if (existsSync(direct)) return { path: direct, manifest };
  // 未改图的版本复用较早版本的字节（清单哈希一致）。
  const versions = Object.keys(record.assets)
    .map(Number)
    .filter((entry) => entry !== version)
    .sort((a, b) => b - a);
  for (const entry of versions) {
    const other = record.assets[String(entry)]?.find((item) => item.assetId === assetId);
    if (!other || other.hash !== manifest.hash) continue;
    const path = join(TEMP_ROOT, id, String(entry), `${assetId}.bin`);
    if (existsSync(path)) return { path, manifest };
  }
  fail('ASSET_MISSING', '资源文件不存在，请重新生成。', 404);
}
