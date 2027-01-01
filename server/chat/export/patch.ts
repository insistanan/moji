import { indexBrief } from '@shared/export/resources.ts';
import type { PageSpec, StoryNode } from '@shared/export/page.ts';
import type { ExportRecord, PatchRequest } from '@shared/export/protocol.ts';
import { prunePage, walkNodes } from '@shared/export/validate.ts';
import { prepareAssets, writeAssets } from './assets.ts';
import { validateOutput } from './output.ts';
import { fail, type ExportStore } from './store.ts';

// 变长容器删除子项；固定槽位保留空间，避免改变其他内容的位置。
function removeNodes(page: PageSpec, remove: (node: StoryNode) => boolean, content = new Set<string>()) {
  const slot = (node: StoryNode): StoryNode => strip(node) ?? { type: 'spacer', size: 'sm' };
  function strip(node: StoryNode): StoryNode | undefined {
    if (remove(node)) return;
    switch (node.type) {
      case 'grid':
      case 'stack':
      case 'rail': {
        const items = node.items.map(strip).filter((item) => item !== undefined);
        return items.length ? { ...node, items } : undefined;
      }
      case 'split':
        return { ...node, first: slot(node.first), second: slot(node.second) };
      case 'layers':
        return { ...node, items: node.items.map((entry) => ({ ...entry, node: slot(entry.node) })) };
      case 'sticky':
        return { ...node, visual: slot(node.visual), steps: node.steps.map(slot) };
      case 'details':
        return { ...node, content: slot(node.content) };
      case 'list': {
        const items = node.items.filter((entry) => !entry.content || !content.has(entry.content));
        return items.length ? { ...node, items } : undefined;
      }
      default:
        return node;
    }
  }
  for (const scene of page.scenes) scene.layout = slot(scene.layout);
}

function pruneRemovedTargets(page: PageSpec) {
  let result = prunePage(page);
  // 场景、资源和内容的删除都可能让控件失去最后一个目标。
  while (result.interactions?.some((interaction) => !interaction.bindings.length)) {
    const empty = new Set(result.interactions.filter((item) => !item.bindings.length).map((item) => item.id));
    removeNodes(result, (node) => node.type === 'control' && empty.has(node.interaction));
    result = prunePage(result);
  }
  return result;
}

type Change = PatchRequest['patch'];
function changeVisual(next: PageSpec, visual: NonNullable<Change['visual']>) {
  const { node: id, view, column, clearColumn } = visual;
  let matched: Extract<StoryNode, { type: 'visual' }> | undefined;
  for (const scene of next.scenes) {
    walkNodes(scene.layout, ({ node }) => {
      if (node.type === 'visual' && node.id === id) matched = node;
    });
  }
  if (!matched) fail('VISUAL_MISSING', '找不到要修改的图表，请刷新后重试。', 404);
  if (view !== undefined) matched.view = view;
  if (clearColumn || (view && view !== 'matrix' && column === undefined)) delete matched.column;
  else if (column !== undefined) matched.column = column;
}

function changeScenes(next: PageSpec, change: Change) {
  if (change.removeVisual?.length || change.removeContent?.length) {
    const visuals = new Set(change.removeVisual);
    const content = new Set(change.removeContent);
    removeNodes(
      next,
      (node) => {
        if (node.type === 'visual') return !!node.id && visuals.has(node.id);
        return 'content' in node && typeof node.content === 'string' && content.has(node.content);
      },
      content
    );
    if (next.ending?.quote && content.has(next.ending.quote)) delete next.ending.quote;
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
}

function changeAsset(next: PageSpec, change: NonNullable<Change['asset']>, index: ReturnType<typeof indexBrief>) {
  const asset = next.assets.find((item) => item.id === change.assetId);
  if (!asset) fail('ASSET_MISSING', '要替换的图片不存在。', 404);
  if (change.ref) {
    if (!index.imageRefs.has(change.ref)) fail('ASSET_NOT_ALLOWED', '只能替换为已获准的图片材料。', 400);
    if (change.ref !== asset.source) {
      asset.source = change.ref;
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
  if (change.focus) asset.focus = change.focus;
  if (change.clearCrop) asset.crop = undefined;
  if (change.crop) asset.crop = change.crop;
}

function applyChanges(base: PageSpec, change: Change, index: ReturnType<typeof indexBrief>) {
  const next = structuredClone(base);
  if (change.title !== undefined) next.title = change.title;
  if (change.signature !== undefined)
    next.ending = { ...(next.ending ?? {}), signature: change.signature || undefined };
  if (change.summary !== undefined) next.summary = change.summary || undefined;
  if (change.motion !== undefined) next.motion = change.motion;
  if (change.visual) changeVisual(next, change.visual);
  changeScenes(next, change);
  if (change.asset) changeAsset(next, change.asset, index);
  return next;
}

function validateChanges(next: PageSpec, base: PageSpec, index: ReturnType<typeof indexBrief>, relaxed: boolean) {
  const candidate = relaxed ? pruneRemovedTargets(next) : next;
  const checked = validateOutput({ page: candidate }, index, {
    previous: base,
    relaxCoverage: relaxed,
  });
  if (!checked.page) {
    const first = checked.issues[0];
    const scene = first?.sceneId ? candidate.scenes.find((item) => item.id === first.sceneId) : undefined;
    const where = scene || first?.sceneId ? `场景「${scene?.name ?? first?.sceneId}」：` : '';
    const ref = first?.ref ? `（材料 ${first.ref}）` : '';
    fail('PATCH_INVALID', `${where}${first?.message ?? '修改未通过校验。'}${ref}`, 400);
  }
  return checked.page;
}

export async function patchVersion(store: ExportStore, record: ExportRecord, request: PatchRequest) {
  const id = record.id;
  const { save } = store;
  if (record.job) fail('BUSY', '这次导出正在生成，请先等待或取消。', 409);
  if (!record.currentVersion) fail('NO_VERSION', '还没有可修改的版本。', 409);
  if (request.baseVersion !== record.currentVersion) fail('STALE_VERSION', '作品已更新，请刷新后再修改。', 409);
  const base = record.specs[String(request.baseVersion)];
  if (!base) fail('NO_VERSION', '基础版本已不存在。', 409);
  const brief = record.brief;
  if (!brief) fail('NO_BRIEF', '缺少已确认的选材。', 409);
  const index = indexBrief(brief);
  const { patch: change } = request;
  const next = applyChanges(base, change, index);
  const relaxed = !!(
    change.removeScenes?.length ||
    change.removeContent?.length ||
    change.removeVisual?.length ||
    brief.points.some((point) => !base.coverage.some((c) => c.point === point.id))
  );
  const pruned = validateChanges(next, base, index, relaxed);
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
