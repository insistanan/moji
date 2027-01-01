import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { InternalMessage, RunRecord, SessionRecord } from '#agent/protocol/types.ts';
import {
  verifyArchive,
  type ArchivedEvent,
  type JournalEntry,
  type MigrationSeed,
  type SessionArchive,
} from '#agent/storage/migration-data.ts';
import { upgradeStoredEvent } from '#agent/storage/protocol-upgrade.ts';
import { mapReferenceInbox, type ReferenceInboxRow } from '#agent/storage/reference-inbox.ts';
import type { DurablePendingApproval, NewMessage } from '#agent/storage/session-repository.ts';
import { mapPendingApproval, sessionNotFound, type RawPendingApprovalRow } from './codecs.ts';

export interface SqliteExportContext<TState> {
  db: DatabaseSync;
  readSession: (sessionId: string) => SessionRecord<TState> | null;
  branchVersion: (sessionId: string) => number;
  readAllSessionMessages: (sessionId: string) => InternalMessage[];
  readRuns: (sessionId: string) => RunRecord[];
}

export interface SqliteImportContext {
  db: DatabaseSync;
  activeLeafId: (sessionId: string) => string | null;
  insertMessage: (msg: NewMessage) => InternalMessage;
  writeApproval: (record: DurablePendingApproval) => void;
}

function archivedEvents(db: DatabaseSync, condition: string, ...args: string[]): ArchivedEvent[] {
  const rows = db
    .prepare(
      `SELECT id AS cursor,event_id AS eventId,session_id AS sessionId,run_id AS runId,run_seq AS seq,created_at AS timestamp,payload_json FROM session_events WHERE ${condition} ORDER BY id`
    )
    .all(...args);
  return rows.map(({ payload_json, ...fields }) => ({
    ...fields,
    payload: upgradeStoredEvent(JSON.parse(String(payload_json))),
  })) as ArchivedEvent[];
}

function restoreEvents(db: DatabaseSync, events: ArchivedEvent[]): void {
  const insert = db.prepare(
    'INSERT INTO session_events(id,event_id,session_id,run_id,run_seq,event_type,created_at,payload_json) VALUES(?,?,?,?,?,?,?,?)'
  );
  for (const e of events) {
    insert.run(
      e.cursor,
      e.eventId,
      e.sessionId,
      e.runId,
      e.seq,
      e.payload.type,
      e.timestamp,
      JSON.stringify(e.payload)
    );
  }
}

export function readMigrationSource(db: DatabaseSync): { source: string; orphanEvents: ArchivedEvent[] } {
  db.exec('CREATE TABLE IF NOT EXISTS migration_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  db.prepare("INSERT OR IGNORE INTO migration_meta VALUES('identity',?)").run(randomUUID());
  const source = String(db.prepare("SELECT value FROM migration_meta WHERE key='identity'").get()!.value);
  return {
    source,
    orphanEvents: archivedEvents(db, 'NOT EXISTS(SELECT 1 FROM sessions WHERE sessions.id=session_events.session_id)'),
  };
}

export function initializeMigration(db: DatabaseSync, seed: MigrationSeed): string[] {
  db.exec('CREATE TABLE IF NOT EXISTS migration_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  const prior = db.prepare("SELECT value FROM migration_meta WHERE key='source'").get()?.value;
  if (prior && prior !== seed.source) {
    throw new Error('Migration source changed');
  }
  if (!prior) {
    if (db.prepare('SELECT 1 FROM session_events WHERE id <= ? LIMIT 1').get(seed.highWater)) {
      throw new Error('Migration cursor range already occupied');
    }
    db.prepare("INSERT INTO migration_meta VALUES('source',?)").run(seed.source);
    const insert = db.prepare(
      'INSERT INTO imported_skills(name,definition_json,analysis_json,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(name) DO NOTHING'
    );
    for (const s of seed.skills) {
      insert.run(
        s.definition.name,
        JSON.stringify({ ...s.definition, ...(s.library ? { library: s.library } : {}) }),
        s.analysis ? JSON.stringify(s.analysis) : null,
        s.createdAt,
        s.updatedAt
      );
    }
    restoreEvents(db, seed.orphanEvents);
  }
  if (!db.prepare("UPDATE sqlite_sequence SET seq=max(seq,?) WHERE name='session_events'").run(seed.floor).changes) {
    db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES('session_events',?)").run(seed.floor);
  }
  return db
    .prepare("SELECT value FROM migration_meta WHERE key LIKE 'session:%'")
    .all()
    .map((row) => String(row.value));
}

export function exportSession<TState>(ctx: SqliteExportContext<TState>, id: string): SessionArchive<TState> {
  const { db } = ctx;
  const session = ctx.readSession(id);
  if (!session) {
    throw sessionNotFound(id);
  }
  const rows = db
    .prepare(
      'SELECT run_id AS runId,assistant_message_id AS assistantId,tool_call_id AS callId,tool_name AS name,read_only AS readOnly,status,started_at AS startedAt,finished_at AS finishedAt FROM tool_executions WHERE session_id=?'
    )
    .all(id);
  const approvals = db
    .prepare('SELECT * FROM pending_approvals WHERE session_id=?')
    .all(id) as unknown as RawPendingApprovalRow[];
  const references = db
    .prepare('SELECT * FROM reference_inbox WHERE session_id=? ORDER BY received_order')
    .all(id) as unknown as ReferenceInboxRow[];
  const runVersions = db.prepare('SELECT id,branch_version FROM runs WHERE session_id=?').all(id) as unknown as Array<{
    id: string;
    branch_version: number;
  }>;
  return {
    session,
    branchVersion: ctx.branchVersion(id),
    messages: ctx.readAllSessionMessages(id),
    runs: ctx.readRuns(id),
    runBranchVersions: Object.fromEntries(runVersions.map((row) => [row.id, row.branch_version])),
    approvals: approvals.map(mapPendingApproval),
    references: references.map(mapReferenceInbox),
    executions: rows.map((r) => ({ ...r, readOnly: !!r.readOnly })) as JournalEntry[],
    events: archivedEvents(db, 'session_id=?', id),
  };
}

function restoreRuns<TState>(db: DatabaseSync, data: SessionArchive<TState>) {
  if (!data.runs.length) {
    return;
  }
  const run = db.prepare(
    'INSERT INTO runs(id,session_id,status,trigger_message_id,leaf_message_id,total_usage_json,error_json,branch_version,started_at,ended_at,tool_journal_enabled) VALUES(?,?,?,?,?,?,?,?,?,?,1)'
  );
  for (const r of data.runs) {
    run.run(
      r.id,
      data.session.id,
      r.status,
      r.triggerMessageId,
      r.leafMessageId,
      r.totalUsage ? JSON.stringify(r.totalUsage) : null,
      r.error ? JSON.stringify(r.error) : null,
      data.runBranchVersions[r.id],
      r.startedAt,
      r.endedAt
    );
  }
}

function restoreReferences(db: DatabaseSync, items: SessionArchive<unknown>['references']) {
  if (!items.length) {
    return;
  }
  const reference = db.prepare(`
    INSERT INTO reference_inbox(
      id,session_id,anchor_message_id,source_run_id,branch_version,source,reference_key,text,
      token_count,received_order,created_at,expires_at,status,reason,committed_message_id
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  for (const item of items) {
    reference.run(
      item.id,
      item.sessionId,
      item.anchorMessageId,
      item.sourceRunId ?? null,
      item.branchVersion,
      item.source,
      item.key ?? null,
      item.text,
      item.tokenCount,
      item.receivedOrder,
      item.createdAt,
      item.expiresAt,
      item.status,
      item.reason ?? null,
      item.committedMessageId ?? null
    );
  }
}

function restoreExecutions(db: DatabaseSync, sessionId: string, executions: JournalEntry[]) {
  if (!executions.length) {
    return;
  }
  const execution = db.prepare(
    'INSERT INTO tool_executions(session_id,run_id,assistant_message_id,tool_call_id,tool_name,read_only,status,started_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?)'
  );
  for (const x of executions) {
    execution.run(
      sessionId,
      x.runId,
      x.assistantId,
      x.callId,
      x.name,
      Number(x.readOnly),
      x.status,
      x.startedAt,
      x.finishedAt
    );
  }
}

export function importSession<TState>(ctx: SqliteImportContext, data: SessionArchive<TState>): void {
  const { db } = ctx;
  const s = data.session;
  db.prepare(
    `INSERT INTO sessions(id,title,domain_state_json,system_prompt,approval_mode,auto_approved_tools_json,context_summary,context_summary_until_id,subagent_json,side_json,branch_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    s.id,
    s.title,
    JSON.stringify(s.domainState),
    s.systemPrompt ?? null,
    s.approvalMode ?? 'default',
    JSON.stringify(s.autoApprovedTools ?? []),
    s.contextSummary ?? null,
    s.contextSummaryUntilId ?? null,
    s.subagent ? JSON.stringify(s.subagent) : null,
    s.side ? JSON.stringify(s.side) : null,
    data.branchVersion,
    s.createdAt,
    s.updatedAt
  );
  for (const m of data.messages) {
    ctx.insertMessage(m);
  }
  db.prepare('UPDATE sessions SET active_leaf_id=?,updated_at=? WHERE id=?').run(s.activeLeafId, s.updatedAt, s.id);
  restoreRuns(db, data);
  restoreReferences(db, data.references);
  restoreExecutions(db, s.id, data.executions);
  for (const a of data.approvals) {
    ctx.writeApproval(a);
  }
  restoreEvents(db, data.events);
  verifyArchive(
    data,
    Number(db.prepare('SELECT count(*) AS n FROM messages WHERE session_id=?').get(s.id)!.n),
    ctx.activeLeafId(s.id)
  );
  db.prepare('INSERT INTO migration_meta VALUES(?,?)').run('session:' + s.id, s.id);
}
