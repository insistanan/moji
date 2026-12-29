import type { InternalMessage } from '#agent/protocol/types.ts';
import {
  mapReferenceInbox,
  requireAnchorRun,
  selectReferencesToEnqueue,
  summarizeReferenceInboxRows,
  type ReferenceAnchorRow,
  type ReferenceIdentityRow,
  type ReferenceInboxRow,
} from '#agent/storage/reference-inbox.ts';
import {
  ReferenceInboxRepositoryError,
  type CommittedMessageBatch,
  type CommitReferenceInboxRequest,
  type CommitReferenceInboxResult,
  type EnqueueReferenceInboxRequest,
  type EnqueueReferenceInboxResult,
  type NewMessage,
  type ReferenceInboxItem,
  type ReferenceInboxSkipReason,
  type ReferenceInboxStatus,
  type ReferenceInboxSummary,
} from '#agent/storage/session-repository.ts';
import { writeRunEvent } from './events.ts';
import type { StatementCache } from './statement-cache.ts';

export interface SqliteReferenceInboxCommitContext {
  statements: StatementCache;
  activeLeafId: (sessionId: string) => string | null;
  branchVersion: (sessionId: string) => number;
  insertMessage: (msg: NewMessage) => InternalMessage;
}

/** 消息是否仍位于该会话当前活动分支。 */
export function activeBranchHasMessage(statements: StatementCache, sessionId: string, messageId: string): boolean {
  const row = statements
    .get(`
      WITH RECURSIVE branch(id, parent_id) AS (
        SELECT m.id, m.parent_id FROM sessions s
        JOIN messages m ON m.id = s.active_leaf_id AND m.session_id = s.id
        WHERE s.id = ?
        UNION ALL
        SELECT m.id, m.parent_id FROM messages m JOIN branch b ON b.parent_id = m.id
        WHERE m.session_id = ?
      )
      SELECT 1 FROM branch WHERE id = ? LIMIT 1
    `)
    .get(sessionId, sessionId, messageId);
  return row !== undefined;
}

/** 把已过期、跨分支代次或来源运行失败的待投递项标记为失效，返回跳过的原因。 */
export function expireReferenceInbox(
  statements: StatementCache,
  sessionId: string,
  now: number
): Array<{ itemId: string; reason: ReferenceInboxSkipReason }> {
  const stale = statements
    .get(`
      SELECT i.id,
        CASE
          WHEN i.expires_at <= ? THEN 'expired'
          WHEN i.branch_version <> s.branch_version THEN 'branch_switched'
          WHEN r.status IN ('failed','cancelled') THEN 'source_run_failed'
          ELSE NULL
        END AS reason
      FROM reference_inbox i
      JOIN sessions s ON s.id = i.session_id
      LEFT JOIN runs r ON r.id = i.source_run_id AND r.session_id = i.session_id
      WHERE i.session_id = ? AND i.status = 'pending'
        AND (i.expires_at <= ? OR i.branch_version <> s.branch_version OR r.status IN ('failed','cancelled'))
      ORDER BY i.received_order
    `)
    .all(now, sessionId, now) as unknown as Array<{ id: string; reason: ReferenceInboxSkipReason }>;
  const update = statements.get(
    `UPDATE reference_inbox SET status = CASE WHEN ? = 'expired' THEN 'expired' ELSE 'stale' END, reason = ?
     WHERE id = ? AND status = 'pending'`
  );
  for (const item of stale) {
    update.run(item.reason, item.reason, item.id);
  }
  return stale.map((item) => ({ itemId: item.id, reason: item.reason }));
}

export function hasPendingReferenceInbox(statements: StatementCache, sessionId: string): boolean {
  return (
    statements.get("SELECT 1 FROM reference_inbox WHERE session_id=? AND status='pending' LIMIT 1").get(sessionId) !==
    undefined
  );
}

export function enqueueReferenceInbox(
  statements: StatementCache,
  request: EnqueueReferenceInboxRequest
): EnqueueReferenceInboxResult {
  const anchor = statements
    .get(`SELECT m.run_id, r.status, r.branch_version, s.branch_version AS current_version
          FROM messages m JOIN sessions s ON s.id=m.session_id
          LEFT JOIN runs r ON r.id=m.run_id AND r.session_id=s.id
          WHERE m.id=? AND m.session_id=?`)
    .get(request.anchorMessageId, request.sessionId) as ReferenceAnchorRow | undefined;
  const { sourceRunId, branchVersion } = requireAnchorRun(anchor, request.sourceRunId);
  if (!activeBranchHasMessage(statements, request.sessionId, request.anchorMessageId)) {
    throw new ReferenceInboxRepositoryError('REFERENCE_ANCHOR_STALE', '参考资料锚点已不在当前活动分支');
  }

  expireReferenceInbox(statements, request.sessionId, Date.now());
  const pending = statements
    .get(
      `SELECT source,reference_key,text FROM reference_inbox
       WHERE session_id=? AND status='pending' AND branch_version=?`
    )
    .all(request.sessionId, branchVersion) as unknown as ReferenceIdentityRow[];
  const receipts = statements
    .get(
      `SELECT source,reference_key,text FROM reference_inbox
       WHERE session_id=? AND anchor_message_id=? AND reference_key IS NOT NULL`
    )
    .all(request.sessionId, request.anchorMessageId) as unknown as ReferenceIdentityRow[];
  const { records, queued, duplicates } = selectReferencesToEnqueue(request, pending, receipts);
  const next = statements
    .get('SELECT COALESCE(MAX(received_order), 0) + 1 AS value FROM reference_inbox WHERE session_id = ?')
    .get(request.sessionId) as { value: number };
  const insert = statements.get(`
    INSERT INTO reference_inbox(
      id,session_id,anchor_message_id,source_run_id,branch_version,source,reference_key,text,
      token_count,received_order,created_at,expires_at,status,reason
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  records.forEach((item, index) => {
    insert.run(
      item.id,
      request.sessionId,
      request.anchorMessageId,
      sourceRunId,
      branchVersion,
      item.source,
      item.key ?? null,
      item.text,
      item.tokenCount,
      next.value + index,
      item.createdAt,
      item.expiresAt,
      item.duplicate ? 'skipped' : 'pending',
      item.duplicate ? 'duplicate' : null
    );
  });
  return { queued, duplicates };
}

export function listPendingReferenceInbox(
  statements: StatementCache,
  sessionId: string,
  now: number,
  branchVersion: (sessionId: string) => number
): ReferenceInboxItem[] {
  if (!hasPendingReferenceInbox(statements, sessionId)) {
    return [];
  }
  expireReferenceInbox(statements, sessionId, now);
  const version = branchVersion(sessionId);
  const rows = statements
    .get(
      `SELECT * FROM reference_inbox
       WHERE session_id = ? AND status = 'pending' AND branch_version = ?
       ORDER BY received_order`
    )
    .all(sessionId, version) as unknown as ReferenceInboxRow[];
  return rows.map(mapReferenceInbox);
}

export function summarizeReferenceInbox(
  statements: StatementCache,
  sessionId: string,
  now: number
): ReferenceInboxSummary {
  expireReferenceInbox(statements, sessionId, now);
  const rows = statements
    .get('SELECT status, reason, token_count, created_at FROM reference_inbox WHERE session_id = ?')
    .all(sessionId) as unknown as Array<{
    status: ReferenceInboxStatus;
    reason: ReferenceInboxSkipReason | null;
    token_count: number;
    created_at: number;
  }>;
  return summarizeReferenceInboxRows(
    rows.map((row) => ({
      status: row.status,
      reason: row.reason,
      tokenCount: row.token_count,
      createdAt: row.created_at,
    })),
    now
  );
}

export function commitReferenceInbox<TState>(
  ctx: SqliteReferenceInboxCommitContext,
  request: CommitReferenceInboxRequest
): CommitReferenceInboxResult<TState> {
  const { statements, activeLeafId, branchVersion, insertMessage } = ctx;
  if (activeLeafId(request.sessionId) !== request.expectedLeafId) {
    throw new ReferenceInboxRepositoryError('REFERENCE_ANCHOR_STALE', '活动分支已变化，放弃本次参考资料提交');
  }
  const skipped = expireReferenceInbox(statements, request.sessionId, Math.max(request.now, Date.now()));
  const currentVersion = branchVersion(request.sessionId);
  const committed: CommittedMessageBatch<TState> = [];
  let parentId: string | null | undefined;
  for (const decision of request.decisions) {
    const row = statements
      .get('SELECT * FROM reference_inbox WHERE id = ? AND session_id = ?')
      .get(decision.itemId, request.sessionId) as ReferenceInboxRow | undefined;
    if (row?.status !== 'pending') {
      continue;
    }
    if (
      row.branch_version !== currentVersion ||
      !activeBranchHasMessage(statements, request.sessionId, row.anchor_message_id)
    ) {
      statements
        .get("UPDATE reference_inbox SET status='stale',reason='anchor_stale' WHERE id=? AND status='pending'")
        .run(row.id);
      skipped.push({ itemId: row.id, reason: 'anchor_stale' });
      continue;
    }
    if (decision.action === 'skip') {
      statements
        .get("UPDATE reference_inbox SET status='skipped',reason=? WHERE id=? AND status='pending'")
        .run(decision.reason, row.id);
      skipped.push({ itemId: row.id, reason: decision.reason });
      continue;
    }
    const message = insertMessage({
      id: decision.messageId,
      ...(parentId !== undefined ? { parentId } : {}),
      sessionId: request.sessionId,
      runId: request.runId,
      role: 'user',
      reference: { source: row.source, ...(row.reference_key !== null ? { key: row.reference_key } : {}) },
      content: [{ type: 'text', text: row.text }],
      createdAt: decision.createdAt,
    });
    committed.push(
      writeRunEvent(statements, request.sessionId, request.runId, { type: 'message_committed' as const, message })
    );
    parentId = message.id;
    statements
      .get("UPDATE reference_inbox SET status='committed',committed_message_id=?,reason=NULL WHERE id=?")
      .run(message.id, row.id);
  }
  for (const input of request.trailingMessages) {
    const message = insertMessage({ ...input, ...(parentId !== undefined ? { parentId } : {}) });
    committed.push(
      writeRunEvent(statements, request.sessionId, request.runId, { type: 'message_committed' as const, message })
    );
    parentId = message.id;
  }
  return { committed, skipped };
}
