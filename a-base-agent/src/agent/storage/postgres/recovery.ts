import { randomUUID } from 'node:crypto';
import type {
  AgentError,
  AgentEvent,
  InternalMessage,
  RunRecord,
  RunStatus,
  TokenUsage,
} from '#agent/protocol/types.ts';
import type { NewMessage } from '../session-repository.ts';
import { classifyInterruptedRun, interruptedToolCalls } from '../interrupted-run.ts';
import { modelCalls } from './model-calls.ts';
import type { Sql } from './database.ts';

/** 持有数据库独占实例锁后，仅修复未收尾的运行。审批快照完整时保持挂起。 */
export async function recover(
  sql: Sql,
  insertMessage: (sql: Sql, msg: NewMessage) => Promise<InternalMessage>,
  insertEvent: (sql: Sql, id: string, event: AgentEvent, runId: string) => Promise<unknown>,
  finish: (sql: Sql, id: string, status: RunStatus, usage: TokenUsage, error?: AgentError) => Promise<void>
) {
  const interrupted = await sql.query<{
    body: RunRecord;
    leaf: InternalMessage | null;
  }>(`SELECT r.body,m.body AS leaf FROM runs r JOIN sessions s ON s.id=r.session_id
    LEFT JOIN messages m ON m.id=s.body->>'activeLeafId' AND m.body->>'runId'=r.id
    WHERE r.body->>'status'='running' OR (r.body->>'status'='waiting_approval' AND NOT EXISTS(SELECT FROM pending_approvals p WHERE p.run_id=r.id))`);
  for (const { body: run, leaf } of interrupted.rows) {
    const { id, sessionId } = run;
    const intents = await sql.query<{ call_id: string; name: string; read_only: boolean; status: string }>(
      `SELECT call_id,name,read_only,status FROM tool_executions WHERE run_id=$1 AND assistant_id=$2 AND status IN ('pending_approval','in_flight')`,
      [id, leaf?.id]
    );
    await sql.query(
      `UPDATE tool_executions SET status='interrupted',finished_at=$2 WHERE run_id=$1 AND status IN ('pending_approval','in_flight')`,
      [id, Date.now()]
    );
    const intentsByCall = new Map(intents.rows.map((intent) => [intent.call_id, intent]));
    const calls = interruptedToolCalls(leaf, intentsByCall);
    const { content, error } = classifyInterruptedRun(
      calls.map((call) => {
        const intent = intentsByCall.get(call.id);
        return {
          toolCallId: call.id,
          calledToolName: call.name,
          ...(intent
            ? {
                intent: {
                  toolName: intent.name,
                  readOnly: intent.read_only,
                  inFlight: intent.status === 'in_flight',
                },
              }
            : {}),
        };
      }),
      { reliableJournal: true }
    );
    if (calls.length) {
      const message = await insertMessage(sql, {
        id: randomUUID(),
        sessionId,
        runId: id,
        role: 'tool',
        createdAt: Date.now(),
        content,
      });
      await insertEvent(sql, sessionId, { type: 'message_committed', message }, id);
    }
    const usage = (await modelCalls(sql, { sessionId, runId: id, limit: 1 })).totalUsage;
    await finish(sql, id, 'failed', usage, error);
  }
  const terminal = await sql.query<{ body: RunRecord; reported: boolean | null; finished: boolean | null }>(
    `WITH terminal AS (
       SELECT session_id, COALESCE(run_id,body->>'runId') AS target_id,
              bool_or(event_type='run_error') AS reported, bool_or(event_type='run_finished') AS finished
       FROM session_events WHERE event_type IN ('run_error','run_finished')
       GROUP BY session_id, target_id
     )
     SELECT r.body, t.reported, t.finished FROM runs r
     LEFT JOIN terminal t ON t.session_id=r.session_id AND t.target_id=r.id
     WHERE r.body->>'status' IN ('completed','failed','cancelled')
       AND (t.finished IS NOT TRUE OR (r.body->>'error' IS NOT NULL AND t.reported IS NOT TRUE))
     ORDER BY (r.body->>'endedAt')::bigint, r.id`
  );
  for (const { body: run, reported, finished } of terminal.rows) {
    const { id: runId, sessionId, status, error } = run;
    if (error && !reported) {
      await insertEvent(sql, sessionId, { type: 'run_error', runId, error }, runId);
    }
    if (!finished) {
      const totalUsage = run.totalUsage ?? (await modelCalls(sql, { sessionId, runId, limit: 1 })).totalUsage;
      await insertEvent(sql, sessionId, { type: 'run_finished', runId, status, totalUsage }, runId);
    }
  }
}
