import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentEvent, AgentEventEnvelope, AgentEventFilter, StoredRunEvent } from '#agent/protocol/types.ts';
import { upgradeStoredEvent } from '#agent/storage/protocol-upgrade.ts';
import type { RawEventRow } from './codecs.ts';
import type { StatementCache } from './statement-cache.ts';

export function insertSessionEvent<E extends AgentEvent<any>>(
  statements: StatementCache,
  sessionId: string,
  event: E,
  payload = JSON.stringify(event),
  timestamp = Date.now(),
  run?: { runId: string; seq: number }
): E & { eventId: string; sessionId: string; timestamp: number; cursor: number } {
  const eventId = randomUUID();
  const result = statements
    .get(
      'INSERT INTO session_events (event_id, session_id, event_type, payload_json, created_at, run_id, run_seq) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .run(eventId, sessionId, event.type, payload, timestamp, run?.runId ?? null, run?.seq ?? null);
  return { ...event, eventId, sessionId, timestamp, cursor: Number(result.lastInsertRowid) };
}

/** 直接从唯一索引读序号，同批次前序写入可见，回滚后也不需要同步内存计数。 */
export function writeRunEvent<E extends AgentEvent<any>>(
  statements: StatementCache,
  sessionId: string,
  runId: string,
  event: E
): E & { eventId: string; sessionId: string; timestamp: number; cursor: number } {
  const row = statements.get('SELECT COALESCE(MAX(run_seq),0)+1 AS seq FROM session_events WHERE run_id=?').get(runId)!;
  return insertSessionEvent(statements, sessionId, event, JSON.stringify(event), Date.now(), {
    runId,
    seq: Number(row.seq),
  });
}

/**
 * 当前最大游标。读取 sqlite_sequence 而不是 MAX(id)：AUTOINCREMENT 的计数不会因删除行而回退，
 * 因此即使删除了会话，游标也保持单调递增。
 */
export function getEventCursor(statements: StatementCache): number {
  return (
    statements
      .get("SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'session_events'), 0) AS cursor")
      .get() as { cursor: number }
  ).cursor;
}

function readEventRows<TState>(
  db: DatabaseSync,
  sql: string,
  params: (string | number)[]
): AgentEventEnvelope<TState>[] {
  const rows = db.prepare(sql).all(...params) as unknown as Array<{
    id: number;
    event_id: string;
    session_id: string;
    payload_json: string;
    created_at: number;
  }>;
  return rows.map((row) => ({
    ...upgradeStoredEvent(JSON.parse(row.payload_json) as AgentEvent<TState>),
    eventId: row.event_id,
    sessionId: row.session_id,
    timestamp: row.created_at,
    cursor: row.id,
  }));
}

/**
 * 游标之后的公共持久事件（按 id 升序），每条附带 eventId、sessionId、timestamp 与 cursor。
 * limit 默认 1000，与 SSE 补发的上限一致。
 */
export function getEventsAfter<TState>(
  db: DatabaseSync,
  cursor: number,
  limit: number,
  filter: AgentEventFilter
): AgentEventEnvelope<TState>[] {
  const clauses = ['id > ?'];
  const params: Array<string | number> = [cursor];
  if (filter.sessionId) {
    clauses.push('session_id = ?');
    params.push(filter.sessionId);
  }
  if (filter.runId) {
    clauses.push(`COALESCE(json_extract(payload_json, '$.runId'), json_extract(payload_json, '$.message.runId'),
      json_extract(payload_json, '$.call.runId'), json_extract(payload_json, '$.task.runId')) = ?`);
    params.push(filter.runId);
  }
  if (filter.types?.length) {
    clauses.push(`event_type IN (${filter.types.map(() => '?').join(',')})`);
    params.push(...filter.types);
  }
  return readEventRows<TState>(db, `SELECT * FROM session_events WHERE ${clauses.join(' AND ')} ORDER BY id LIMIT ?`, [
    ...params,
    limit,
  ]);
}

export function getSubscriptionEventsAfter<TState>(
  db: DatabaseSync,
  sessionId: string,
  cursor: number,
  limit: number
): AgentEventEnvelope<TState>[] {
  // 两个有序索引各自最多取 limit 个游标；UNION 只在这些游标上去重，不扫描其他会话的运行内容。
  return readEventRows<TState>(
    db,
    `
    WITH local_ids AS (
      SELECT id FROM session_events WHERE session_id = ? AND id > ? ORDER BY id LIMIT ?
    ), lifecycle_ids AS (
      SELECT id FROM session_events WHERE id > ?
      AND event_type IN ('session_created', 'session_updated', 'session_deleted')
      ORDER BY id LIMIT ?
    ), page AS (
      SELECT id FROM local_ids UNION SELECT id FROM lifecycle_ids ORDER BY id LIMIT ?
    )
    SELECT e.* FROM page JOIN session_events e ON e.id = page.id ORDER BY e.id
  `,
    [sessionId, cursor, limit, cursor, limit, limit]
  );
}

/** 会话最近的运行追踪事件，结果按时间正序返回。 */
export function getSessionEvents(statements: StatementCache, sessionId: string, limit: number): StoredRunEvent[] {
  // 先按 id 倒序取最近 N 条，再反转为正序。
  const rows = statements
    .get(`
      SELECT id, run_id, session_id, run_seq AS seq, event_type AS type, payload_json, created_at
      FROM session_events
      WHERE session_id = ? AND run_seq IS NOT NULL
      ORDER BY id DESC LIMIT ?
    `)
    .all(sessionId, limit) as unknown as RawEventRow[];

  return rows.reverse().map((r) => ({
    id: r.id,
    runId: r.run_id,
    sessionId: r.session_id,
    seq: r.seq,
    type: r.type,
    payload: upgradeStoredEvent(JSON.parse(r.payload_json) as AgentEvent<unknown>),
    createdAt: r.created_at,
  }));
}
