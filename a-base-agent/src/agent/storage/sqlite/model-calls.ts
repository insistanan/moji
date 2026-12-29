import type { DatabaseSync } from 'node:sqlite';
import type { ModelCallPage, ModelCallQuery, ModelCallRecord, TokenUsage } from '#agent/protocol/types.ts';
import { upgradeStoredSelection } from '#agent/storage/protocol-upgrade.ts';
import { resolveModelCallPagination } from '#agent/storage/session-repository.ts';

/** 调用账目复用低频持久事件，不另复制一份用量表。汇总包含筛选范围的全部页。 */
export function queryModelCalls(db: DatabaseSync, query: ModelCallQuery): ModelCallPage {
  const { after, limit } = resolveModelCallPagination(query);
  const predicates = ["event_type = 'model_call_finished'"];
  const params: Array<string | number> = [];
  let cte = '';
  if (query.sessionId !== undefined) {
    if (query.includeDescendants) {
      cte = `WITH RECURSIVE scope(id) AS (SELECT id FROM sessions WHERE id = ?
        UNION ALL SELECT child.id FROM sessions child JOIN scope ON json_extract(child.subagent_json, '$.parentSessionId') = scope.id) `;
      params.push(query.sessionId);
      predicates.push('session_id IN (SELECT id FROM scope)');
    } else {
      predicates.push('session_id = ?');
      params.push(query.sessionId);
    }
  }
  for (const field of ['runId', 'rootRunId', 'kind'] as const) {
    if (query[field] !== undefined) {
      predicates.push(`json_extract(payload_json, '$.call.${field}') = ?`);
      params.push(query[field]!);
    }
  }
  const where = predicates.join(' AND ');
  const summary = db
    .prepare(`${cte}SELECT
    COALESCE(SUM(json_extract(payload_json, '$.call.usage.inputTokens')), 0) AS inputTokens,
    COALESCE(SUM(json_extract(payload_json, '$.call.usage.outputTokens')), 0) AS outputTokens,
    COALESCE(SUM(json_extract(payload_json, '$.call.usage.cacheReadTokens')), 0) AS cacheReadTokens,
    COALESCE(SUM(json_extract(payload_json, '$.call.usage.cacheWriteTokens')), 0) AS cacheWriteTokens,
    COALESCE(SUM(json_extract(payload_json, '$.call.usage.reasoningTokens')), 0) AS reasoningTokens,
    COALESCE(SUM(json_extract(payload_json, '$.call.usage') IS NULL OR json_extract(payload_json, '$.call.usageComplete') = 0), 0) AS unreportedCalls
    FROM session_events WHERE ${where}`)
    .get(...params) as unknown as TokenUsage & { unreportedCalls: number };
  const rows = db
    .prepare(`${cte}SELECT id, payload_json FROM session_events WHERE ${where} AND id > ? ORDER BY id LIMIT ?`)
    .all(...params, after, limit + 1) as Array<{ id: number; payload_json: string }>;
  const calls = rows.slice(0, limit).map((row) => ({
    ...upgradeStoredSelection((JSON.parse(row.payload_json) as { call: ModelCallRecord }).call),
    cursor: row.id,
  }));
  const { unreportedCalls, ...totalUsage } = summary;
  return {
    calls,
    nextCursor: calls.at(-1)?.cursor ?? after,
    hasMore: rows.length > limit,
    totalUsage: { ...totalUsage, accounting: 'inclusive' },
    unreportedCalls,
  };
}
