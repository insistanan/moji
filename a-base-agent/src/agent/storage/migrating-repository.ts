import type {
  AgentEvent,
  AgentEventEnvelope,
  AgentEventFilter,
  ImportedSkillRecord,
  ModelCallPage,
  ModelCallQuery,
  ModelCallRecord,
  SessionMetaPatch,
  SubagentSession,
  TokenUsage,
  AgentError,
  RunStatus,
} from '#agent/protocol/types.ts';
import { addUsage } from '#agent/protocol/usage.ts';
import {
  resolveModelCallPagination,
  type ApprovalResolvedEvent,
  type CommitReferenceInboxRequest,
  type CreateForkedSessionInput,
  type EnqueueReferenceInboxRequest,
  type SessionRepository,
  type NewMessage,
  type DurablePendingApproval,
  type ToolExecutionIntent,
} from './session-repository.ts';
import { prepareArchive, type MigrationStorage } from './migration-data.ts';

function collectModelCalls(query: ModelCallQuery) {
  const { after, limit } = resolveModelCallPagination(query);
  const totalUsage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    accounting: 'inclusive',
  };
  const calls: ModelCallPage['calls'] = [];
  let unreportedCalls = 0;
  let hasMore = false;
  const matchesCall = (call: ModelCallRecord) =>
    !(
      (query.runId && call.runId !== query.runId) ||
      (query.rootRunId && call.rootRunId !== query.rootRunId) ||
      (query.kind && call.kind !== query.kind)
    );
  function append(call: ModelCallRecord, cursor: number) {
    if (!matchesCall(call)) {
      return;
    }
    if (call.usage) {
      addUsage(totalUsage, call.usage);
    }
    if (!call.usage || call.usageComplete === false) {
      unreportedCalls++;
    }
    if (cursor <= after) {
      return;
    }
    if (calls.length < limit) {
      calls.push({ ...call, cursor });
    } else {
      hasMore = true;
    }
  }
  function page(): ModelCallPage {
    return { calls, totalUsage, unreportedCalls, hasMore, nextCursor: calls.at(-1)?.cursor ?? after };
  }
  return { append, page };
}

/** 旧库由本实例独占，初始化后冻结。首次操作先迁入，所有新事实只写主库。 */
export class MigratingRepository<S> implements Required<SessionRepository<S>> {
  private readonly primary: MigrationStorage<S>;
  private readonly legacy: MigrationStorage<S>;
  private readonly pending = new Set<string>();
  private readonly failed = new Set<string>();
  private readonly moving = new Map<string, Promise<void>>();
  private readonly suspended = new Set<string>();
  private migrated = 0;
  private timer?: ReturnType<typeof setInterval>;
  private closing?: Promise<void>;
  private constructor(primary: MigrationStorage<S>, legacy: MigrationStorage<S>) {
    this.primary = primary;
    this.legacy = legacy;
  }
  static async open<S>(
    primary: MigrationStorage<S>,
    legacy: MigrationStorage<S>,
    { cursorGap = 100_000, intervalMs = 30_000 } = {}
  ) {
    if (primary === legacy) {
      throw new Error('Migration requires distinct repositories');
    }
    const highWater = await legacy.getEventCursor();
    const floor = highWater + cursorGap;
    if (
      !Number.isSafeInteger(floor) ||
      cursorGap < 1 ||
      !Number.isSafeInteger(intervalMs) ||
      intervalMs < 0 ||
      intervalMs > 2147483647
    ) {
      throw new Error('Invalid migration options');
    }
    const repo = new MigratingRepository(primary, legacy);
    const { source, orphanEvents } = await legacy.migrationSource();
    const done = new Set(
      // 连同游标水位一起绑定，拒绝两次启动之间又产生了新事件的旧库。
      await primary.initializeMigration({
        orphanEvents,
        source: `${source}:${highWater}`,
        highWater,
        floor,
        skills: await legacy.listImportedSkills(),
      })
    );
    const existing = new Set((await primary.listSessions()).map((s) => s.id));
    for (const s of await legacy.listSessions()) {
      if (done.has(s.id) || existing.has(s.id)) {
        repo.migrated++;
      } else {
        repo.pending.add(s.id);
      }
    }
    for (const approval of await legacy.listPendingApprovals()) {
      repo.suspended.add(approval.sessionId);
    }
    if (intervalMs && repo.pending.size) {
      repo.timer = setInterval(() => {
        if (!repo.moving.size) {
          void repo.migrateNext().catch((error) => console.error('[migration] 后台迁移失败:', error));
        }
      }, intervalMs);
      repo.timer.unref();
    }
    return repo;
  }
  progress() {
    return { remaining: this.pending.size, migrated: this.migrated, failed: this.failed.size };
  }
  async migrateNext() {
    for (const id of this.pending) {
      if (this.suspended.has(id) || this.moving.has(id)) {
        continue;
      }
      await this.move(id);
      return true;
    }
    return false;
  }
  private async move(id: string) {
    if (this.closing) {
      throw new Error('Migration repository closed');
    }
    if (!this.pending.has(id)) {
      return;
    }
    const current = this.moving.get(id);
    if (current) {
      return current;
    }
    const task = this.legacy
      .exportSession(id)
      .then((archive) => this.primary.importSession(prepareArchive(archive)))
      .then(() => {
        this.pending.delete(id);
        this.failed.delete(id);
        this.migrated++;
        if (!this.pending.size) {
          clearInterval(this.timer);
        }
      })
      .catch((error) => {
        this.failed.add(id);
        // 失败会话排到队尾，避免饿死其余会话。
        this.pending.delete(id);
        this.pending.add(id);
        throw error;
      })
      .finally(() => this.moving.delete(id));
    this.moving.set(id, task);
    await task;
  }
  private async byRun(id: string) {
    const primary = await this.primary.getRun(id);
    if (primary || !this.pending.size) {
      return;
    }
    const run = await this.legacy.getRun(id);
    if (run) {
      await this.move(run.sessionId);
    }
  }
  async isModeInUse(modeId: string, defaultId: string | null) {
    const pending = [...this.pending];
    return (
      (await this.primary.isModeInUse(modeId, defaultId)) ||
      (pending.length > 0 && (await this.legacy.isModeInUse(modeId, defaultId, pending)))
    );
  }
  async listSessions() {
    if (!this.pending.size) {
      return this.primary.listSessions();
    }
    const old = (await this.legacy.listSessions()).filter((s) => this.pending.has(s.id));
    const result = new Map(old.map((s) => [s.id, s]));
    for (const s of await this.primary.listSessions()) {
      result.set(s.id, s);
    }
    return [...result.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  }
  async ensureSession(id: string, state: S, title?: string) {
    await this.move(id);
    return this.primary.ensureSession(id, state, title);
  }
  async createSubagentSession(id: string, state: S, title: string, subagent: SubagentSession) {
    await this.move(subagent.parentSessionId);
    await this.move(id);
    return this.primary.createSubagentSession(id, state, title, subagent);
  }
  async createForkedSession(input: CreateForkedSessionInput<S>) {
    if (input.side) {
      await this.move(input.side.parentSessionId);
    }
    await this.move(input.sessionId);
    return this.primary.createForkedSession(input);
  }
  async getSession(id: string) {
    await this.move(id);
    return this.primary.getSession(id);
  }
  async getActiveBranchMessages(id: string) {
    await this.move(id);
    return this.primary.getActiveBranchMessages(id);
  }
  async getAllSessionMessages(id: string) {
    await this.move(id);
    return this.primary.getAllSessionMessages(id);
  }
  async recordToolExecutionIntent(intent: ToolExecutionIntent) {
    await this.move(intent.sessionId);
    return this.primary.recordToolExecutionIntent(intent);
  }
  async appendMessage(msg: NewMessage) {
    await this.move(msg.sessionId);
    return this.primary.appendMessage(msg);
  }
  async commitMessageWithEvent(msg: NewMessage & { runId: string }) {
    await this.move(msg.sessionId);
    return this.primary.commitMessageWithEvent(msg);
  }
  async commitMessageBatchWithEvents(messages: Array<NewMessage & { runId: string }>) {
    const sessionId = messages[0]?.sessionId;
    if (sessionId !== undefined) {
      await this.move(sessionId);
    }
    return this.primary.commitMessageBatchWithEvents(messages);
  }
  async enqueueReferenceInbox(request: EnqueueReferenceInboxRequest) {
    await this.move(request.sessionId);
    return this.primary.enqueueReferenceInbox(request);
  }
  async listPendingReferenceInbox(sessionId: string, now: number) {
    await this.move(sessionId);
    return this.primary.listPendingReferenceInbox(sessionId, now);
  }
  async summarizeReferenceInbox(sessionId: string, now: number) {
    await this.move(sessionId);
    return this.primary.summarizeReferenceInbox(sessionId, now);
  }
  async commitReferenceInbox(request: CommitReferenceInboxRequest) {
    await this.move(request.sessionId);
    return this.primary.commitReferenceInbox(request);
  }
  async switchBranchLeaf(id: string, leaf: string | null) {
    await this.move(id);
    return this.primary.switchBranchLeaf(id, leaf);
  }
  async updateSessionMeta(id: string, patch: SessionMetaPatch) {
    await this.move(id);
    return this.primary.updateSessionMeta(id, patch);
  }
  async setContextSummary(id: string, summary: string | null, until: string | null) {
    await this.move(id);
    return this.primary.setContextSummary(id, summary, until);
  }
  async deleteSession(id: string) {
    await this.move(id);
    return this.primary.deleteSession(id);
  }
  async getDomainState(id: string) {
    await this.move(id);
    return this.primary.getDomainState(id);
  }
  async setDomainState(id: string, state: S) {
    await this.move(id);
    return this.primary.setDomainState(id, state);
  }
  async createRun(id: string, run?: string, trigger?: string) {
    await this.move(id);
    return this.primary.createRun(id, run, trigger);
  }
  async finishRun(run: string, status: RunStatus, usage: TokenUsage, error?: AgentError) {
    await this.byRun(run);
    return this.primary.finishRun(run, status, usage, error);
  }
  async getRuns(id: string) {
    await this.move(id);
    return this.primary.getRuns(id);
  }
  async getRun(run: string) {
    await this.byRun(run);
    return this.primary.getRun(run);
  }
  async appendEvent(id: string, run: string, event: AgentEvent<S>) {
    await this.move(id);
    return this.primary.appendEvent(id, run, event);
  }
  async appendRunEventWithSessionEvent(id: string, run: string, event: AgentEvent<S>) {
    await this.move(id);
    return this.primary.appendRunEventWithSessionEvent(id, run, event);
  }
  async appendSessionEvent(id: string, event: AgentEvent<S>) {
    await this.move(id);
    return this.primary.appendSessionEvent(id, event);
  }
  async getSessionEvents(id: string, limit?: number) {
    await this.move(id);
    return this.primary.getSessionEvents(id, limit);
  }
  getEventCursor() {
    return this.primary.getEventCursor();
  }
  private async merge(
    cursor: number,
    limit: number,
    read: (db: MigrationStorage<S>, after: number) => Promise<AgentEventEnvelope<S>[]>
  ) {
    if (!this.pending.size) {
      return read(this.primary, cursor);
    }
    const pending = new Set(this.pending);
    const rows = new Map<number, AgentEventEnvelope<S>>();
    let after = cursor;
    while (rows.size < limit) {
      const page = await read(this.legacy, after);
      for (const row of page) {
        if (pending.has(row.sessionId)) {
          rows.set(row.cursor!, row);
        }
      }
      if (page.length < limit) {
        break;
      }
      after = page.at(-1)!.cursor!;
    }
    for (const row of await read(this.primary, cursor)) {
      rows.set(row.cursor!, row);
    }
    return [...rows.values()].sort((a, b) => a.cursor! - b.cursor!).slice(0, limit);
  }
  getEventsAfter(cursor: number, limit = 1000, filter?: AgentEventFilter) {
    return this.merge(cursor, limit, (db, after) => db.getEventsAfter(after, limit, filter));
  }
  getSubscriptionEventsAfter(id: string, cursor: number, limit: number) {
    return this.merge(cursor, limit, (db, after) => db.getSubscriptionEventsAfter(id, after, limit));
  }
  private async modelCallScope(sessionId: string) {
    const scope = new Set([sessionId]);
    const sessions = (await this.listSessions()).sort((a, b) => (a.subagent?.depth ?? 0) - (b.subagent?.depth ?? 0));
    for (const s of sessions) {
      if (s.subagent && scope.has(s.subagent.parentSessionId)) {
        scope.add(s.id);
      }
    }
    return scope;
  }

  async queryModelCalls(query: ModelCallQuery = {}): Promise<ModelCallPage> {
    if (query.sessionId !== undefined && !query.includeDescendants) {
      await this.move(query.sessionId);
      return this.primary.queryModelCalls(query);
    }
    if (!this.pending.size) {
      return this.primary.queryModelCalls(query);
    }
    const result = collectModelCalls(query);
    const scope = query.sessionId ? await this.modelCallScope(query.sessionId) : undefined;
    let cursor = 0;
    for (;;) {
      const rows = await this.getEventsAfter(cursor, 500, { types: ['model_call_finished'] });
      for (const e of rows) {
        cursor = e.cursor!;
        if (e.type !== 'model_call_finished' || (scope && !scope.has(e.sessionId))) {
          continue;
        }
        result.append(e.call, cursor);
      }
      if (rows.length < 500) {
        break;
      }
    }
    return result.page();
  }
  listImportedSkills() {
    return this.primary.listImportedSkills();
  }
  saveImportedSkills(records: ImportedSkillRecord[]) {
    return this.primary.saveImportedSkills(records);
  }
  saveImportedSkill(record: ImportedSkillRecord) {
    return this.primary.saveImportedSkill(record);
  }
  deleteImportedSkill(name: string) {
    return this.primary.deleteImportedSkill(name);
  }
  async savePendingApproval(record: DurablePendingApproval) {
    await this.move(record.sessionId);
    return this.primary.savePendingApproval(record);
  }
  async getPendingApproval(run: string) {
    await this.byRun(run);
    return this.primary.getPendingApproval(run);
  }
  async getSessionPendingApproval(id: string) {
    await this.move(id);
    return this.primary.getSessionPendingApproval(id);
  }
  async listPendingApprovals() {
    const old = (await this.legacy.listPendingApprovals()).filter((a) => this.pending.has(a.sessionId));
    const rows = new Map(old.map((a) => [a.runId, a]));
    for (const a of await this.primary.listPendingApprovals()) {
      rows.set(a.runId, a);
    }
    return [...rows.values()].sort((a, b) => a.createdAt - b.createdAt);
  }
  async claimPendingApproval(event: ApprovalResolvedEvent) {
    await this.byRun(event.runId);
    return this.primary.claimPendingApproval(event);
  }
  close() {
    this.closing ??= this.shutdown();
    return this.closing;
  }
  private async shutdown() {
    clearInterval(this.timer);
    await Promise.allSettled(this.moving.values());
    const results = await Promise.allSettled([this.primary.close(), this.legacy.close()]);
    const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
    if (errors.length) {
      throw new AggregateError(errors, 'Migration shutdown failed');
    }
  }
}
