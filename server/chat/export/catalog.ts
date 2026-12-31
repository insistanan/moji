import type { Kernel } from '../../agent.ts';
import type { ExportRecord, ExportScope, SourceSet, ExportSelection } from '@shared/export/protocol.ts';
import { measureImage } from './media.ts';
import { buildSourceSet, committedBranch } from './sources.ts';
import { fail } from './store.ts';

export function pickSources(set: SourceSet, refs: string[]) {
  const wanted = new Set(refs);
  const items = set.items.filter((item) => wanted.has(item.ref));
  if (!items.length || items.length !== wanted.size) fail('SOURCE_CHANGED', '材料已变化，请重新选择。', 409);
  return {
    ...set,
    items,
    totalChars: items.reduce((n, item) => n + item.chars, 0),
    publicSources: set.publicSources.filter((link) => wanted.has(link.ref)),
  };
}

async function measured(set: SourceSet) {
  if (!set.items.length) fail('NO_MATERIAL', '当前范围没有可导出的内容。', 400);
  for (const item of set.items) {
    if (!item.imageId) continue;
    Object.assign(item, await measureImage(item.imageId));
  }
  return set;
}

export function createCatalog(kernel: Kernel) {
  async function catalogFor(sessionId: string, scope: ExportScope) {
    const set = buildSourceSet(sessionId, await kernel.service.getSessionState(sessionId), scope);
    if (!set.items.length) fail('NO_MATERIAL', '当前范围没有可导出的内容。', 400);
    return set;
  }
  async function current(record: ExportRecord) {
    const state = await kernel.service.getSessionState(record.sessionId);
    const branch = committedBranch(state);
    const anchor = branch.findIndex((message) => message.id === record.anchorMessageId);
    if (anchor < 0) fail('STALE_SOURCE', '来源已撤回或切换了分支，请重新选择。', 409);
    const scope = record.originalScope;
    if (!scope) fail('SOURCE_CHANGED', '选材记录不完整，请重新选择。', 409);
    const set = buildSourceSet(
      record.sessionId,
      { activeBranch: branch.slice(0, anchor + 1), activeRunId: null },
      scope
    );
    if (set.fingerprint !== record.sourceFingerprint) fail('SOURCE_CHANGED', '来源已变化，请重新选择。', 409);
    return set;
  }
  async function freezeSources(record: ExportRecord, selection: ExportSelection) {
    const refs = selection.points.filter((point) => point.enabled).flatMap((point) => point.refs);
    const set = await measured(pickSources(await current(record), refs));
    const state = await kernel.service.getSessionState(record.sessionId);
    if (!state.activeBranch.some((message) => message.id === record.anchorMessageId))
      fail('STALE_SOURCE', '来源已撤回，请重新选择。', 409);
    return set;
  }
  return { current, catalogFor, freezeSources };
}
