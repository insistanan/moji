import type { ReferenceInboxSkipReason } from '../session-repository.ts';
import type { Sql } from './database.ts';

/** 消息是否仍位于该会话当前活动分支。 */
export async function activeBranchHasMessage(sql: Sql, sessionId: string, messageId: string): Promise<boolean> {
  const result = await sql.query(
    `WITH RECURSIVE branch(id,parent_id) AS (
       SELECT m.id,m.parent_id FROM sessions s JOIN messages m
         ON m.id=s.body->>'activeLeafId' AND m.session_id=s.id WHERE s.id=$1
       UNION ALL
       SELECT m.id,m.parent_id FROM messages m JOIN branch b ON b.parent_id=m.id WHERE m.session_id=$1
     ) SELECT 1 FROM branch WHERE id=$2 LIMIT 1`,
    [sessionId, messageId]
  );
  return !!result.rowCount;
}

/** 把已过期、跨分支代次或来源运行失败的待投递项标记为失效，返回跳过的原因。 */
export async function expireReferenceInbox(
  sql: Sql,
  sessionId: string,
  now: number
): Promise<Array<{ itemId: string; reason: ReferenceInboxSkipReason }>> {
  const rows = (
    await sql.query<{ id: string; reason: ReferenceInboxSkipReason }>(
      `WITH stale AS (
         SELECT i.id,CASE
           WHEN i.expires_at <= $2 THEN 'expired'
           WHEN i.branch_version <> s.branch_version THEN 'branch_switched'
           WHEN r.body->>'status' IN ('failed','cancelled') THEN 'source_run_failed'
         END AS reason
         FROM reference_inbox i JOIN sessions s ON s.id=i.session_id
         LEFT JOIN runs r ON r.id=i.source_run_id AND r.session_id=i.session_id
         WHERE i.session_id=$1 AND i.status='pending'
           AND (i.expires_at <= $2 OR i.branch_version <> s.branch_version OR r.body->>'status' IN ('failed','cancelled'))
       ) UPDATE reference_inbox i
         SET status=CASE WHEN stale.reason='expired' THEN 'expired' ELSE 'stale' END,reason=stale.reason
         FROM stale WHERE i.id=stale.id RETURNING i.id,stale.reason`,
      [sessionId, now]
    )
  ).rows;
  return rows.map((row) => ({ itemId: row.id, reason: row.reason }));
}
