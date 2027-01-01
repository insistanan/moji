import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Response } from 'express';
import type {
  CompiledRequest,
  ConfirmRequest,
  ExportRecord,
  ExportCard,
  PatchRequest,
  RestoreRequest,
  ReviseRequest,
} from '@shared/export/protocol.ts';
import type { Kernel } from '../../agent.ts';
import { selectedChat } from '../../config.ts';
import { openEvents } from '../../http/events.ts';
import type { MessageState } from '../messageState.ts';
import { briefFromSelection } from './proposal.ts';
import { createProposals } from './proposals.ts';
import { createJobs, type Job } from './jobs.ts';
import { patchVersion } from './patch.ts';
import { createExportStore, cardOf, summaryOf, fail } from './store.ts';
import { TEMP_ROOT, resolveAsset } from './assets.ts';
const TTL = 7 * 24 * 3600 * 1000;
export function createExportService(kernel: Kernel, messages: MessageState) {
  const { db } = messages;
  const store = createExportStore(db);
  const { loadForScan, owned, save, cardForTool, listForSession } = store;
  const { exportTool, prepare, repropose, askJson, freezeSources } = createProposals(kernel, store, notify);
  const jobs = createJobs(kernel, store, notify, askJson);
  const { startJob } = jobs;
  const clients = new Map<string, Set<(event: { id: string; card?: ExportCard }) => void>>();
  const sessionRefreshes = new Map<string, { fn: () => void }[]>();
  function notify(record: ExportRecord) {
    const card = cardOf(record);
    for (const write of clients.get(record.sessionId) ?? []) write({ id: record.id, card });
    for (const entry of sessionRefreshes.get(record.sessionId) ?? []) entry.fn();
  }
  function duplicate(record: ExportRecord, key: string) {
    if (record.requestKeys?.includes(key)) return true;
    record.requestKeys = [...(record.requestKeys ?? []).slice(-127), key];
    return false;
  }
  function assertCurrent(record: ExportRecord) {
    if (!store.isCurrent(record)) fail('STALE_VERSION', '作品已更新，请重新打开。', 409);
  }
  async function activeRecord(id: string) {
    const record = owned(id);
    const state = await kernel.service.getSessionState(record.sessionId);
    const latest = store.isCurrent(record) ? record : owned(id);
    if (!record.anchorMessageId || !state.activeBranch.some((message) => message.id === record.anchorMessageId)) {
      invalidate(latest);
      fail('STALE_SOURCE', '来源已撤回，请重新选择。', 409);
    }
    return latest;
  }
  async function sourcePreview(id: string) {
    const record = await activeRecord(id);
    return {
      id: record.id,
      state: record.state,
      anchorMessageId: record.anchorMessageId,
      total: record.sourceTotal,
      note: record.sourceNote,
      proposalVersion: record.proposal?.version ?? 1,
      sources: record.sources,
    };
  }

  async function confirm(id: string, request: ConfirmRequest) {
    const record = await activeRecord(id);
    let selection = request.selection;
    if (duplicate(record, request.idempotencyKey)) return { record: summaryOf(record), duplicate: true };
    if (!record.proposal) fail('NO_PROPOSAL', '没有可确认的提案。', 409);
    if (!selection.mode && record.proposal.data.mode) selection = { ...selection, mode: record.proposal.data.mode };
    if (record.job) fail('BUSY', '这次导出正在生成，请稍候。', 409);
    if (request.proposalVersion !== record.proposal.version) {
      fail('STALE_VERSION', '提案已被修改，请查看最新版本后再确认。', 409);
    }
    if (new Set(selection.points.map((p) => p.id)).size !== selection.points.length)
      fail('DUPLICATE_POINT', '要点编号不能重复。', 400);
    const enabledPoints = selection.points.filter((point) => point.enabled);
    if (!enabledPoints.length) fail('NO_POINTS', '请至少保留一个要点。', 400);
    // 只允许使用提案里出现过的材料编号；新增资料必须重新展示选择。
    const allowedRefs = new Set(record.sourceRefs);
    for (const point of enabledPoints) {
      for (const ref of point.refs) {
        if (!allowedRefs.has(ref)) fail('REF_NOT_ALLOWED', `材料 ${ref} 不在本次提案范围内，请重新选择。`, 400);
      }
    }
    const set = await freezeSources(record, selection);
    assertCurrent(record);
    let brief;
    try {
      brief = briefFromSelection(record.id, set, selection, record.proposal.data.cautions, record.anchorMessageId);
    } catch (error) {
      fail('NO_MATERIAL', error instanceof Error ? error.message : '所选要点没有可用的材料。', 400);
    }
    const chat = request.chat;
    selectedChat(chat);
    record.chat = chat;
    record.selection = selection;
    record.pendingBrief = brief;
    record.state = 'designing';
    record.stage = 'designing';
    record.error = undefined;
    record.exported = false;
    const version = (record.versions.at(-1)?.version ?? 0) + 1;
    startJob(record, {
      id: randomUUID(),
      controller: new AbortController(),
      exportId: id,
      kind: 'design',
      version,
      startedAt: Date.now(),
    });
    return { record: summaryOf(record), duplicate: false };
  }
  async function revise(id: string, request: ReviseRequest) {
    const record = await activeRecord(id);
    if (duplicate(record, request.idempotencyKey)) return summaryOf(record);
    if (record.job) fail('BUSY', '这次导出正在生成，请先等待或取消。', 409);
    if (!record.currentVersion || !record.specs[String(record.currentVersion)])
      fail('NO_VERSION', '没有可修改的版本。', 409);
    if (request.baseVersion !== record.currentVersion) fail('STALE_VERSION', '作品已更新，请刷新后再修改。', 409);
    selectedChat(request.chat);
    record.chat = request.chat;
    if (
      request.sceneIds.some((id) => !record.specs[String(request.baseVersion)].scenes.some((scene) => scene.id === id))
    ) {
      fail('NO_SCENE', '要修改的场景已不存在。', 409);
    }
    const version = (record.versions.at(-1)?.version ?? 0) + 1;
    const job: Job = {
      id: randomUUID(),
      controller: new AbortController(),
      exportId: id,
      kind: 'revise',
      version,
      startedAt: Date.now(),
      sceneIds: request.sceneIds,
      instruction: request.instruction,
      baseVersion: request.baseVersion,
    };
    record.state = 'designing';
    record.stage = 'designing';
    record.error = undefined;
    record.exported = false;
    startJob(record, job);
    return summaryOf(owned(id));
  }

  function cancel(id: string) {
    const record = owned(id);
    jobs.stop(record);
    if (record.state === 'designing' || record.state === 'preparing_assets') {
      record.state = 'cancelled';
      record.stage = undefined;
      save(record);
      notify(record);
    }
    return summaryOf(owned(id));
  }
  async function patch(id: string, request: PatchRequest) {
    const record = await activeRecord(id);
    if (duplicate(record, request.idempotencyKey)) return summaryOf(record);
    await patchVersion(store, record, request);
    notify(record);
    return summaryOf(record);
  }
  async function restore(id: string, request: RestoreRequest) {
    const record = await activeRecord(id);
    if (record.currentVersion !== request.baseVersion) fail('STALE_VERSION', '作品已更新，请重新打开。', 409);
    if (record.job) fail('BUSY', '这次导出正在生成，请先等待或取消。', 409);
    if (!record.specs[String(request.version)]) fail('NO_VERSION', '该版本已不存在。', 404);
    let base = record.versions.find((entry) => entry.version === request.version);
    while (base?.basedOn && base.basedOn < base.version) {
      const parent: number = base.basedOn;
      base = record.versions.find((entry) => entry.version === parent);
    }
    const approved = base && record.approvedVersions?.[String(base.version)];
    if (!approved) fail('NO_BRIEF', '该版本没有可恢复的选材记录。', 409);
    record.brief = approved;
    record.selection = {
      audience: approved.audience,
      question: approved.question,
      direction: approved.direction,
      instruction: approved.instruction,
      mode: approved.mode ?? 'story',
      points: approved.points.map((point) => ({
        id: point.id,
        title: point.title,
        enabled: true,
        refs: point.materials.map((material) => material.ref),
      })),
    };
    record.lockedRefs = [...new Set(approved.points.flatMap((point) => point.materials.map((item) => item.ref)))];
    record.stage = 'delivering';
    record.currentVersion = request.version;
    record.state = 'ready_to_preview';
    record.error = undefined;
    record.exported = false;
    save(record);
    notify(record);
    return summaryOf(record);
  }
  async function assetFile(id: string, version: number, assetId: string) {
    return resolveAsset(await activeRecord(id), version, assetId);
  }
  function compiled(id: string, request: CompiledRequest) {
    const record = owned(id);
    if (
      record.job ||
      !['ready_to_preview', 'ready'].includes(record.state) ||
      request.version !== record.currentVersion
    )
      return summaryOf(record);
    const meta = record.versions.find((entry) => entry.version === request.version);
    if (!meta) fail('NO_VERSION', '版本不存在。', 404);
    if (
      record.state === 'ready' &&
      meta.bytes === request.bytes &&
      JSON.stringify(meta.checks) === JSON.stringify(request.checks)
    )
      return summaryOf(record);
    meta.bytes = request.bytes;
    meta.checks = request.checks;
    record.state = 'ready';
    record.stage = undefined;
    record.exported = true;
    if (record.error?.code === 'BROWSER_COMPILE_FAILED') record.error = undefined;
    if (record.stats) delete record.stats.failedStage;
    record.stats = {
      ...(record.stats ?? { modelCalls: 0 }),
      bytes: request.bytes,
      imageCount: request.imageCount,
      checks: request.checks,
    };
    save(record);
    notify(record);
    return summaryOf(record);
  }

  // 浏览器端编译失败单独记录，不覆盖已有的有效版本，也不伪装为服务端成功。
  function clientError(id: string, input: { version: number; message: string }) {
    const record = owned(id);
    if (record.job || record.currentVersion !== input.version || !['ready_to_preview', 'ready'].includes(record.state))
      return summaryOf(record);
    record.state = 'ready_to_preview';
    record.stage = undefined;
    record.exported = false;
    record.error = {
      code: 'BROWSER_COMPILE_FAILED',
      message: input.message || '浏览器端编译或版面检查失败。',
      retryable: true,
      failedStage: 'compile',
    };
    if (record.stats) record.stats.failedStage = 'compile';
    save(record);
    notify(record);
    return summaryOf(record);
  }

  function remove(id: string) {
    const row = db.prepare('SELECT session FROM export_proposals WHERE id=?').get(id);
    if (!row) return { ok: true as const };
    const session = String(row.session);
    jobs.stopById(id);
    store.forget(id, session);
    rmSync(join(TEMP_ROOT, id), { recursive: true, force: true });
    for (const entry of sessionRefreshes.get(session) ?? []) entry.fn();
    for (const write of clients.get(session) ?? []) write({ id });
    return { ok: true as const };
  }
  function invalidate(record: ExportRecord) {
    jobs.stop(record);
    record.state = 'stale';
    record.stage = undefined;
    record.error = { code: 'STALE_SOURCE', message: '来源已撤回或切换了分支，请重新选择。' };
    save(record);
    notify(record);
  }
  const unsubscribe = kernel.service.events.onAny((event) => {
    if (event.type !== 'session_deleted' && event.type !== 'branch_switched') return;
    const session = event.sessionId;
    const rows = db.prepare('SELECT id,anchor FROM export_proposals WHERE session=?').all(session);
    if (event.type === 'session_deleted') {
      for (const row of rows) remove(String(row.id));
      return;
    }
    if (!rows.length) return;
    void kernel.service
      .getSessionState(session)
      .then((state) => {
        const ids = new Set(state.activeBranch.map((message) => message.id));
        for (const row of rows) {
          if (ids.has(String(row.anchor))) continue;
          const record = loadForScan(String(row.id));
          if (record && record.state !== 'stale') invalidate(record);
        }
      })
      .catch((error) => console.error('导出来源检查失败', error));
  });

  for (const row of db.prepare('SELECT id FROM export_proposals').all()) {
    const record = loadForScan(String(row.id));
    if (!record) continue;
    store.index(record);

    if (record.job || record.state === 'designing' || record.state === 'preparing_assets') {
      record.job = undefined;
      record.pendingBrief = undefined;
      record.stage = undefined;
      if (record.currentVersion) {
        record.state = 'ready_to_preview';
        record.warning = '上次生成被服务重启中断，已保留之前的版本；如需更新请重新发起。';
      } else {
        record.state = 'failed';
        record.error = {
          code: 'INTERRUPTED',
          message: '服务重启中断了这次生成，没有自动重试；可点击重试，已完成的选材会保留。',
          retryable: true,
        };
      }
      save(record);
    }
  }

  const cleanup = setInterval(() => {
    const cutoff = Date.now() - TTL;
    for (const row of db.prepare('SELECT id, updated FROM export_proposals').all() as {
      id: string;
      updated: number;
    }[]) {
      if (Number(row.updated) >= cutoff) continue;
      try {
        const record = loadForScan(row.id);
        if (record && !record.job) remove(record.id);
      } catch (error) {
        console.error('导出记录清理失败', row.id, error instanceof Error ? error.name : '未知错误');
      }
    }
  }, 3600 * 1000);
  cleanup.unref();

  // 导出状态变化时通知正在订阅该对话的流，刷新轻量卡片。
  function onSessionChange(sessionId: string, refresh: () => void) {
    const entry = { fn: refresh };
    sessionRefreshes.set(sessionId, [...(sessionRefreshes.get(sessionId) ?? []), entry]);
    return () => {
      const list = sessionRefreshes.get(sessionId)?.filter((item) => item !== entry) ?? [];
      if (list.length) sessionRefreshes.set(sessionId, list);
      else sessionRefreshes.delete(sessionId);
    };
  }

  function subscribe(sessionId: string, res: Response) {
    const write = openEvents<{ id: string; card?: ExportCard }>(res);
    const set = clients.get(sessionId) ?? new Set();
    set.add(write);
    clients.set(sessionId, set);
    for (const card of listForSession(sessionId)) write({ id: card.id, card });
    res.once('close', () => {
      set.delete(write);
      if (!set.size) clients.delete(sessionId);
    });
  }

  function close() {
    clearInterval(cleanup);
    unsubscribe();
    jobs.close();
  }

  return {
    exportTool,
    cardForTool,
    onSessionChange,
    prepare,
    getRecord: activeRecord,
    listForSession,
    sourcePreview,
    confirm,
    revise,
    cancel,
    patch,
    repropose,
    restore,
    assetFile,
    compiled,
    clientError,
    remove,
    subscribe,
    close,
  };
}

export type ExportService = ReturnType<typeof createExportService>;
