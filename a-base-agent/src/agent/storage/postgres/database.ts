import { createRequire } from 'node:module';

export interface PostgresOptions {
  connectionString: string;
  schema?: string;
}
export interface Sql {
  query<Row = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: Row[]; rowCount: number | null }>;
}
interface Client extends Sql {
  connect(): Promise<void>;
  end(): Promise<void>;
  on(event: 'error', handler: (error: Error) => void): void;
}

/** 单实例持有一条专用连接。所有操作排队，不能在另一笔事务的 BEGIN 和 COMMIT 之间插入查询。 */
export class PostgresDatabase {
  private tail: Promise<void> = Promise.resolve();
  private closing?: Promise<void>;
  private failure?: Error;
  private readonly client: Client;
  private constructor(client: Client) {
    this.client = client;
    client.on('error', (error) => {
      this.failure = error;
      console.error('[PostgreSQL] connection error:', error.message);
    });
  }
  static async connect(options: PostgresOptions) {
    const schema = options.schema ?? 'agent';
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(schema)) {
      throw new Error('Invalid PostgreSQL schema');
    }
    if (!/^postgres(ql)?:\/\//.test(options.connectionString)) {
      throw new Error('Expected PostgreSQL connection URL');
    }
    const { Client } = createRequire(import.meta.url)('pg') as {
      Client: new (config: { connectionString: string }) => Client;
    };
    const client = new Client({ connectionString: options.connectionString });
    const db = new PostgresDatabase(client);
    try {
      await client.connect();
      const lock = await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock(hashtext(current_database()), hashtext($1)) AS locked',
        ['agent:' + schema]
      );
      if (!lock.rows[0].locked) {
        throw new Error('PostgreSQL repository already open');
      }
      await db.transaction(async (sql) => {
        await sql.query('CREATE SCHEMA IF NOT EXISTS "' + schema + '"');
        await sql.query('SET search_path TO "' + schema + '", pg_catalog');
        await sql.query(schemaSql);
      });
      return db;
    } catch (error) {
      await client.end();
      throw error;
    }
  }
  run<T>(work: (sql: Sql) => Promise<T>): Promise<T> {
    if (this.closing) {
      return Promise.reject(new Error('PostgreSQL repository closed'));
    }
    const result = this.tail.then(() => {
      if (this.failure) {
        throw this.failure;
      }
      return work(this.client);
    });
    // 排队信号不携带上一笔的结果；原始失败由各自的调用方接收。
    this.tail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }
  transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T> {
    return this.run(async (sql) => {
      await sql.query('BEGIN');
      try {
        const result = await work(sql);
        await sql.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await sql.query('ROLLBACK');
        } catch (rollback) {
          this.failure = new AggregateError([error, rollback], 'PostgreSQL rollback failed');
          throw this.failure;
        }
        throw error;
      }
    });
  }
  close() {
    this.closing ??= this.tail.then(() => this.client.end());
    return this.closing;
  }
}

const schemaSql = `
CREATE TABLE IF NOT EXISTS sessions(id text PRIMARY KEY, body jsonb NOT NULL, branch_version bigint NOT NULL DEFAULT 0);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS branch_version bigint NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS messages(
  id text PRIMARY KEY, session_id text NOT NULL REFERENCES sessions ON DELETE CASCADE,
  parent_id text, ordinal bigint GENERATED ALWAYS AS IDENTITY, body jsonb NOT NULL,
  UNIQUE(session_id,id), FOREIGN KEY(session_id,parent_id) REFERENCES messages(session_id,id)
);
CREATE INDEX IF NOT EXISTS mode_candidates ON messages(session_id) WHERE body->>'role'='tool' AND body @? '$.content[*].governanceDelta.activeModeId';
CREATE INDEX IF NOT EXISTS messages_by_session ON messages(session_id,ordinal);
CREATE TABLE IF NOT EXISTS runs(id text PRIMARY KEY,session_id text NOT NULL REFERENCES sessions ON DELETE CASCADE,body jsonb NOT NULL,branch_version bigint NOT NULL DEFAULT 0, UNIQUE(session_id,id));
ALTER TABLE runs ADD COLUMN IF NOT EXISTS branch_version bigint NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS runs_by_session ON runs(session_id);
CREATE TABLE IF NOT EXISTS tool_executions(
  session_id text NOT NULL,run_id text NOT NULL,assistant_id text NOT NULL,call_id text NOT NULL,
  name text NOT NULL,read_only boolean NOT NULL,status text NOT NULL,started_at bigint NOT NULL,finished_at bigint,
  PRIMARY KEY(run_id,assistant_id,call_id),FOREIGN KEY(session_id,run_id) REFERENCES runs(session_id,id) ON DELETE CASCADE,
  FOREIGN KEY(session_id,assistant_id) REFERENCES messages(session_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS pending_approvals(run_id text PRIMARY KEY,session_id text NOT NULL UNIQUE,body jsonb NOT NULL,
  FOREIGN KEY(session_id,run_id) REFERENCES runs(session_id,id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS reference_inbox(
  id text PRIMARY KEY,session_id text NOT NULL REFERENCES sessions ON DELETE CASCADE,anchor_message_id text NOT NULL,
  source_run_id text,branch_version bigint NOT NULL,source text NOT NULL,reference_key text,text text NOT NULL,
  token_count integer NOT NULL,received_order bigint NOT NULL,created_at bigint NOT NULL,expires_at bigint NOT NULL,
  status text NOT NULL,reason text,committed_message_id text,UNIQUE(session_id,received_order)
);
CREATE INDEX IF NOT EXISTS reference_inbox_pending ON reference_inbox(session_id,status,received_order);
CREATE INDEX IF NOT EXISTS reference_inbox_identity ON reference_inbox(session_id,anchor_message_id,source,reference_key) WHERE reference_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS imported_skills(name text PRIMARY KEY,body jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS event_clock(singleton boolean PRIMARY KEY CHECK(singleton), cursor bigint NOT NULL);
INSERT INTO event_clock VALUES(true,0) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS session_events(
  id bigint PRIMARY KEY,event_id text NOT NULL UNIQUE,session_id text NOT NULL,run_id text,run_seq integer,
  event_type text NOT NULL,created_at bigint NOT NULL,body jsonb NOT NULL, UNIQUE(run_id,run_seq)
);
CREATE INDEX IF NOT EXISTS events_by_session ON session_events(session_id,id);
CREATE INDEX IF NOT EXISTS events_by_type ON session_events(event_type,id);
`;
