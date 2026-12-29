import { randomUUID } from 'node:crypto';
import type {
  AgentError,
  AgentEvent,
  AgentEventEnvelope,
  AgentEventFilter,
  ImportedSkillRecord,
  InternalMessage,
  ModelCallPage,
  ModelCallQuery,
  RunRecord,
  RunStatus,
  SessionMetaPatch,
  SessionRecord,
  StoredRunEvent,
  SubagentSession,
  TokenUsage,
} from '#agent/protocol/types.ts';
import { ReferenceInboxRepositoryError } from '../session-repository.ts';
import type {
  ApprovalResolvedEvent,
  CommittedMessageBatch,
  CommittedMessageEvent,
  CommitReferenceInboxRequest,
  CommitReferenceInboxResult,
  CreateForkedSessionInput,
  DurablePendingApproval,
  EnqueueReferenceInboxRequest,
  EnqueueReferenceInboxResult,
  NewMessage,
  ReferenceInboxItem,
  ReferenceInboxSkipReason,
  ReferenceInboxStatus,
  ReferenceInboxSummary,
  SessionRepository,
  ToolExecutionIntent,
} from '../session-repository.ts';
import { upgradeStoredEvent, upgradeStoredMessage } from '../protocol-upgrade.ts';
import { PostgresDatabase, type PostgresOptions, type Sql } from './database.ts';
import { modelCalls } from './model-calls.ts';
import { recover } from './recovery.ts';
import { ActiveBranchCache } from '../branch-cache.ts';
import { PostgresMigration } from './migration.ts';
import { activeBranchHasMessage, expireReferenceInbox } from './reference-inbox.ts';
import {
  mapReferenceInbox,
  requireAnchorRun,
  selectReferencesToEnqueue,
  summarizeReferenceInboxRows,
  validateInboxCommit,
  type ReferenceAnchorRow,
  type ReferenceIdentityRow,
  type ReferenceInboxRow,
} from '../reference-inbox.ts';

export async function openPostgresRepository<S = Record<string, unknown>>(options: PostgresOptions) {
  const db = await PostgresDatabase.connect(options);
  try {
    await db.transaction((sql) => recover(sql, insertMessage, insertEvent, finish));
    return new PostgresRepository<S>(db);
  } catch (error) {
    await db.close();
    throw error;
  }
}

async function bodies<T>(sql: Sql, text: string, args: unknown[] = []): Promise<T[]> {
  return (await sql.query<{ body: T }>(text, args)).rows.map((row) => row.body);
}
async function session<S>(sql: Sql, id: string) {
  const [record] = await bodies<SessionRecord<S>>(sql, 'SELECT body FROM sessions WHERE id=$1', [id]);
  if (!record) {
    throw new Error('Session not found: ' + id);
  }
  return record;
}
async function patchSession<S>(sql: Sql, id: string, patch: Partial<SessionRecord<S>>) {
  const [record] = await bodies<SessionRecord<S>>(
    sql,
    'UPDATE sessions SET body=body || $2::jsonb WHERE id=$1 RETURNING body',
    [id, { ...patch, updatedAt: Date.now() }]
  );
  if (!record) {
    throw new Error('Session not found: ' + id);
  }
  return record;
}
async function insertMessage(sql: Sql, msg: NewMessage): Promise<InternalMessage> {
  const parentId = msg.parentId === undefined ? (await session(sql, msg.sessionId)).activeLeafId : msg.parentId;
  const message = { ...msg, parentId };
  await sql.query('INSERT INTO messages(id,session_id,parent_id,body) VALUES($1,$2,$3,$4)', [
    msg.id,
    msg.sessionId,
    parentId,
    message,
  ]);
  await patchSession(sql, msg.sessionId, { activeLeafId: msg.id });
  if (msg.role === 'tool' && parentId && msg.runId) {
    for (const part of msg.content) {
      if (part.type === 'tool_result') {
        await sql.query(
          `UPDATE tool_executions SET status=$4,finished_at=$5 WHERE run_id=$1 AND assistant_id=$2 AND call_id=$3 AND status IN ('pending_approval','in_flight')`,
          [msg.runId, parentId, part.toolCallId, part.isError ? 'failed' : 'completed', msg.createdAt]
        );
      }
    }
  }
  return message;
}

async function insertEvent<E extends AgentEvent>(sql: Sql, sessionId: string, event: E, runId?: string) {
  const timestamp = Date.now(),
    eventId = randomUUID();
  // 普通序列不会回滚，使用事务内计数器使未提交事件不影响断线重放边界。
  const { rows } = await sql.query<{ id: string }>(
    `WITH tick AS (UPDATE event_clock SET cursor=cursor+1 RETURNING cursor)
    INSERT INTO session_events(id,event_id,session_id,event_type,body,created_at,run_id,run_seq)
    SELECT cursor,$1,$2,$3,$4,$5,$6,CASE WHEN $6::text IS NULL THEN NULL ELSE
    (SELECT COALESCE(MAX(run_seq),0)+1 FROM session_events WHERE run_id=$6) END FROM tick RETURNING id`,
    [eventId, sessionId, event.type, event, timestamp, runId ?? null]
  );
  return { ...event, eventId, sessionId, timestamp, cursor: Number(rows[0].id) };
}
async function finish(sql: Sql, id: string, status: RunStatus, totalUsage: TokenUsage, error?: AgentError) {
  await sql.query(
    `UPDATE runs r SET body=r.body || $2::jsonb || jsonb_build_object('leafMessageId',s.body->'activeLeafId') FROM sessions s WHERE r.id=$1 AND s.id=r.session_id`,
    [id, { status, totalUsage, error: error ?? null, endedAt: Date.now() }]
  );
  if (status === 'failed' || status === 'cancelled') {
    await sql.query(
      `UPDATE reference_inbox SET status='stale',reason='source_run_failed'
       WHERE source_run_id=$1 AND status='pending'`,
      [id]
    );
  }
  await sql.query('DELETE FROM pending_approvals WHERE run_id=$1', [id]);
}

class PostgresRepository<S> extends PostgresMigration<S> implements Required<SessionRepository<S>> {
  private readonly branches = new ActiveBranchCache();
  close() {
    this.branches.clear();
    return this.db.close();
  }
  private list<T>(text: string, args: unknown[] = []) {
    return this.db.run((sql) => bodies<T>(sql, text, args));
  }
  private async one<T>(text: string, args: unknown[]) {
    return (await this.list<T>(text, args))[0] ?? null;
  }
  private async write(text: string, args: unknown[]) {
    await this.db.run((sql) => sql.query(text, args));
  }
  private create(id: string, domainState: S, title?: string, subagent?: SubagentSession) {
    return this.db.transaction(async (sql) => {
      if (subagent) {
        await session(sql, subagent.parentSessionId);
      }
      const now = Date.now();
      const body: SessionRecord<S> = {
        id,
        domainState,
        title: title ?? null,
        activeLeafId: null,
        systemPrompt: null,
        autoApprovedTools: [],
        approvalMode: 'default',
        contextSummary: null,
        contextSummaryUntilId: null,
        createdAt: now,
        updatedAt: now,
        subagent,
      };
      await sql.query('INSERT INTO sessions(id,body) VALUES($1,$2)' + (subagent ? '' : ' ON CONFLICT DO NOTHING'), [
        id,
        body,
      ]);
      return session<S>(sql, id);
    });
  }
  ensureSession(id: string, initialState: S, title?: string) {
    return this.create(id, initialState, title);
  }
  createSubagentSession(id: string, state: S, title: string, subagent: SubagentSession) {
    return this.create(id, state, title, subagent);
  }
  createForkedSession(input: CreateForkedSessionInput<S>) {
    return this.db.transaction(async (sql) => {
      if (input.side) {
        await session(sql, input.side.parentSessionId);
      }
      const now = Date.now();
      const body: SessionRecord<S> = {
        id: input.sessionId,
        domainState: input.domainState,
        title: input.title,
        activeLeafId: null,
        systemPrompt: input.systemPrompt ?? null,
        autoApprovedTools: [...new Set(input.autoApprovedTools ?? [])],
        approvalMode: input.approvalMode ?? 'default',
        contextSummary: input.contextSummary ?? null,
        contextSummaryUntilId: input.contextSummaryUntilId ?? null,
        ...(input.side ? { side: input.side } : {}),
        createdAt: now,
        updatedAt: now,
      };
      await sql.query('INSERT INTO sessions(id,body) VALUES($1,$2)', [input.sessionId, body]);
      for (const message of input.messages) {
        await insertMessage(sql, message);
      }
      this.branches.invalidate(input.sessionId);
      return session<S>(sql, input.sessionId);
    });
  }
  getSession(id: string) {
    return this.one<SessionRecord<S>>('SELECT body FROM sessions WHERE id=$1', [id]);
  }
  async isModeInUse(modeId: string, defaultId: string | null, sessionIds?: readonly string[]): Promise<boolean> {
    const rows = await this.db.run((sql) =>
      sql.query(
        `WITH RECURSIVE scope AS (
      SELECT id,body->>'activeLeafId' AS leaf,body#>>'{subagent,modeId}' AS locked FROM sessions WHERE ($3::text[] IS NULL OR id=ANY($3))
    ),branch(session_id,id,depth) AS (
      SELECT id,leaf,0 FROM scope WHERE locked IS NULL AND id IN (SELECT session_id FROM messages WHERE body->>'role'='tool' AND body @? '$.content[*].governanceDelta.activeModeId')
      UNION ALL SELECT b.session_id,m.parent_id,b.depth+1 FROM branch b JOIN messages m ON m.id=b.id WHERE m.parent_id IS NOT NULL
    ), choices AS (
      SELECT DISTINCT ON (b.session_id) b.session_id,part.value#>>'{governanceDelta,activeModeId}' AS mode FROM branch b JOIN messages m ON m.id=b.id
      CROSS JOIN LATERAL jsonb_array_elements(m.body->'content') WITH ORDINALITY part(value,ord)
      WHERE m.body->>'role'='tool' AND part.value->>'type'='tool_result' AND (part.value->>'isError') IS DISTINCT FROM 'true'
      AND part.value->>'toolName'!='call_loaded_tool' AND part.value->'governanceDelta' ? 'activeModeId'
      ORDER BY b.session_id,b.depth,part.ord DESC
    ) SELECT 1 FROM scope s LEFT JOIN choices c ON c.session_id=s.id WHERE CASE WHEN s.locked IS NOT NULL THEN s.locked WHEN c.session_id IS NOT NULL THEN c.mode ELSE $2 END=$1 LIMIT 1`,
        [modeId, defaultId, sessionIds]
      )
    );
    return rows.rowCount !== 0;
  }
  listSessions() {
    return this.list<SessionRecord<S>>(`SELECT body FROM sessions ORDER BY (body->>'updatedAt')::bigint DESC,id`);
  }
  getDomainState(id: string) {
    return this.db.run(async (sql) => (await session<S>(sql, id)).domainState);
  }
  async setDomainState(id: string, domainState: S) {
    await this.db.run((sql) => patchSession(sql, id, { domainState }));
  }
  updateSessionMeta(id: string, patch: SessionMetaPatch) {
    const { title, systemPrompt, approvalMode, autoApprovedTools } = patch;
    return this.db.run((sql) =>
      patchSession<S>(sql, id, {
        title,
        systemPrompt,
        approvalMode: approvalMode === null ? 'default' : approvalMode,
        autoApprovedTools: autoApprovedTools ? [...new Set(autoApprovedTools)] : undefined,
      })
    );
  }
  setContextSummary(id: string, contextSummary: string | null, contextSummaryUntilId: string | null) {
    return this.db.run((sql) => patchSession<S>(sql, id, { contextSummary, contextSummaryUntilId }));
  }
  deleteSession(id: string) {
    return this.db.transaction(async (sql) => {
      this.branches.invalidate(id);
      const deleted = await sql.query('DELETE FROM sessions WHERE id=$1', [id]);
      if (!deleted.rowCount) {
        throw new Error('Session not found: ' + id);
      }
      await sql.query('DELETE FROM reference_inbox WHERE session_id=$1', [id]);
      await sql.query('DELETE FROM session_events WHERE session_id=$1', [id]);
    });
  }
  getActiveBranchMessages(id: string) {
    return this.db.run(async (sql) => {
      const cached = this.branches.get(id);
      if (cached) {
        return cached;
      }
      const messages = (
        await bodies<InternalMessage>(
          sql,
          `WITH RECURSIVE branch AS (
    SELECT m.body,m.parent_id,0 AS depth FROM sessions s JOIN messages m ON m.id=s.body->>'activeLeafId' AND m.session_id=s.id WHERE s.id=$1
    UNION ALL SELECT m.body,m.parent_id,b.depth+1 FROM messages m JOIN branch b ON b.parent_id=m.id WHERE m.session_id=$1)
    SELECT body FROM branch ORDER BY depth DESC`,
          [id]
        )
      ).map(upgradeStoredMessage);
      this.branches.set(id, messages.at(-1)?.id ?? null, messages);
      return messages;
    });
  }
  async getAllSessionMessages(id: string) {
    return (
      await this.list<InternalMessage>(
        `SELECT body FROM messages WHERE session_id=$1 ORDER BY (body->>'createdAt')::bigint,ordinal`,
        [id]
      )
    ).map(upgradeStoredMessage);
  }
  switchBranchLeaf(id: string, activeLeafId: string | null) {
    return this.db.transaction(async (sql) => {
      if (
        activeLeafId !== null &&
        !(await sql.query('SELECT 1 FROM messages WHERE session_id=$1 AND id=$2', [id, activeLeafId])).rowCount
      ) {
        throw new Error('Target leaf not found in session ' + id);
      }
      this.branches.invalidate(id);
      await patchSession(sql, id, { activeLeafId });
      await sql.query('UPDATE sessions SET branch_version=branch_version+1 WHERE id=$1', [id]);
      await sql.query(
        `UPDATE reference_inbox SET status='stale',reason='branch_switched' WHERE session_id=$1 AND status='pending'`,
        [id]
      );
    });
  }
  appendMessage(msg: NewMessage) {
    return this.db.transaction((sql) => {
      this.branches.invalidate(msg.sessionId);
      return insertMessage(sql, msg);
    });
  }
  async commitMessageWithEvent(msg: NewMessage & { runId: string }): Promise<CommittedMessageEvent<S>> {
    return (await this.commitMessageBatchWithEvents([msg]))[0]!;
  }
  commitMessageBatchWithEvents(messages: Array<NewMessage & { runId: string }>): Promise<CommittedMessageBatch<S>> {
    return this.db.transaction(async (sql) => {
      if (!messages.length) {
        return [];
      }
      const [{ sessionId, runId }] = messages;
      if (messages.some((message) => message.sessionId !== sessionId || message.runId !== runId)) {
        throw new Error('Message batch must belong to one session and run');
      }
      this.branches.invalidate(sessionId);
      const committed: CommittedMessageBatch<S> = [];
      let parentId = messages[0]!.parentId;
      for (const input of messages) {
        const message = await insertMessage(sql, { ...input, ...(parentId !== undefined ? { parentId } : {}) });
        committed.push(await insertEvent(sql, sessionId, { type: 'message_committed' as const, message }, runId));
        parentId = message.id;
      }
      return committed;
    });
  }
  async enqueueReferenceInbox(request: EnqueueReferenceInboxRequest): Promise<EnqueueReferenceInboxResult> {
    return this.db.transaction(async (sql) => {
      const anchor = (
        await sql.query<ReferenceAnchorRow>(
          `SELECT m.body->>'runId' AS run_id, r.body->>'status' AS status, r.branch_version, s.branch_version AS current_version
           FROM messages m JOIN sessions s ON s.id=m.session_id
           LEFT JOIN runs r ON r.id=m.body->>'runId' AND r.session_id=s.id
           WHERE m.id=$1 AND m.session_id=$2`,
          [request.anchorMessageId, request.sessionId]
        )
      ).rows[0];
      const { sourceRunId, branchVersion } = requireAnchorRun(anchor, request.sourceRunId);
      if (!(await activeBranchHasMessage(sql, request.sessionId, request.anchorMessageId))) {
        throw new ReferenceInboxRepositoryError('REFERENCE_ANCHOR_STALE', '参考资料锚点已不在当前活动分支');
      }

      await expireReferenceInbox(sql, request.sessionId, Date.now());
      const pending = await sql.query<ReferenceIdentityRow>(
        `SELECT source,reference_key,text FROM reference_inbox
         WHERE session_id=$1 AND status='pending' AND branch_version=$2`,
        [request.sessionId, branchVersion]
      );
      const receipts = await sql.query<ReferenceIdentityRow>(
        `SELECT source,reference_key,text FROM reference_inbox
         WHERE session_id=$1 AND anchor_message_id=$2 AND reference_key IS NOT NULL`,
        [request.sessionId, request.anchorMessageId]
      );
      const { records, queued, duplicates } = selectReferencesToEnqueue(request, pending.rows, receipts.rows);
      const nextOrder = Number(
        (
          await sql.query<{ value: string }>(
            'SELECT COALESCE(MAX(received_order),0)+1 AS value FROM reference_inbox WHERE session_id=$1',
            [request.sessionId]
          )
        ).rows[0].value
      );
      let order = nextOrder;
      for (const item of records) {
        await sql.query(
          `INSERT INTO reference_inbox(
             id,session_id,anchor_message_id,source_run_id,branch_version,source,reference_key,text,
             token_count,received_order,created_at,expires_at,status,reason
           ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [
            item.id,
            request.sessionId,
            request.anchorMessageId,
            sourceRunId,
            branchVersion,
            item.source,
            item.key ?? null,
            item.text,
            item.tokenCount,
            order++,
            item.createdAt,
            item.expiresAt,
            item.duplicate ? 'skipped' : 'pending',
            item.duplicate ? 'duplicate' : null,
          ]
        );
      }
      return { queued, duplicates };
    });
  }
  listPendingReferenceInbox(sessionId: string, now: number): Promise<ReferenceInboxItem[]> {
    return this.db.run(async (sql) => {
      const rows = (
        await sql.query<ReferenceInboxRow>(
          `SELECT * FROM reference_inbox WHERE session_id=$1 AND status='pending' ORDER BY received_order`,
          [sessionId]
        )
      ).rows;
      // 单连接串行执行，分支切换和运行失败已在各自事务内标记失效。提交前仍会复核。
      if (rows.some((row) => Number(row.expires_at) <= now)) {
        await expireReferenceInbox(sql, sessionId, now);
      }
      return rows.filter((row) => Number(row.expires_at) > now).map(mapReferenceInbox);
    });
  }
  summarizeReferenceInbox(sessionId: string, now: number): Promise<ReferenceInboxSummary> {
    return this.db.transaction(async (sql) => {
      await expireReferenceInbox(sql, sessionId, now);
      const rows = (
        await sql.query<{ status: string; reason: string | null; token_count: number; created_at: string }>(
          'SELECT status,reason,token_count,created_at FROM reference_inbox WHERE session_id=$1',
          [sessionId]
        )
      ).rows;
      return summarizeReferenceInboxRows(
        rows.map((row) => ({
          status: row.status as ReferenceInboxStatus,
          reason: row.reason as ReferenceInboxSkipReason | null,
          tokenCount: row.token_count,
          createdAt: Number(row.created_at),
        })),
        now
      );
    });
  }
  commitReferenceInbox(request: CommitReferenceInboxRequest): Promise<CommitReferenceInboxResult<S>> {
    return this.db.transaction(async (sql) => {
      validateInboxCommit(request);
      const session = (
        await sql.query<{ active: string | null; branch_version: string }>(
          `SELECT body->>'activeLeafId' AS active, branch_version FROM sessions WHERE id=$1`,
          [request.sessionId]
        )
      ).rows[0];
      if (!session) {
        throw new Error('Session not found: ' + request.sessionId);
      }
      if (session.active !== request.expectedLeafId) {
        throw new ReferenceInboxRepositoryError('REFERENCE_ANCHOR_STALE', '活动分支已变化，放弃本次参考资料提交');
      }
      const branchVersion = Number(session.branch_version);
      this.branches.invalidate(request.sessionId);
      const skipped = await expireReferenceInbox(sql, request.sessionId, Math.max(request.now, Date.now()));
      const committed: CommittedMessageBatch<S> = [];
      let parentId: string | null | undefined;
      for (const decision of request.decisions) {
        const row = (
          await sql.query<ReferenceInboxRow>('SELECT * FROM reference_inbox WHERE id=$1 AND session_id=$2', [
            decision.itemId,
            request.sessionId,
          ])
        ).rows[0];
        if (row?.status !== 'pending') {
          continue;
        }
        if (
          Number(row.branch_version) !== branchVersion ||
          !(await activeBranchHasMessage(sql, request.sessionId, row.anchor_message_id))
        ) {
          await sql.query(
            "UPDATE reference_inbox SET status='stale',reason='anchor_stale' WHERE id=$1 AND status='pending'",
            [row.id]
          );
          skipped.push({ itemId: row.id, reason: 'anchor_stale' });
          continue;
        }
        if (decision.action === 'skip') {
          await sql.query("UPDATE reference_inbox SET status='skipped',reason=$1 WHERE id=$2 AND status='pending'", [
            decision.reason,
            row.id,
          ]);
          skipped.push({ itemId: row.id, reason: decision.reason });
          continue;
        }
        const message = await insertMessage(sql, {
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
          await insertEvent(sql, request.sessionId, { type: 'message_committed' as const, message }, request.runId)
        );
        parentId = message.id;
        await sql.query(
          "UPDATE reference_inbox SET status='committed',committed_message_id=$1,reason=NULL WHERE id=$2",
          [message.id, row.id]
        );
      }
      for (const input of request.trailingMessages) {
        const message = await insertMessage(sql, { ...input, ...(parentId !== undefined ? { parentId } : {}) });
        committed.push(
          await insertEvent(sql, request.sessionId, { type: 'message_committed' as const, message }, request.runId)
        );
        parentId = message.id;
      }
      return { committed, skipped };
    });
  }
  recordToolExecutionIntent(intent: ToolExecutionIntent) {
    return this.db.run(async (sql) => {
      const result = await sql.query(
        `INSERT INTO tool_executions(session_id,run_id,assistant_id,call_id,name,read_only,status,started_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT(run_id,assistant_id,call_id) DO UPDATE SET status=excluded.status,started_at=excluded.started_at
      WHERE tool_executions.status='pending_approval' AND excluded.status='in_flight'`,
        [
          intent.sessionId,
          intent.runId,
          intent.assistantMessageId,
          intent.toolCallId,
          intent.toolName,
          intent.readOnly,
          intent.status,
          Date.now(),
        ]
      );
      if (!result.rowCount) {
        throw new Error('Invalid tool execution transition: ' + intent.toolCallId);
      }
    });
  }
  createRun(sessionId: string, id: string = randomUUID(), triggerMessageId?: string) {
    return this.db.transaction(async (sql) => {
      const body: RunRecord = {
        id,
        sessionId,
        status: 'running',
        triggerMessageId: triggerMessageId ?? (await session(sql, sessionId)).activeLeafId,
        leafMessageId: null,
        totalUsage: null,
        error: null,
        startedAt: Date.now(),
        endedAt: null,
      };
      const inserted = await sql.query(
        'INSERT INTO runs(id,session_id,body,branch_version) SELECT $1,$2,$3,branch_version FROM sessions WHERE id=$2',
        [id, sessionId, body]
      );
      if (!inserted.rowCount) {
        throw new Error('Session not found: ' + sessionId);
      }
      return id;
    });
  }
  finishRun(id: string, status: RunStatus, usage: TokenUsage, error?: AgentError) {
    return this.db.transaction((sql) => finish(sql, id, status, usage, error));
  }
  getRun(id: string) {
    return this.one<RunRecord>('SELECT body FROM runs WHERE id=$1', [id]);
  }
  getRuns(id: string) {
    return this.list<RunRecord>(
      `SELECT body FROM runs WHERE session_id=$1 ORDER BY (body->>'startedAt')::bigint DESC`,
      [id]
    );
  }
  async appendEvent(sessionId: string, runId: string, event: AgentEvent<S>) {
    await this.appendRunEventWithSessionEvent(sessionId, runId, event);
  }
  appendRunEventWithSessionEvent(sessionId: string, runId: string, event: AgentEvent<S>) {
    return this.db.run((sql) => insertEvent(sql, sessionId, event, runId));
  }
  appendSessionEvent(sessionId: string, event: AgentEvent<S>) {
    return this.db.run((sql) => insertEvent(sql, sessionId, event));
  }
  getEventCursor() {
    return this.db.run(async (sql) => Number((await sql.query('SELECT cursor FROM event_clock')).rows[0].cursor));
  }
  private events(where: string, args: unknown[]): Promise<AgentEventEnvelope<S>[]> {
    return this.db.run(async (sql) => {
      const { rows } = await sql.query<{
        body: AgentEvent<S>;
        session_id: string;
        event_id: string;
        created_at: string;
        id: string;
      }>('SELECT * FROM session_events WHERE id>$1 AND ' + where + ' ORDER BY id LIMIT $2', args);
      return rows.map((r) => ({
        ...upgradeStoredEvent(r.body),
        sessionId: r.session_id,
        eventId: r.event_id,
        timestamp: Number(r.created_at),
        cursor: Number(r.id),
      }));
    });
  }
  getEventsAfter(cursor: number, limit = 1000, filter: AgentEventFilter = {}) {
    return this.events(
      `($3::text IS NULL OR session_id=$3) AND ($4::text IS NULL OR COALESCE(body->>'runId',body#>>'{message,runId}',body#>>'{call,runId}',body#>>'{task,runId}')=$4)
    AND ($5::text[] IS NULL OR event_type=ANY($5))`,
      [cursor, limit, filter.sessionId, filter.runId, filter.types?.length ? filter.types : null]
    );
  }
  getSubscriptionEventsAfter(id: string, cursor: number, limit: number) {
    return this.events(`(session_id=$3 OR event_type IN ('session_created','session_updated','session_deleted'))`, [
      cursor,
      limit,
      id,
    ]);
  }
  getSessionEvents(id: string, limit = 200) {
    return this.db.run(async (sql) => {
      const { rows } = await sql.query<StoredRunEvent>(
        `SELECT id::float8 AS id,run_id AS "runId",session_id AS "sessionId",run_seq AS seq,event_type AS type,body AS payload,created_at::float8 AS "createdAt" FROM session_events WHERE session_id=$1 AND run_seq IS NOT NULL ORDER BY id DESC LIMIT $2`,
        [id, limit]
      );
      return rows.reverse().map((r) => ({ ...r, payload: upgradeStoredEvent(r.payload) }));
    });
  }
  queryModelCalls(query: ModelCallQuery = {}): Promise<ModelCallPage> {
    return this.db.run((sql) => modelCalls(sql, query));
  }
  saveImportedSkills(records: ImportedSkillRecord[]) {
    return this.db.transaction(async (sql) => {
      await sql.query(
        `INSERT INTO imported_skills(name,body)
 SELECT value->'definition'->>'name', value FROM jsonb_array_elements($1::jsonb)
 ON CONFLICT(name) DO UPDATE SET body=excluded.body||jsonb_build_object('createdAt',imported_skills.body->'createdAt')`,
        [JSON.stringify(records)]
      );
    });
  }
  saveImportedSkill(record: ImportedSkillRecord) {
    return this.write(
      `INSERT INTO imported_skills(name,body) VALUES($1,$2) ON CONFLICT(name) DO UPDATE SET body=excluded.body||jsonb_build_object('createdAt',imported_skills.body->'createdAt')`,
      [record.definition.name, record]
    );
  }
  listImportedSkills() {
    return this.list<ImportedSkillRecord>(
      `SELECT body FROM imported_skills ORDER BY (body->>'createdAt')::bigint,name`
    );
  }
  deleteImportedSkill(name: string) {
    return this.write('DELETE FROM imported_skills WHERE name=$1', [name]);
  }
  savePendingApproval(record: DurablePendingApproval) {
    return this.db.transaction(async (sql) => {
      const updated = await sql.query(
        `UPDATE runs SET body=body||jsonb_build_object('status','waiting_approval') WHERE id=$1 AND session_id=$2 AND body->>'status' IN ('running','waiting_approval')`,
        [record.runId, record.sessionId]
      );
      if (!updated.rowCount) {
        throw new Error('Run not active: ' + record.runId);
      }
      await sql.query(
        'INSERT INTO pending_approvals(run_id,session_id,body) VALUES($1,$2,$3) ON CONFLICT(run_id) DO UPDATE SET body=excluded.body',
        [record.runId, record.sessionId, record]
      );
    });
  }
  getPendingApproval(id: string) {
    return this.one<DurablePendingApproval>('SELECT body FROM pending_approvals WHERE run_id=$1', [id]);
  }
  getSessionPendingApproval(id: string) {
    return this.one<DurablePendingApproval>('SELECT body FROM pending_approvals WHERE session_id=$1', [id]);
  }
  listPendingApprovals() {
    return this.list<DurablePendingApproval>(
      `SELECT body FROM pending_approvals ORDER BY (body->>'createdAt')::bigint`
    );
  }
  claimPendingApproval(event: ApprovalResolvedEvent) {
    return this.db.transaction(async (sql) => {
      const {
        rows: [row],
      } = await sql.query<{ session_id: string }>(
        `DELETE FROM pending_approvals WHERE run_id=$1 AND body->>'toolCallId'=$2 RETURNING session_id`,
        [event.runId, event.toolCallId]
      );
      if (!row) {
        return null;
      }
      await sql.query(`UPDATE runs SET body=body||jsonb_build_object('status','running') WHERE id=$1`, [event.runId]);
      return insertEvent(sql, row.session_id, event);
    });
  }
}
