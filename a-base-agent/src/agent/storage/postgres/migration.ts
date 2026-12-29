import { randomUUID } from 'node:crypto';
import type { ArchivedEvent, JournalEntry, MigrationSeed, SessionArchive } from '../migration-data.ts';
import { verifyArchive } from '../migration-data.ts';
import type { PostgresDatabase, Sql } from './database.ts';
import { mapReferenceInbox, type ReferenceInboxRow } from '../reference-inbox.ts';

const metadata = `CREATE TABLE IF NOT EXISTS migration_meta(key text PRIMARY KEY,value text NOT NULL)`;
const eventColumns = `SELECT id::float8 AS cursor, event_id AS "eventId", session_id AS "sessionId",run_id AS "runId",run_seq AS seq, created_at::float8 AS timestamp, body AS payload FROM session_events`;
async function restoreEvents(sql: Sql, events: ArchivedEvent[]) {
  for (const e of events) {
    await sql.query(
      'INSERT INTO session_events(id,event_id,session_id,run_id,run_seq,event_type,created_at,body) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [e.cursor, e.eventId, e.sessionId, e.runId, e.seq, e.payload.type, e.timestamp, e.payload]
    );
  }
}

export class PostgresMigration<S> {
  protected readonly db: PostgresDatabase;
  constructor(db: PostgresDatabase) {
    this.db = db;
  }
  migrationSource() {
    return this.db.transaction(async (sql) => {
      await sql.query(metadata);
      await sql.query("INSERT INTO migration_meta VALUES('identity',$1) ON CONFLICT DO NOTHING", [randomUUID()]);
      const source = (await sql.query<{ value: string }>("SELECT value FROM migration_meta WHERE key='identity'"))
        .rows[0].value;
      const orphanEvents = (
        await sql.query<ArchivedEvent>(
          eventColumns + ' WHERE NOT EXISTS (SELECT FROM sessions s WHERE s.id=session_events.session_id)'
        )
      ).rows;
      return { source, orphanEvents };
    });
  }
  initializeMigration(seed: MigrationSeed) {
    return this.db.transaction(async (sql) => {
      await sql.query(metadata);
      const prior = (await sql.query<{ value: string }>("SELECT value FROM migration_meta WHERE key='source'")).rows[0]
        ?.value;
      if (prior && prior !== seed.source) {
        throw new Error('Migration source changed');
      }
      if (!prior) {
        if ((await sql.query('SELECT 1 FROM session_events WHERE id <= $1 LIMIT 1', [seed.highWater])).rowCount) {
          throw new Error('Migration cursor range already occupied');
        }
        await sql.query("INSERT INTO migration_meta VALUES('source',$1)", [seed.source]);
        for (const skill of seed.skills) {
          await sql.query('INSERT INTO imported_skills(name,body) VALUES($1,$2) ON CONFLICT DO NOTHING', [
            skill.definition.name,
            skill,
          ]);
        }
        await restoreEvents(sql, seed.orphanEvents);
      }
      await sql.query('UPDATE event_clock SET cursor=GREATEST(cursor,$1)', [seed.floor]);
      return (
        await sql.query<{ value: string }>("SELECT value FROM migration_meta WHERE key LIKE 'session:%'")
      ).rows.map((r) => r.value);
    });
  }
  exportSession(id: string): Promise<SessionArchive<S>> {
    return this.db.transaction<SessionArchive<S>>(async (sql) => {
      const rows = async <T>(table: 'messages' | 'runs' | 'pending_approvals') =>
        (await sql.query<{ body: T }>('SELECT body FROM ' + table + ' WHERE session_id=$1', [id])).rows.map(
          (r) => r.body
        );
      const session = (
        await sql.query<{ body: SessionArchive<S>['session']; branch_version: string }>(
          'SELECT body,branch_version FROM sessions WHERE id=$1',
          [id]
        )
      ).rows[0];
      if (!session) {
        throw new Error('Session not found: ' + id);
      }
      return {
        session: session.body,
        branchVersion: Number(session.branch_version),
        messages: await rows('messages'),
        runs: await rows('runs'),
        runBranchVersions: Object.fromEntries(
          (
            await sql.query<{ id: string; branch_version: string }>(
              'SELECT id,branch_version FROM runs WHERE session_id=$1',
              [id]
            )
          ).rows.map((row) => [row.id, Number(row.branch_version)])
        ),
        approvals: await rows('pending_approvals'),
        references: (
          await sql.query<ReferenceInboxRow>(
            'SELECT * FROM reference_inbox WHERE session_id=$1 ORDER BY received_order',
            [id]
          )
        ).rows.map(mapReferenceInbox),
        executions: (
          await sql.query<JournalEntry>(
            `SELECT run_id AS "runId", assistant_id AS "assistantId",call_id AS "callId",name,read_only AS "readOnly",status,started_at::float8 AS "startedAt",finished_at::float8 AS "finishedAt" FROM tool_executions WHERE session_id=$1`,
            [id]
          )
        ).rows,
        events: (await sql.query<ArchivedEvent>(eventColumns + ' WHERE session_id=$1 ORDER BY id', [id])).rows,
      };
    });
  }
  importSession(data: SessionArchive<S>) {
    return this.db.transaction(async (sql) => {
      const id = data.session.id;
      await sql.query('INSERT INTO sessions(id,body,branch_version) VALUES($1,$2,$3)', [
        id,
        data.session,
        data.branchVersion,
      ]);
      for (const m of data.messages) {
        await sql.query('INSERT INTO messages(id,session_id,parent_id,body) VALUES($1,$2,$3,$4)', [
          m.id,
          id,
          m.parentId,
          m,
        ]);
      }
      for (const r of data.runs) {
        await sql.query('INSERT INTO runs(id,session_id,body,branch_version) VALUES($1,$2,$3,$4)', [
          r.id,
          id,
          r,
          data.runBranchVersions[r.id],
        ]);
      }
      for (const item of data.references) {
        await sql.query(
          `INSERT INTO reference_inbox(
             id,session_id,anchor_message_id,source_run_id,branch_version,source,reference_key,text,
             token_count,received_order,created_at,expires_at,status,reason,committed_message_id
           ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          [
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
            item.committedMessageId ?? null,
          ]
        );
      }
      for (const x of data.executions) {
        await sql.query(
          'INSERT INTO tool_executions(session_id,run_id,assistant_id,call_id,name,read_only,status,started_at,finished_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [id, x.runId, x.assistantId, x.callId, x.name, x.readOnly, x.status, x.startedAt, x.finishedAt]
        );
      }
      for (const a of data.approvals) {
        await sql.query('INSERT INTO pending_approvals(run_id,session_id,body) VALUES($1,$2,$3)', [a.runId, id, a]);
      }
      await restoreEvents(sql, data.events);
      const check = await sql.query<{ count: number; leaf: string | null }>(
        `SELECT (SELECT count(*)::int FROM messages WHERE session_id=$1) AS count,body->>'activeLeafId' AS leaf FROM sessions WHERE id=$1`,
        [id]
      );
      verifyArchive(data, check.rows[0].count, check.rows[0].leaf);
      await sql.query('INSERT INTO migration_meta VALUES($1,$2)', ['session:' + id, id]);
    });
  }
}
