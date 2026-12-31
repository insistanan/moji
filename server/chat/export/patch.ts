import type { StoryNode } from '@shared/export/page.ts';
import type { ExportRecord, PatchRequest } from '@shared/export/protocol.ts';
import { prunePage } from '@shared/export/validate.ts';
import { prepareAssets, writeAssets } from './assets.ts';
import { setOfBrief, validateOutput } from './output.ts';
import { fail, type ExportStore } from './store.ts';

export async function patchVersion(store: ExportStore, record: ExportRecord, request: PatchRequest) {
  const id = record.id;
  const { save } = store;
  if (record.job) fail('BUSY', '这次导出正在生成，请先等待或取消。', 409);
  if (!record.currentVersion) fail('NO_VERSION', '还没有可修改的版本。', 409);
  if (request.baseVersion !== record.currentVersion) fail('STALE_VERSION', '作品已更新，请刷新后再修改。', 409);
  const base = record.specs[String(request.baseVersion)];
  if (!base) fail('NO_VERSION', '基础版本已不存在。', 409);
  const next = structuredClone(base);
  const { patch: change } = request;
  if (change.title !== undefined) next.title = change.title;
  if (change.signature !== undefined)
    next.ending = { ...(next.ending ?? {}), signature: change.signature || undefined };
  if (change.summary !== undefined) next.summary = change.summary || undefined;
  if (change.motion !== undefined) next.motion = change.motion;
  if (change.removeContent?.length) {
    const drop = new Set(change.removeContent);
    const spacer = (): StoryNode => ({ type: 'spacer', size: 'sm' });
    const strip = (node: StoryNode): StoryNode | undefined => {
      if ('content' in node && typeof node.content === 'string' && drop.has(node.content)) return undefined;
      switch (node.type) {
        case 'grid':
        case 'stack':
        case 'rail': {
          const items = node.items.map(strip).filter((item): item is StoryNode => !!item);
          return items.length ? { ...node, items } : undefined;
        }
        case 'split':
          return { ...node, first: strip(node.first) ?? spacer(), second: strip(node.second) ?? spacer() };
        case 'layers':
          return { ...node, items: node.items.map((entry) => ({ ...entry, node: strip(entry.node) ?? spacer() })) };
        case 'sticky':
          return {
            ...node,
            visual: strip(node.visual) ?? spacer(),
            steps: node.steps.map((step) => strip(step) ?? spacer()),
          };
        case 'details':
          return { ...node, content: strip(node.content) ?? spacer() };
        case 'list': {
          const items = node.items.filter((entry) => !entry.content || !drop.has(entry.content));
          return items.length ? { ...node, items } : undefined;
        }
        default:
          return node;
      }
    };
    next.scenes = next.scenes.map((scene) => ({ ...scene, layout: strip(scene.layout) ?? spacer() }));
    next.content = next.content.filter((item) => !drop.has(item.id));
    if (next.ending?.quote && drop.has(next.ending.quote)) delete next.ending.quote;
  }
  if (change.removeScenes?.length) {
    const remove = new Set(change.removeScenes);
    next.scenes = next.scenes.filter((scene) => !remove.has(scene.id));
    if (!next.scenes.length) fail('NO_SCENES', '至少保留一个场景。', 400);
  }
  if (change.sceneOrder?.length) {
    const order = new Map(change.sceneOrder.map((sceneId, i) => [sceneId, i]));
    next.scenes = [...next.scenes].sort((a, b) => (order.get(a.id) ?? 999) - (order.get(b.id) ?? 999));
  }
  if (change.asset) {
    const asset = next.assets.find((item) => item.id === change.asset!.assetId);
    if (!asset) fail('ASSET_MISSING', '要替换的图片不存在。', 404);
    const brief = record.brief;
    const allowedImages = new Map<string, string>();
    for (const point of brief?.points ?? []) {
      for (const material of point.materials)
        if (material.kind === 'image' && material.imageId) allowedImages.set(material.ref, material.imageId);
    }
    if (change.asset.ref) {
      if (!allowedImages.has(change.asset.ref)) fail('ASSET_NOT_ALLOWED', '只能替换为已获准的图片材料。', 400);
      if (change.asset.ref !== asset.source) {
        asset.source = change.asset.ref;
        asset.crop = undefined;
        asset.focus = undefined;
        asset.alt = '替换图片';
        for (const item of next.content) {
          if (item.kind !== 'image' || item.asset !== asset.id) continue;
          item.ref = asset.source;
          item.caption = undefined;
          item.alt = asset.alt;
        }
      }
    }
    if (change.asset.focus) asset.focus = change.asset.focus;
    if (change.asset.clearCrop) asset.crop = undefined;
    if (change.asset.crop) asset.crop = change.asset.crop;
  }
  const brief = record.brief;
  if (!brief) fail('NO_BRIEF', '缺少已确认的选材。', 409);
  const { allowedLinks, texts, images } = setOfBrief(brief);
  const relaxed = !!(
    change.removeScenes?.length ||
    change.removeContent?.length ||
    brief.points.some((point) => !base.coverage.some((c) => c.point === point.id))
  );
  const candidate = relaxed ? prunePage(next) : next;
  const checked = validateOutput({ page: candidate }, brief, { allowedLinks, texts, images, relaxCoverage: relaxed });
  if (!checked.page) {
    const first = checked.issues[0];
    fail('PATCH_INVALID', first?.message ?? '修改未通过校验。', 400);
  }
  const pruned = checked.page!;
  const version = (record.versions.at(-1)?.version ?? 0) + 1;
  // 图片替换、焦点或裁切变化时按新规格重新装配资源；否则复用上一版本的清单与字节。
  let assets = (record.assets[String(request.baseVersion)] ?? []).filter((asset) =>
    pruned.assets.some((a) => a.id === asset.assetId)
  );
  if (change.asset) {
    const prepared = await prepareAssets(record, pruned);
    if (store.owned(id).updatedAt !== record.updatedAt) fail('STALE_VERSION', '作品已更新，请重新打开。', 409);
    assets = prepared.assets;
    writeAssets(id, version, prepared.files);
  }
  record.versions.push({
    version,
    kind: 'patch',
    note: pruned.title,
    createdAt: Date.now(),
    basedOn: request.baseVersion,
  });
  record.specs[String(version)] = pruned;
  record.assets[String(version)] = assets;
  record.currentVersion = version;
  record.state = 'ready_to_preview';
  record.exported = false;
  record.error = undefined;
  record.stage = 'delivering';
  save(record);
}
