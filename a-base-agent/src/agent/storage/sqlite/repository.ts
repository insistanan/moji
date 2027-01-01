/**
 * SQLite 持久化层（基于 node:sqlite 的 DatabaseSync，同步 API）。
 *
 * 存储内容：
 * - sessions：会话元数据、领域状态 JSON、系统提示、压缩摘要及其覆盖到的消息 id、激活叶子 active_leaf_id；
 * - messages：消息树，通过 id / parent_id 构成父子关系，所有分支共存于同一张表；
 * - runs：运行记录；
 * - session_events：统一持久化事件日志（含运行内 run_seq 与全局自增游标 cursor），供追踪与 SSE 补发共用。
 *
 * 高频增量（text_delta 等）不会写入这些表，只走内存与 SSE。
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
import { ActiveBranchCache } from '#agent/storage/branch-cache.ts';
import type { ArchivedEvent, MigrationSeed, SessionArchive } from '#agent/storage/migration-data.ts';
import { validateInboxCommit } from '#agent/storage/reference-inbox.ts';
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
  ReferenceInboxSummary,
  SessionRepository,
  ToolExecutionIntent,
} from '#agent/storage/session-repository.ts';
import {
  mapImportedSkill,
  mapMessage,
  mapPendingApproval,
  mapRunRecord,
  mapSession,
  sessionNotFound,
  type RawImportedSkillRow,
  type RawMessageRow,
  type RawPendingApprovalRow,
  type RawRunRow,
  type RawSessionRow,
} from './codecs.ts';
import {
  getEventCursor,
  getEventsAfter,
  getSessionEvents,
  getSubscriptionEventsAfter,
  insertSessionEvent,
  writeRunEvent,
} from './events.ts';
import { exportSession, importSession, initializeMigration, readMigrationSource } from './migration.ts';
import { queryModelCalls } from './model-calls.ts';
import { recoverInterruptedRuns } from './recovery.ts';
import {
  commitReferenceInbox,
  enqueueReferenceInbox,
  hasPendingReferenceInbox,
  listPendingReferenceInbox,
  summarizeReferenceInbox,
} from './reference-inbox.ts';
import { initializeSessionSchema } from './schema.ts';
import { StatementCache } from './statement-cache.ts';
import { SqliteWriteBatch, transaction } from './write-batch.ts';

export type { SessionRepository } from '#agent/storage/session-repository.ts';

/**
 * SqliteSessionRepository 实现。构造时自动建表，并设置 WAL 模式、busy_timeout（5 秒）与外键约束。
 * 公共方法返回 Promise；底层同步事务中不等待异步操作。
 */
export class SqliteSessionRepository<TState = Record<string, unknown>> implements SessionRepository<TState> {
  private readonly db: DatabaseSync;
  private readonly statements: StatementCache;
  private readonly branches = new ActiveBranchCache();
  private readonly writes?: SqliteWriteBatch;

  constructor(dbPath: string) {
    // 内存库（':memory:'）无需创建目录。
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.statements = new StatementCache(this.db);
    try {
      if (dbPath !== ':memory:') {
        this.writes = new SqliteWriteBatch(this.db);
        // SQLite 将独占锁保持到连接关闭；进程异常退出时操作系统会释放它。
        this.db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
      }
      initializeSessionSchema(this.db);
      if (dbPath !== ':memory:') {
        recoverInterruptedRuns({
          db: this.db,
          statements: this.statements,
          insertMessage: (msg) => this.insertMessage(msg),
          writeRunStatus: (runId, status, totalUsage, error) => this.writeRunStatus(runId, status, totalUsage, error),
        });
      }
    } catch (error) {
      // 构造失败时外部拿不到仓储实例，必须在这里关闭已打开的数据库。
      try {
        this.db.close();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], '会话数据库初始化失败，且关闭失败', { cause: error });
      }
      throw error;
    }
  }

  /** 读取前先刷出待提交批写（并同步更新分支缓存），确保读路径始终可见此前已入队的写入。 */
  private runRead<T>(read: () => T): T {
    this.writes?.flush();
    return read();
  }

  /** 文件库模式进入批写队列共享 WAL 同步；内存库模式直接执行同步事务。 */
  private async runWrite<T>(write: () => T, onCommit?: (result: T) => void): Promise<T> {
    if (this.writes) {
      return this.writes.enqueue(write, onCommit);
    }
    const result = transaction(this.db, write);
    onCommit?.(result);
    return result;
  }

  /** 屏障式直接写：先刷出待提交批写以保持调用顺序，再独立执行事务。 */
  private runImmediateWrite<T>(write: () => T, onCommit?: (result: T) => void): T {
    this.writes?.flush();
    const result = transaction(this.db, write);
    onCommit?.(result);
    return result;
  }

  /** 读取会话当前激活叶子 id；会话不存在时返回 null。 */
  private activeLeafId(sessionId: string): string | null {
    const row = this.statements.get('SELECT active_leaf_id FROM sessions WHERE id = ?').get(sessionId) as
      | { active_leaf_id: string | null }
      | undefined;
    return row?.active_leaf_id ?? null;
  }

  private branchVersion(sessionId: string): number {
    const row = this.statements.get('SELECT branch_version FROM sessions WHERE id = ?').get(sessionId) as
      | { branch_version: number }
      | undefined;
    if (!row) {
      throw sessionNotFound(sessionId);
    }
    return row.branch_version;
  }

  private hasMessage(sessionId: string, messageId: string): boolean {
    return (
      this.statements.get('SELECT 1 FROM messages WHERE id = ? AND session_id = ?').get(messageId, sessionId) !==
      undefined
    );
  }

  private readSession(sessionId: string): SessionRecord<TState> | null {
    const row = this.statements.get('SELECT * FROM sessions WHERE id = ?').get(sessionId) as RawSessionRow | undefined;
    return row ? mapSession<TState>(row) : null;
  }

  private readAllSessionMessages(sessionId: string): InternalMessage[] {
    // 没有旁支时，已冻结的分支就是完整历史。稳定排序在同一时间戳下保持父节点先写入的顺序。
    const branch = this.branches.get(sessionId);
    if (
      branch &&
      this.statements.get('SELECT COUNT(*) AS n FROM messages WHERE session_id=?').get(sessionId)?.n === branch.length
    ) {
      return branch.sort((a, b) => a.createdAt - b.createdAt);
    }
    const rows = this.statements
      .get('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(sessionId) as unknown as RawMessageRow[];
    return rows.map(mapMessage);
  }

  private readRuns(sessionId: string): RunRecord[] {
    const rows = this.statements
      .get('SELECT * FROM runs WHERE session_id = ? ORDER BY started_at DESC')
      .all(sessionId) as unknown as RawRunRow[];
    return rows.map(mapRunRecord);
  }

  private updateBranchCache(message: InternalMessage): void {
    this.branches.append(message.sessionId, message.parentId, () => {
      const row = this.statements
        .get('SELECT * FROM messages WHERE id = ?')
        .get(message.id) as unknown as RawMessageRow;
      return mapMessage(row);
    });
  }

  /** 确保会话存在：已存在则原样返回（不覆盖已有状态），否则以 initialState 创建。 */
  async ensureSession(sessionId: string, initialState: TState, title?: string): Promise<SessionRecord<TState>> {
    this.writes?.flush();
    const existing = this.readSession(sessionId);
    if (existing) {
      return existing;
    }
    return this.runImmediateWrite(() => {
      const now = Date.now();
      this.statements
        .get(
          `INSERT INTO sessions (id, title, active_leaf_id, domain_state_json, created_at, updated_at)
           VALUES (?, ?, NULL, ?, ?, ?)`
        )
        .run(sessionId, title ?? sessionId, JSON.stringify(initialState), now, now);
      return this.readSession(sessionId)!;
    });
  }

  async createSubagentSession(
    sessionId: string,
    initialState: TState,
    title: string,
    subagent: SubagentSession
  ): Promise<SessionRecord<TState>> {
    return this.runWrite(() => {
      const now = Date.now();
      const inserted = this.statements
        .get(
          `INSERT INTO sessions (id, title, domain_state_json, created_at, updated_at, subagent_json)
         SELECT ?, ?, ?, ?, ?, ? FROM sessions WHERE id = ?`
        )
        .run(
          sessionId,
          title,
          JSON.stringify(initialState),
          now,
          now,
          JSON.stringify(subagent),
          subagent.parentSessionId
        );
      if (inserted.changes !== 1) {
        throw new Error(`Parent session not found: ${subagent.parentSessionId}`);
      }
      return this.readSession(sessionId)!;
    });
  }

  async createForkedSession(input: CreateForkedSessionInput<TState>): Promise<SessionRecord<TState>> {
    return this.runWrite(
      () => {
        if (input.side && !this.statements.get('SELECT 1 FROM sessions WHERE id = ?').get(input.side.parentSessionId)) {
          throw new Error(`Parent session not found: ${input.side.parentSessionId}`);
        }
        const now = Date.now();
        this.statements
          .get(
            `INSERT INTO sessions (
               id, title, active_leaf_id, domain_state_json, system_prompt,
               auto_approved_tools_json, approval_mode, context_summary, context_summary_until_id,
               side_json, created_at, updated_at
             ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            input.sessionId,
            input.title,
            JSON.stringify(input.domainState),
            input.systemPrompt ?? null,
            JSON.stringify(Array.from(new Set(input.autoApprovedTools ?? []))),
            input.approvalMode ?? 'default',
            input.contextSummary ?? null,
            input.contextSummaryUntilId ?? null,
            input.side ? JSON.stringify(input.side) : null,
            now,
            now
          );
        for (const message of input.messages) {
          this.insertMessage(message);
        }
        return this.readSession(input.sessionId)!;
      },
      () => this.branches.invalidate(input.sessionId)
    );
  }

  async isModeInUse(modeId: string, defaultId: string | null, sessionIds?: readonly string[]): Promise<boolean> {
    return this.runRead(() => {
      // 只回溯含模式切换的候选会话；最近一条可信结果优先，同消息内最后一个结果生效。
      // 仅查询默认模式时，才需要检查从未切换模式的普通会话。
      const filter =
        modeId === defaultId
          ? ''
          : 'AND id IN (SELECT session_id FROM candidates UNION ALL SELECT id FROM sessions WHERE subagent_json IS NOT NULL)';
      const sql = `WITH RECURSIVE candidates AS (
        SELECT DISTINCT session_id FROM messages WHERE role='tool' AND instr(content_json,'"activeModeId"')>0
      ), scope AS (
        SELECT id,active_leaf_id,json_extract(subagent_json,'$.modeId') AS locked FROM sessions
        WHERE (? IS NULL OR id IN (SELECT value FROM json_each(?))) ${filter}
      ), branch(session_id,id,depth) AS (
        SELECT id,active_leaf_id,0 FROM scope WHERE locked IS NULL AND id IN (SELECT session_id FROM candidates)
        UNION ALL SELECT b.session_id,m.parent_id,b.depth+1 FROM branch b JOIN messages m ON m.id=b.id WHERE m.parent_id IS NOT NULL
      ), choices AS (
        SELECT b.session_id, json_extract(part.value,'$.governanceDelta.activeModeId') AS mode,
        row_number() OVER(PARTITION BY b.session_id ORDER BY b.depth,part.key DESC) AS rank
        FROM branch b JOIN messages m ON m.id=b.id JOIN json_each(m.content_json) part
        WHERE m.role='tool' AND instr(m.content_json,'"activeModeId"')>0 AND json_extract(part.value,'$.type')='tool_result'
        AND NOT coalesce(json_extract(part.value,'$.isError'),0) AND json_extract(part.value,'$.toolName')!='call_loaded_tool'
        AND json_type(part.value,'$.governanceDelta.activeModeId') IS NOT NULL
      ) SELECT 1 FROM scope s LEFT JOIN choices c ON c.session_id=s.id AND c.rank=1
        WHERE CASE WHEN s.locked IS NOT NULL THEN s.locked WHEN c.rank IS NOT NULL THEN c.mode ELSE ? END=? LIMIT 1`;
      const ids = sessionIds ? JSON.stringify(sessionIds) : null;
      return !!this.statements.get(sql).get(ids, ids, defaultId, modeId);
    });
  }

  // 按最近更新时间倒序。
  async listSessions(): Promise<SessionRecord<TState>[]> {
    return this.runRead(() => {
      const rows = this.statements
        .get('SELECT * FROM sessions ORDER BY updated_at DESC')
        .all() as unknown as RawSessionRow[];
      return rows.map((r) => mapSession<TState>(r));
    });
  }

  async getSession(sessionId: string): Promise<SessionRecord<TState> | null> {
    return this.runRead(() => this.readSession(sessionId));
  }

  /**
   * 返回激活分支上的消息：从 active_leaf_id 沿 parent_id 递归回溯到根，
   * 按根到叶子的因果顺序返回，已缓存的消息对象不可变。
   */
  async getActiveBranchMessages(sessionId: string): Promise<InternalMessage[]> {
    return this.runRead(() => {
      const cached = this.branches.get(sessionId);
      if (cached) {
        return cached;
      }
      if (!this.statements.get('SELECT id FROM sessions WHERE id = ?').get(sessionId)) {
        return [];
      }
      const leafId = this.activeLeafId(sessionId);
      if (!leafId) {
        this.branches.set(sessionId, null, []);
        return [];
      }
      // 递归 CTE 从叶子开始向根回溯，按 depth DESC 还原从根到叶的因果链顺序。
      const rows = this.statements
        .get(`
          WITH RECURSIVE branch AS (
            SELECT *, 0 AS depth FROM messages WHERE id = ?
            UNION ALL
            SELECT m.*, b.depth + 1 AS depth FROM messages m INNER JOIN branch b ON m.id = b.parent_id
          )
          SELECT * FROM branch ORDER BY depth DESC
        `)
        .all(leafId) as unknown as RawMessageRow[];
      const messages = rows.map(mapMessage);
      this.branches.set(sessionId, leafId, messages);
      return messages;
    });
  }

  /** 返回会话的全部消息（包括非激活分支），用于消息树视图与重试目标的校验。 */
  async getAllSessionMessages(sessionId: string): Promise<InternalMessage[]> {
    return this.runRead(() => this.readAllSessionMessages(sessionId));
  }

  /** 追加消息：parentId 缺省时挂在当前激活叶子下，并在同一事务中把激活叶子推进到新消息。 */
  async appendMessage(msg: NewMessage): Promise<InternalMessage> {
    return this.runWrite(
      () => this.insertMessage(msg),
      (message) => this.updateBranchCache(message)
    );
  }

  async commitMessageWithEvent(msg: NewMessage & { runId: string }): Promise<CommittedMessageEvent<TState>> {
    return (await this.commitMessageBatchWithEvents([msg]))[0]!;
  }

  async commitMessageBatchWithEvents(
    messages: Array<NewMessage & { runId: string }>
  ): Promise<CommittedMessageBatch<TState>> {
    if (!messages.length) {
      return [];
    }
    const [{ sessionId, runId }] = messages;
    if (messages.some((message) => message.sessionId !== sessionId || message.runId !== runId)) {
      throw new Error('Message batch must belong to one session and run');
    }
    return this.runWrite(
      () => {
        const committed: CommittedMessageBatch<TState> = [];
        let parentId = messages[0]!.parentId;
        for (const input of messages) {
          const message = this.insertMessage({ ...input, ...(parentId !== undefined ? { parentId } : {}) });
          committed.push(writeRunEvent(this.statements, sessionId, runId, { type: 'message_committed', message }));
          parentId = message.id;
        }
        return committed;
      },
      (envelopes) => {
        for (const envelope of envelopes) {
          this.updateBranchCache(envelope.message);
        }
      }
    );
  }

  async enqueueReferenceInbox(request: EnqueueReferenceInboxRequest): Promise<EnqueueReferenceInboxResult> {
    return this.runWrite(() => enqueueReferenceInbox(this.statements, request));
  }

  async listPendingReferenceInbox(sessionId: string, now: number): Promise<ReferenceInboxItem[]> {
    // 无资料时只查索引。有写入排队时必须排在它后面读取，不能漏掉刚到的资料。
    if (!this.writes?.hasPending && !hasPendingReferenceInbox(this.statements, sessionId)) {
      return [];
    }
    return this.runWrite(() =>
      listPendingReferenceInbox(this.statements, sessionId, now, (id) => this.branchVersion(id))
    );
  }

  async summarizeReferenceInbox(sessionId: string, now: number): Promise<ReferenceInboxSummary> {
    return this.runWrite(() => summarizeReferenceInbox(this.statements, sessionId, now));
  }

  async commitReferenceInbox(request: CommitReferenceInboxRequest): Promise<CommitReferenceInboxResult<TState>> {
    validateInboxCommit(request);
    return this.runWrite(
      () =>
        commitReferenceInbox(
          {
            statements: this.statements,
            activeLeafId: (id) => this.activeLeafId(id),
            branchVersion: (id) => this.branchVersion(id),
            insertMessage: (msg) => this.insertMessage(msg),
          },
          request
        ),
      (result) => {
        for (const envelope of result.committed) {
          this.updateBranchCache(envelope.message);
        }
      }
    );
  }

  async recordToolExecutionIntent(intent: ToolExecutionIntent): Promise<void> {
    return this.runWrite(() => {
      const { sessionId, runId, assistantMessageId, toolCallId, toolName, readOnly, status } = intent;
      const result = this.statements
        .get(`
      INSERT INTO tool_executions (session_id, run_id, assistant_message_id, tool_call_id, tool_name, read_only, status, started_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, assistant_message_id, tool_call_id) DO UPDATE SET
        status = excluded.status, started_at = excluded.started_at
      WHERE tool_executions.status = 'pending_approval' AND excluded.status = 'in_flight'
    `)
        .run(sessionId, runId, assistantMessageId, toolCallId, toolName, Number(readOnly), status, Date.now());
      if (result.changes !== 1) {
        throw new Error(`Invalid tool execution transition: ${toolCallId} -> ${status}`);
      }
    });
  }

  private insertMessage(msg: NewMessage): InternalMessage {
    if (!this.statements.get('SELECT id FROM sessions WHERE id = ?').get(msg.sessionId)) {
      throw sessionNotFound(msg.sessionId);
    }
    const leafId = this.activeLeafId(msg.sessionId);
    // 未显式指定 parentId 时挂在当前激活叶子下；显式传 null 则成为根节点。
    const parentId = msg.parentId !== undefined ? msg.parentId : leafId;
    if (parentId !== null && parentId !== leafId && !this.hasMessage(msg.sessionId, parentId)) {
      throw new Error(`Parent message ${parentId} not found in session ${msg.sessionId}`);
    }
    this.statements
      .get(
        `INSERT INTO messages (id, parent_id, session_id, run_id, role, content_json, model, protocol, usage_json, created_at, model_state_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        msg.id,
        parentId,
        msg.sessionId,
        msg.runId ?? null,
        msg.role,
        JSON.stringify(msg.content),
        msg.model ?? null,
        msg.protocol ?? null,
        msg.usage ? JSON.stringify(msg.usage) : null,
        msg.createdAt,
        msg.contextMeasurement || msg.modelOutcome || msg.reference || msg.branchSummary
          ? JSON.stringify({
              contextMeasurement: msg.contextMeasurement,
              modelOutcome: msg.modelOutcome,
              reference: msg.reference,
              branchSummary: msg.branchSummary,
            })
          : null
      );
    this.statements
      .get('UPDATE sessions SET active_leaf_id = ?, updated_at = ? WHERE id = ?')
      .run(msg.id, Date.now(), msg.sessionId);
    this.closeToolExecutions(msg, parentId);
    return { ...msg, parentId };
  }

  private closeToolExecutions(msg: NewMessage, parentId: string | null): void {
    if (msg.role === 'tool' && parentId && msg.runId) {
      const close = this.statements.get(`
        UPDATE tool_executions SET status = ?, finished_at = ?
        WHERE run_id = ? AND assistant_message_id = ? AND tool_call_id = ? AND status IN ('pending_approval', 'in_flight')
      `);
      for (const block of msg.content) {
        if (block.type === 'tool_result') {
          close.run(block.isError ? 'failed' : 'completed', msg.createdAt, msg.runId, parentId, block.toolCallId);
        }
      }
    }
  }

  /** 切换激活分支到指定消息（必须属于同一会话），不修改任何消息本身。 */
  async switchBranchLeaf(sessionId: string, leafMessageId: string | null): Promise<void> {
    await this.runWrite(
      () => {
        if (leafMessageId !== null && !this.hasMessage(sessionId, leafMessageId)) {
          throw new Error(`Target leaf message ${leafMessageId} not found in session ${sessionId}`);
        }
        const updated = this.statements
          .get(
            `UPDATE sessions
             SET active_leaf_id = ?, branch_version = branch_version + 1, updated_at = ?
             WHERE id = ?`
          )
          .run(leafMessageId, Date.now(), sessionId);
        if (!updated.changes) {
          throw sessionNotFound(sessionId);
        }
        this.statements
          .get(
            `UPDATE reference_inbox
             SET status = 'stale', reason = 'branch_switched'
             WHERE session_id = ? AND status = 'pending'`
          )
          .run(sessionId);
      },
      () => this.branches.invalidate(sessionId)
    );
  }

  /** 更新标题、系统提示或会话级自动放行工具列表；未出现在 patch 中的字段保持不变。 */
  async updateSessionMeta(sessionId: string, patch: SessionMetaPatch): Promise<SessionRecord<TState>> {
    return this.runWrite(() => {
      const existing = this.readSession(sessionId);
      if (!existing) {
        throw sessionNotFound(sessionId);
      }
      const nextTitle = patch.title !== undefined ? patch.title : existing.title;
      const nextSystemPrompt = patch.systemPrompt !== undefined ? patch.systemPrompt : (existing.systemPrompt ?? null);
      const nextAutoApproved =
        patch.autoApprovedTools !== undefined
          ? Array.from(new Set(patch.autoApprovedTools))
          : existing.autoApprovedTools;
      this.statements
        .get(
          `UPDATE sessions
           SET title = ?, system_prompt = ?, auto_approved_tools_json = ?,
               approval_mode = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          nextTitle,
          nextSystemPrompt,
          JSON.stringify(nextAutoApproved),
          (patch.approvalMode === undefined ? existing.approvalMode : patch.approvalMode) ?? 'default',
          Date.now(),
          sessionId
        );
      return this.readSession(sessionId)!;
    });
  }

  /** 写入压缩摘要及其覆盖的最后一条消息 id（传 null 可清除），供 applyContextWindow 切片使用。 */
  async setContextSummary(
    sessionId: string,
    summary: string | null,
    untilMessageId: string | null
  ): Promise<SessionRecord<TState>> {
    return this.runWrite(() => {
      const existing = this.readSession(sessionId);
      if (!existing) {
        throw sessionNotFound(sessionId);
      }
      this.statements
        .get('UPDATE sessions SET context_summary = ?, context_summary_until_id = ?, updated_at = ? WHERE id = ?')
        .run(summary, untilMessageId, Date.now(), sessionId);
      return this.readSession(sessionId)!;
    });
  }

  /** 删除会话及其全部运行、事件与消息，在 IMMEDIATE 事务中完成。 */
  async deleteSession(sessionId: string): Promise<void> {
    this.runImmediateWrite(
      () => {
        const existing = this.statements.get('SELECT id FROM sessions WHERE id = ?').get(sessionId) as
          | { id: string }
          | undefined;
        if (!existing) {
          throw sessionNotFound(sessionId);
        }
        this.statements.get('DELETE FROM pending_approvals WHERE session_id = ?').run(sessionId);
        this.statements.get('DELETE FROM reference_inbox WHERE session_id = ?').run(sessionId);
        this.statements.get('DELETE FROM session_events WHERE session_id = ?').run(sessionId);
        this.statements.get('DELETE FROM tool_executions WHERE session_id = ?').run(sessionId);
        this.statements.get('DELETE FROM runs WHERE session_id = ?').run(sessionId);
        // messages.parent_id 是自引用外键：先断开引用再删除，避免外键冲突。
        this.statements.get('UPDATE messages SET parent_id = NULL WHERE session_id = ?').run(sessionId);
        this.statements.get('DELETE FROM messages WHERE session_id = ?').run(sessionId);
        this.statements.get('DELETE FROM sessions WHERE id = ?').run(sessionId);
      },
      () => this.branches.invalidate(sessionId)
    );
  }

  async getDomainState(sessionId: string): Promise<TState> {
    return this.runRead(() => {
      const row = this.statements.get('SELECT domain_state_json FROM sessions WHERE id = ?').get(sessionId) as
        | { domain_state_json: string }
        | undefined;
      if (!row) {
        throw sessionNotFound(sessionId);
      }
      return JSON.parse(row.domain_state_json) as TState;
    });
  }

  async setDomainState(sessionId: string, state: TState): Promise<void> {
    await this.runWrite(() => {
      this.statements
        .get('UPDATE sessions SET domain_state_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(state), Date.now(), sessionId);
    });
  }

  /** 调用账目复用低频持久事件，不另复制一份用量表。汇总包含筛选范围的全部页。 */
  async queryModelCalls(query: ModelCallQuery = {}): Promise<ModelCallPage> {
    return this.runRead(() => queryModelCalls(this.db, query));
  }

  /**
   * 创建 running 状态的运行记录。triggerMessageId 指定触发本次运行的用户消息；
   * 未指定时回退为调用时的激活叶子（仅作兼容，正常运行路径都会显式传入）。
   */
  async createRun(sessionId: string, runId: string = randomUUID(), triggerMessageId?: string): Promise<string> {
    return this.runWrite(() => {
      const inserted = this.statements
        .get(
          `INSERT INTO runs (id, session_id, status, trigger_message_id, branch_version, started_at, tool_journal_enabled)
           SELECT ?, id, 'running', ?, branch_version, ?, 1 FROM sessions WHERE id = ?`
        )
        .run(runId, triggerMessageId ?? this.activeLeafId(sessionId), Date.now(), sessionId);
      if (!inserted.changes) {
        throw sessionNotFound(sessionId);
      }
      return runId;
    });
  }

  /** 写入运行终态、累计用量与错误；leaf_message_id 记录结束时会话的激活叶子。 */
  async finishRun(runId: string, status: RunStatus, totalUsage: TokenUsage, error?: AgentError): Promise<void> {
    return this.runWrite(() => this.writeRunStatus(runId, status, totalUsage, error));
  }

  private writeRunStatus(runId: string, status: RunStatus, totalUsage: TokenUsage, error?: AgentError): void {
    const runRow = this.statements.get('SELECT session_id FROM runs WHERE id = ?').get(runId) as
      | { session_id: string }
      | undefined;
    const leafMessageId = runRow ? this.activeLeafId(runRow.session_id) : null;
    this.statements
      .get(
        `UPDATE runs
         SET status = ?, leaf_message_id = ?, total_usage_json = ?, error_json = ?, ended_at = ?
         WHERE id = ?`
      )
      .run(status, leafMessageId, JSON.stringify(totalUsage), error ? JSON.stringify(error) : null, Date.now(), runId);
    if (runRow && (status === 'failed' || status === 'cancelled')) {
      this.statements
        .get(
          `UPDATE reference_inbox
           SET status = 'stale', reason = 'source_run_failed'
           WHERE session_id = ? AND source_run_id = ? AND status = 'pending'`
        )
        .run(runRow.session_id, runId);
    }
    this.statements.get('DELETE FROM pending_approvals WHERE run_id = ?').run(runId);
  }

  /** 会话的运行记录，按开始时间倒序。 */
  async getRuns(sessionId: string): Promise<RunRecord[]> {
    return this.runRead(() => this.readRuns(sessionId));
  }

  /** 按运行主键直接查询，避免 CLI 等待运行时扫描所有会话与历史。 */
  async getRun(runId: string): Promise<RunRecord | null> {
    return this.runRead(() => {
      const row = this.statements.get('SELECT * FROM runs WHERE id = ?').get(runId) as unknown as RawRunRow | undefined;
      return row ? mapRunRecord(row) : null;
    });
  }

  /** 追加运行追踪事件。seq 在单个运行内递增（run_finished 也计入）。 */
  async appendEvent(sessionId: string, runId: string, event: AgentEvent<TState>): Promise<void> {
    await this.appendRunEventWithSessionEvent(sessionId, runId, event);
  }

  async appendRunEventWithSessionEvent(
    sessionId: string,
    runId: string,
    event: AgentEvent<TState>
  ): Promise<AgentEventEnvelope<TState>> {
    return this.runWrite(() => writeRunEvent(this.statements, sessionId, runId, event));
  }

  /** 追加公共持久事件，返回带 eventId、timestamp 与 cursor 的事件信封。 */
  async appendSessionEvent(sessionId: string, event: AgentEvent<TState>): Promise<AgentEventEnvelope<TState>> {
    return this.runWrite(() => insertSessionEvent(this.statements, sessionId, event));
  }

  async getEventCursor(): Promise<number> {
    return this.runRead(() => getEventCursor(this.statements));
  }

  async getEventsAfter(
    cursor: number,
    limit = 1000,
    filter: AgentEventFilter = {}
  ): Promise<AgentEventEnvelope<TState>[]> {
    return this.runRead(() => getEventsAfter<TState>(this.db, cursor, limit, filter));
  }

  async getSubscriptionEventsAfter(
    sessionId: string,
    cursor: number,
    limit: number
  ): Promise<AgentEventEnvelope<TState>[]> {
    return this.runRead(() => getSubscriptionEventsAfter<TState>(this.db, sessionId, cursor, limit));
  }

  async getSessionEvents(sessionId: string, limit = 200): Promise<StoredRunEvent[]> {
    return this.runRead(() => getSessionEvents(this.statements, sessionId, limit));
  }

  /** 持久化或更新通过 skill_import 导入的 Skill。 */
  async saveImportedSkills(records: ImportedSkillRecord[]): Promise<void> {
    this.runImmediateWrite(() => {
      for (const row of records) {
        this.writeSkill(row);
      }
    });
  }

  async saveImportedSkill(record: ImportedSkillRecord): Promise<void> {
    this.runImmediateWrite(() => this.writeSkill(record));
  }

  private writeSkill(record: ImportedSkillRecord): void {
    this.statements
      .get(
        `INSERT INTO imported_skills (name, definition_json, analysis_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           definition_json = excluded.definition_json,
           analysis_json = excluded.analysis_json,
           updated_at = excluded.updated_at`
      )
      .run(
        record.definition.name,
        JSON.stringify({ ...record.definition, library: record.library }),
        record.analysis ? JSON.stringify(record.analysis) : null,
        record.createdAt,
        record.updatedAt
      );
  }

  /** 读取所有通过 skill_import 持久化的 Skill（按创建时间升序）。 */
  async listImportedSkills(): Promise<ImportedSkillRecord[]> {
    return this.runRead(() => {
      const rows = this.statements
        .get('SELECT * FROM imported_skills ORDER BY created_at ASC, name ASC')
        .all() as unknown as RawImportedSkillRow[];
      return rows.map(mapImportedSkill);
    });
  }

  /** 删除一个已导入的持久化 Skill。 */
  async deleteImportedSkill(name: string): Promise<void> {
    this.runImmediateWrite(() => {
      this.statements.get('DELETE FROM imported_skills WHERE name = ?').run(name);
    });
  }

  /** 持久化待审批快照并将运行状态切为 waiting_approval，支持跨重启恢复。 */
  async savePendingApproval(record: DurablePendingApproval): Promise<void> {
    await this.runWrite(() => this.writeApproval(record));
  }

  private writeApproval(record: DurablePendingApproval): void {
    this.statements
      .get(
        `INSERT INTO pending_approvals (
             run_id, session_id, assistant_message_id, tool_call_id, tool_name,
             input_json, allow_session_auto_approve, expires_at, resume_context_json, created_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(run_id) DO UPDATE SET
             assistant_message_id = excluded.assistant_message_id,
             tool_call_id = excluded.tool_call_id,
             tool_name = excluded.tool_name,
             input_json = excluded.input_json,
             allow_session_auto_approve = excluded.allow_session_auto_approve,
             expires_at = excluded.expires_at,
             resume_context_json = excluded.resume_context_json,
             created_at = excluded.created_at`
      )
      .run(
        record.runId,
        record.sessionId,
        record.assistantMessageId,
        record.toolCallId,
        record.toolName,
        JSON.stringify(record.input),
        record.allowSessionAutoApprove ? 1 : 0,
        record.expiresAt ?? null,
        JSON.stringify(record.resumeContext),
        record.createdAt
      );
    const updated = this.statements
      .get(
        `UPDATE runs SET status = 'waiting_approval' WHERE id = ? AND session_id = ? AND status IN ('running', 'waiting_approval')`
      )
      .run(record.runId, record.sessionId);
    if (!updated.changes) {
      throw new Error('Run not active: ' + record.runId);
    }
  }

  async getPendingApproval(runId: string): Promise<DurablePendingApproval | null> {
    return this.runRead(() => {
      const row = this.statements.get('SELECT * FROM pending_approvals WHERE run_id = ?').get(runId) as
        | RawPendingApprovalRow
        | undefined;
      return row ? mapPendingApproval(row) : null;
    });
  }

  async getSessionPendingApproval(sessionId: string): Promise<DurablePendingApproval | null> {
    return this.runRead(() => {
      const row = this.statements
        .get('SELECT * FROM pending_approvals WHERE session_id = ? ORDER BY created_at DESC LIMIT 1')
        .get(sessionId) as RawPendingApprovalRow | undefined;
      return row ? mapPendingApproval(row) : null;
    });
  }

  async listPendingApprovals(): Promise<DurablePendingApproval[]> {
    return this.runRead(() => {
      const rows = this.statements
        .get('SELECT * FROM pending_approvals ORDER BY created_at ASC')
        .all() as unknown as RawPendingApprovalRow[];
      return rows.map(mapPendingApproval);
    });
  }

  async claimPendingApproval(event: ApprovalResolvedEvent): Promise<AgentEventEnvelope<TState> | null> {
    return this.runWrite(() => {
      const row = this.statements
        .get('DELETE FROM pending_approvals WHERE run_id = ? AND tool_call_id = ? RETURNING session_id')
        .get(event.runId, event.toolCallId);
      if (!row) {
        return null;
      }
      this.statements.get(`UPDATE runs SET status = 'running' WHERE id = ?`).run(event.runId);
      return insertSessionEvent(this.statements, String(row.session_id), event);
    });
  }

  async migrationSource(): Promise<{ source: string; orphanEvents: ArchivedEvent[] }> {
    return this.runImmediateWrite(() => readMigrationSource(this.db));
  }

  async initializeMigration(seed: MigrationSeed): Promise<string[]> {
    return this.runImmediateWrite(() => initializeMigration(this.db, seed));
  }

  async exportSession(id: string): Promise<SessionArchive<TState>> {
    return this.runRead(() =>
      exportSession(
        {
          db: this.db,
          readSession: (sessionId) => this.readSession(sessionId),
          branchVersion: (sessionId) => this.branchVersion(sessionId),
          readAllSessionMessages: (sessionId) => this.readAllSessionMessages(sessionId),
          readRuns: (sessionId) => this.readRuns(sessionId),
        },
        id
      )
    );
  }

  async importSession(data: SessionArchive<TState>): Promise<void> {
    this.runImmediateWrite(
      () =>
        importSession(
          {
            db: this.db,
            activeLeafId: (sessionId) => this.activeLeafId(sessionId),
            insertMessage: (msg) => this.insertMessage(msg),
            writeApproval: (record) => this.writeApproval(record),
          },
          data
        ),
      () => this.branches.invalidate(data.session.id)
    );
  }

  async close(): Promise<void> {
    this.writes?.flush();
    this.branches.clear();
    this.statements.clear();
    this.db.close();
  }
}
