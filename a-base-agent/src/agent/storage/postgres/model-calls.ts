import type { ModelCallQuery, ModelCallPage, ModelCallRecord, TokenUsage } from '#agent/protocol/types.ts';
import { upgradeStoredSelection } from '../protocol-upgrade.ts';
import { resolveModelCallPagination } from '../session-repository.ts';
import type { Sql } from './database.ts';

export async function modelCalls(sql: Sql, query: ModelCallQuery): Promise<ModelCallPage> {
  const { after, limit } = resolveModelCallPagination(query);
  const { sessionId, includeDescendants = false, runId, rootRunId, kind } = query;
  const result = await sql.query<{
    calls: (ModelCallRecord & { cursor: number })[];
    usage: TokenUsage;
    missing: number;
  }>(
    `WITH RECURSIVE scope AS (
    SELECT id FROM sessions WHERE id=$1 UNION SELECT s.id FROM sessions s JOIN scope ON s.body#>>'{subagent,parentSessionId}'=scope.id WHERE $2
  ), calls AS (
    SELECT id,body->'call' AS item,body#>'{call,usage}' AS usage FROM session_events
    WHERE event_type='model_call_finished' AND ($1::text IS NULL OR session_id IN(SELECT id FROM scope))
    AND ($3::text IS NULL OR body#>>'{call,runId}'=$3) AND ($4::text IS NULL OR body#>>'{call,rootRunId}'=$4) AND ($5::text IS NULL OR body#>>'{call,kind}'=$5)
  ), page AS (SELECT id,item FROM calls WHERE id>$6 ORDER BY id LIMIT $7)
  SELECT COALESCE((SELECT jsonb_agg(item||jsonb_build_object('cursor',id) ORDER BY id) FROM page),'[]') AS calls,
  jsonb_build_object('inputTokens',COALESCE(SUM((usage->>'inputTokens')::bigint),0),
  'outputTokens',COALESCE(SUM((usage->>'outputTokens')::bigint),0),
  'cacheReadTokens',COALESCE(SUM((usage->>'cacheReadTokens')::bigint),0),
  'cacheWriteTokens',COALESCE(SUM((usage->>'cacheWriteTokens')::bigint),0),
  'reasoningTokens',COALESCE(SUM((usage->>'reasoningTokens')::bigint),0),'accounting','inclusive') AS usage,
  (COUNT(*) FILTER(WHERE usage IS NULL OR usage='null' OR item->>'usageComplete'='false'))::int AS missing FROM calls`,
    [sessionId, includeDescendants, runId, rootRunId, kind, after, limit + 1]
  );
  const row = result.rows[0];
  const calls = row.calls.slice(0, limit).map(upgradeStoredSelection);
  return {
    calls,
    nextCursor: calls.at(-1)?.cursor ?? after,
    hasMore: row.calls.length > limit,
    totalUsage: row.usage,
    unreportedCalls: row.missing,
  };
}
