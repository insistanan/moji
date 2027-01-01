import { ZodError } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { AgentServiceError } from '@agent/errors.ts';
import {
  exportCardSchema,
  exportRecordSchema,
  type ExportSummary,
  type ExportCard,
  type ExportRecord,
} from '@shared/export/protocol.ts';
import { mergeVisualClues } from '@shared/visual/visuals.ts';
export function fail(code: string, message: string, status = 400): never {
  throw new AgentServiceError(code, message, status);
}

function proposalSubtitle(sources: { ref: string; kind: string }[], refs: string[]) {
  const byRef = new Map(sources.map((item) => [item.ref, item]));
  const picked = refs.map((ref) => byRef.get(ref)).filter((item): item is { ref: string; kind: string } => !!item);
  const text = picked.filter((item) => item.kind === 'text' || item.kind === 'link').length;
  const images = picked.filter((item) => item.kind === 'image').length;
  return [text ? `${text} 段材料` : '', images ? `${images} 张图` : ''].filter(Boolean).join(' · ') || '材料';
}

export function cardOf(record: ExportRecord): ExportCard {
  const proposal = record.state === 'stale' ? undefined : record.proposal?.data;
  const pending = record.state === 'awaiting_selection' && !!proposal;
  const version = record.versions.at(-1);
  const visible = record.specs[String(record.currentVersion)];
  const sourcesByRef = new Map(record.sources.map((item) => [item.ref, item]));
  const pointVisuals = proposal?.points.map((point) =>
    mergeVisualClues(point.refs.map((ref) => sourcesByRef.get(ref)?.visuals))
  );
  return exportCardSchema.parse({
    id: record.id,
    sessionId: record.sessionId,
    anchorMessageId: record.anchorMessageId,
    state: record.state,
    ...(record.stage ? { stage: record.stage } : {}),
    origin: record.origin,
    proposalVersion: record.proposal?.version ?? 1,
    title: (visible?.title ?? version?.note ?? proposal?.direction ?? '网页设计').slice(0, 120),
    ...(proposal?.audience ? { audience: proposal.audience } : {}),
    ...(proposal?.direction ? { direction: proposal.direction } : {}),
    ...(proposal?.question ? { question: proposal.question } : {}),
    ...(proposal?.mode ? { mode: proposal.mode } : {}),
    ...(pending ? { pending: true, prompt: proposal.question || '想让读者先看到哪一面？' } : {}),
    ...(proposal
      ? {
          subtitles: proposal.points.map((point) => proposalSubtitle(record.sources, point.refs)),
          ...(pointVisuals?.some((clues) => clues.length) ? { pointVisuals } : {}),
          pointTitles: proposal.points.map((point) => point.title),
          preferred: proposal.points.flatMap((point, index) => (point.suggested ? [index] : [])),
        }
      : {}),
    ...(proposal?.cautions?.length ? { notes: proposal.cautions.map((item) => item.text) } : {}),
    ...(proposal
      ? {
          sources: proposal.points
            .flatMap((point) => point.refs)
            .slice(0, 8)
            .map((ref) => {
              const source = record.sources.find((item) => item.ref === ref);
              return { id: ref, name: source ? `${source.role} · ${source.summary}`.slice(0, 120) : ref };
            }),
        }
      : {}),
    points: proposal?.points.length ?? 0,
    enabled: record.selection?.points.filter((p) => p.enabled).length ?? 0,
    currentVersion: record.currentVersion,
    updatedAt: record.updatedAt,
  });
}
export function summaryOf(record: ExportRecord): ExportSummary {
  return { ...cardOf(record), ...(record.error ? { error: record.error } : {}) };
}
export function createExportStore(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS export_proposals (
      id TEXT PRIMARY KEY, session TEXT NOT NULL, anchor TEXT, state TEXT NOT NULL,
      updated INTEGER NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS export_session ON export_proposals(session, updated);
  `);
  const summaries = new Map<string, Map<string, ExportSummary>>();
  const getStmt = db.prepare('SELECT data FROM export_proposals WHERE id=?');
  const insert = db.prepare(
    'INSERT INTO export_proposals(id,session,anchor,state,updated,created,data) VALUES(?,?,?,?,?,?,?)'
  );
  const update = db.prepare(
    'UPDATE export_proposals SET state=?, updated=?, data=? WHERE id=? AND session=? AND updated=?'
  );
  const remove = db.prepare('DELETE FROM export_proposals WHERE id=?');
  const cards = new Map<string, Map<string, ExportCard>>();
  function index(record: ExportRecord) {
    const list = summaries.get(record.sessionId) ?? new Map<string, ExportSummary>();
    if (record.state === 'stale') list.delete(record.id);
    else list.set(record.id, summaryOf(record));
    if (list.size) summaries.set(record.sessionId, list);
    else summaries.delete(record.sessionId);
    if (!record.toolRunId || !record.toolCallId) return;
    const session = cards.get(record.sessionId) ?? new Map<string, ExportCard>();
    session.set(JSON.stringify([record.toolRunId, record.toolCallId]), cardOf(record));
    cards.set(record.sessionId, session);
  }
  function cardForTool(sessionId: string, runId: string, callId: string) {
    return cards.get(sessionId)?.get(JSON.stringify([runId, callId]));
  }
  const latest = db.prepare('SELECT updated FROM export_proposals WHERE id=?');
  function isCurrent(record: ExportRecord) {
    return latest.get(record.id)?.updated === record.updatedAt;
  }
  function load(id: string) {
    const row = getStmt.get(id);
    if (!row) return undefined;
    const value = JSON.parse(String(row.data));
    // 旧版仅存了集合指纹的前 16 位，不能据此放宽选材范围。
    if (value && typeof value.sourceFingerprint === 'string' && value.sourceFingerprint.length === 16) {
      value.state = 'stale';
      delete value.sourceSnapshot;
      delete value.job;
    }
    return exportRecordSchema.parse(value);
  }
  function loadForScan(id: string) {
    try {
      return load(id);
    } catch (error) {
      if (!(error instanceof ZodError || error instanceof SyntaxError)) throw error;
      console.error('导出记录格式不兼容，已保留原始记录：', id);
      return undefined;
    }
  }
  function owned(id: string) {
    const record = load(id);
    if (!record) fail('EXPORT_NOT_FOUND', '未找到这次导出，可能已被移除。', 404);
    if (record.state === 'stale') fail('STALE_SOURCE', '来源已失效，请从当前对话重新选择。', 409);
    return record;
  }
  function save(record: ExportRecord, create = false) {
    const previous = record.updatedAt;
    const updatedAt = Math.max(Date.now(), previous + 1);
    const data = JSON.stringify(exportRecordSchema.parse({ ...record, updatedAt }));
    if (create)
      insert.run(record.id, record.sessionId, record.anchorMessageId, record.state, updatedAt, record.createdAt, data);
    else if (!update.run(record.state, updatedAt, data, record.id, record.sessionId, previous).changes) {
      fail('STALE_VERSION', '导出已更新或移除，请重新打开。', 409);
    }
    record.updatedAt = updatedAt;
    index(record);
  }
  function forget(id: string, sessionId: string) {
    remove.run(id);
    const list = summaries.get(sessionId);
    list?.delete(id);
    if (!list?.size) summaries.delete(sessionId);
    const entries = cards.get(sessionId);
    if (!entries) return;
    for (const [key, card] of entries) if (card.id === id) entries.delete(key);
    if (!entries.size) cards.delete(sessionId);
  }
  function listForSession(session: string) {
    return Array.from(summaries.get(session)?.values() ?? []).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  return { loadForScan, owned, save, forget, listForSession, cardForTool, index, isCurrent };
}
export type ExportStore = ReturnType<typeof createExportStore>;
