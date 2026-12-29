import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentError, InternalMessage, RunStatus, TokenUsage } from '#agent/protocol/types.ts';
import { classifyInterruptedRun, interruptedToolCalls } from '#agent/storage/interrupted-run.ts';
import type { NewMessage } from '#agent/storage/session-repository.ts';
import { mapMessage, mapRunRecord, type RawMessageRow, type RawRunRow } from './codecs.ts';
import { writeRunEvent } from './events.ts';
import { queryModelCalls } from './model-calls.ts';
import type { StatementCache } from './statement-cache.ts';
import { transaction } from './write-batch.ts';

export interface SqliteRecoveryContext {
  db: DatabaseSync;
  statements: StatementCache;
  insertMessage: (msg: NewMessage) => InternalMessage;
  writeRunStatus: (runId: string, status: RunStatus, totalUsage: TokenUsage, error?: AgentError) => void;
}

/** 仅在独占打开文件库后调用。补写消息、推进叶子和写入终态在同一事务提交。 */
export function recoverInterruptedRuns(ctx: SqliteRecoveryContext): void {
  const { db, statements, insertMessage, writeRunStatus } = ctx;
  transaction(db, () => {
    // 处于 waiting_approval 但持久待审批快照已丢失的异常孤儿记录，退回 running 纳入中断修复；
    // 具备完整 pending_approvals 快照的运行保留 waiting_approval 状态，供重启后人工审批续跑。
    statements
      .get(`
        UPDATE runs SET status = 'running'
        WHERE status = 'waiting_approval'
          AND NOT EXISTS (SELECT 1 FROM pending_approvals p WHERE p.run_id = runs.id)
      `)
      .run();

    const interrupted = statements
      .get("SELECT id, session_id, tool_journal_enabled FROM runs WHERE status = 'running'")
      .all() as { id: string; session_id: string; tool_journal_enabled: number }[];
    for (const run of interrupted) {
      const sessionId = run.session_id;
      const leaf = statements
        .get('SELECT m.* FROM sessions s JOIN messages m ON m.id = s.active_leaf_id WHERE s.id = ? AND m.run_id = ?')
        .get(sessionId, run.id) as RawMessageRow | undefined;
      const intents = statements
        .get(`
        SELECT tool_call_id, tool_name, read_only, status FROM tool_executions
        WHERE run_id = ? AND assistant_message_id = ? AND status IN ('pending_approval', 'in_flight')
      `)
        .all(run.id, leaf?.id ?? null) as {
        tool_call_id: string;
        tool_name: string;
        read_only: number;
        status: string;
      }[];
      const byCall = new Map(intents.map((intent) => [intent.tool_call_id, intent]));
      statements
        .get(`
        UPDATE tool_executions SET status = 'interrupted', finished_at = ?
        WHERE run_id = ? AND status IN ('pending_approval', 'in_flight')
      `)
        .run(Date.now(), run.id);
      const calls = interruptedToolCalls(leaf?.role === 'assistant' ? mapMessage(leaf) : null, byCall);
      const { content, error } = classifyInterruptedRun(
        calls.map((call) => {
          const intent = byCall.get(call.id);
          return {
            toolCallId: call.id,
            calledToolName: call.name,
            ...(intent
              ? {
                  intent: {
                    toolName: intent.tool_name,
                    readOnly: intent.read_only === 1,
                    inFlight: intent.status === 'in_flight',
                  },
                }
              : {}),
          };
        }),
        { reliableJournal: run.tool_journal_enabled === 1 }
      );
      if (leaf?.role === 'assistant' && content.length) {
        const message = insertMessage({
          id: randomUUID(),
          parentId: leaf.id,
          sessionId,
          runId: run.id,
          role: 'tool',
          content,
          createdAt: Date.now(),
        });
        writeRunEvent(statements, sessionId, run.id, { type: 'message_committed', message });
      }
      const { totalUsage } = queryModelCalls(db, { sessionId, runId: run.id, limit: 1 });
      writeRunStatus(run.id, 'failed', totalUsage, error);
    }

    // 两个终态事件独立追加。旧事件可能只在负载中记录 runId，按运行汇总后分别补缺。
    const unpublished = statements
      .get(`
      WITH terminal AS (
        SELECT session_id, COALESCE(run_id, json_extract(payload_json, '$.runId')) AS target_id,
               MAX(event_type = 'run_error') AS reported, MAX(event_type = 'run_finished') AS finished
        FROM session_events WHERE event_type IN ('run_error', 'run_finished')
        GROUP BY session_id, target_id
      )
      SELECT r.*, t.reported, t.finished FROM runs r
      LEFT JOIN terminal t ON t.session_id = r.session_id AND t.target_id = r.id
      WHERE r.status IN ('completed', 'failed', 'cancelled')
        AND (t.finished IS NOT 1 OR (r.error_json IS NOT NULL AND t.reported IS NOT 1))
      ORDER BY r.ended_at, r.rowid
    `)
      .all() as unknown as Array<RawRunRow & { reported: number | null; finished: number | null }>;
    for (const row of unpublished) {
      const { id: runId, sessionId, status, error, totalUsage } = mapRunRecord(row);
      if (error && !row.reported) {
        writeRunEvent(statements, sessionId, runId, { type: 'run_error', runId, error });
      }
      if (!row.finished) {
        writeRunEvent(statements, sessionId, runId, {
          type: 'run_finished',
          runId,
          status,
          totalUsage: totalUsage ?? queryModelCalls(db, { sessionId, runId, limit: 1 }).totalUsage,
        });
      }
    }
  });
}
