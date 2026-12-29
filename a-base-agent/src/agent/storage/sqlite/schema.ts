import type { DatabaseSync } from 'node:sqlite';

/** 幂等建表与历史兼容迁移，SQL 与执行顺序集中维护。 */
export function initializeSessionSchema(db: DatabaseSync): void {
  // 公共事件与运行追踪统一写 session_events，自增 id 作为全局游标。
  db.exec(`
    PRAGMA journal_mode = WAL;
    -- 执行意图提交后即可能产生外部副作用，必须先同步 WAL，避免断电后误判为未执行。
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -16000;
    PRAGMA wal_autocheckpoint = 1000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      title TEXT,
      active_leaf_id TEXT,
      branch_version INTEGER NOT NULL DEFAULT 0,
      domain_state_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      parent_id TEXT REFERENCES messages(id),
      session_id TEXT NOT NULL REFERENCES sessions(id),
      run_id TEXT,
      role TEXT NOT NULL,
      content_json TEXT NOT NULL,
      model TEXT,
      protocol TEXT,
      usage_json TEXT,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_messages_session_parent ON messages(session_id, parent_id);

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      status TEXT NOT NULL,
      trigger_message_id TEXT,
      leaf_message_id TEXT,
      total_usage_json TEXT,
      error_json TEXT,
      branch_version INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER NOT NULL,
      ended_at INTEGER
    ) STRICT;

    CREATE TABLE IF NOT EXISTS tool_executions (
      session_id TEXT NOT NULL REFERENCES sessions(id),
      run_id TEXT NOT NULL REFERENCES runs(id),
      assistant_message_id TEXT NOT NULL REFERENCES messages(id),
      tool_call_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      read_only INTEGER NOT NULL,
      status TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      PRIMARY KEY (run_id, assistant_message_id, tool_call_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_tool_executions_run_status ON tool_executions(run_id, status);
    CREATE INDEX IF NOT EXISTS idx_tool_executions_session ON tool_executions(session_id);

    CREATE TABLE IF NOT EXISTS session_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      event_type TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      run_id TEXT REFERENCES runs(id),
      run_seq INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_session_events_session ON session_events(session_id, id);

    CREATE TABLE IF NOT EXISTS imported_skills (
      name TEXT PRIMARY KEY,
      definition_json TEXT NOT NULL,
      analysis_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS pending_approvals (
      run_id TEXT PRIMARY KEY REFERENCES runs(id),
      session_id TEXT NOT NULL REFERENCES sessions(id),
      assistant_message_id TEXT NOT NULL REFERENCES messages(id),
      tool_call_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      input_json TEXT NOT NULL,
      allow_session_auto_approve INTEGER NOT NULL DEFAULT 1,
      expires_at INTEGER,
      resume_context_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_pending_approvals_session ON pending_approvals(session_id);

    CREATE TABLE IF NOT EXISTS reference_inbox (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      anchor_message_id TEXT NOT NULL,
      source_run_id TEXT,
      branch_version INTEGER NOT NULL,
      source TEXT NOT NULL,
      reference_key TEXT,
      text TEXT NOT NULL,
      token_count INTEGER NOT NULL,
      received_order INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      reason TEXT,
      committed_message_id TEXT,
      UNIQUE(session_id, received_order)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_reference_inbox_pending
      ON reference_inbox(session_id, status, received_order);
    CREATE INDEX IF NOT EXISTS idx_reference_inbox_identity
      ON reference_inbox(session_id, anchor_message_id, source, reference_key) WHERE reference_key IS NOT NULL;
  `);

  // CREATE TABLE IF NOT EXISTS 不会为旧库补列，因此逐列检查后再 ALTER，使旧数据库可以平滑升级。
  const addColumn = (table: string, name: string, definition: string): void => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (columns.some((column) => column.name === name)) {
      return;
    }
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  };
  addColumn('session_events', 'event_type', "event_type TEXT NOT NULL DEFAULT ''");
  addColumn('session_events', 'run_id', 'run_id TEXT REFERENCES runs(id)');
  addColumn('session_events', 'run_seq', 'run_seq INTEGER');
  db.exec(`
    UPDATE session_events
    SET event_type = COALESCE(json_extract(payload_json, '$.type'), '')
    WHERE event_type = '';
    DROP INDEX IF EXISTS idx_session_lifecycle_cursor;
    DROP INDEX IF EXISTS idx_session_run_terminal;
    CREATE INDEX IF NOT EXISTS idx_session_events_type_id ON session_events(event_type, id);
    CREATE INDEX IF NOT EXISTS idx_session_events_session_type_id ON session_events(session_id, event_type, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_session_events_run_seq ON session_events(run_id, run_seq);
  `);

  addColumn('sessions', 'system_prompt', 'system_prompt TEXT');
  addColumn('sessions', 'branch_version', 'branch_version INTEGER NOT NULL DEFAULT 0');
  addColumn('sessions', 'context_summary', 'context_summary TEXT');
  addColumn('sessions', 'context_summary_until_id', 'context_summary_until_id TEXT');
  addColumn('sessions', 'auto_approved_tools_json', "auto_approved_tools_json TEXT NOT NULL DEFAULT '[]'");
  addColumn(
    'sessions',
    'approval_mode',
    `approval_mode TEXT NOT NULL DEFAULT 'default'
      CHECK (approval_mode IN ('read_only', 'always_ask', 'default', 'auto_allow'))`
  );
  addColumn('sessions', 'subagent_json', 'subagent_json TEXT');
  addColumn('sessions', 'side_json', 'side_json TEXT');
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_subagent_sessions ON sessions(id) WHERE subagent_json IS NOT NULL;
     CREATE INDEX IF NOT EXISTS idx_side_sessions ON sessions(id) WHERE side_json IS NOT NULL;
     CREATE INDEX IF NOT EXISTS idx_mode_candidates ON messages(session_id,id) WHERE role='tool' AND instr(content_json,'"activeModeId"')>0;`
  );
  addColumn('runs', 'tool_journal_enabled', 'tool_journal_enabled INTEGER NOT NULL DEFAULT 0');
  addColumn('runs', 'branch_version', 'branch_version INTEGER NOT NULL DEFAULT 0');
  addColumn('messages', 'model_state_json', 'model_state_json TEXT');
}
