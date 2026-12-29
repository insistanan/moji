import type { ApprovalBroker } from '#agent/application/approval/approval-broker.ts';
import { supportsDurableApprovals } from '#agent/application/approval/approval-capability.ts';
import type { CompactionCoordinator } from '#agent/application/compaction/compaction-coordinator.ts';
import type {
  AgentEventEnvelope,
  AgentEventPage,
  AgentEventQuery,
  AgentTraces,
  InternalMessage,
  ModelCallPage,
  ModelCallQuery,
  PendingApproval,
  RunRecord,
  RunState,
  SessionDirectory,
  SessionHistory,
  SessionRecord,
  SessionSnapshot,
  SessionState,
} from '#agent/protocol/types.ts';
import { applyContextWindow, projectModelHistory } from '#agent/runtime/context/context-window.ts';
import { latestReplayStop } from '#agent/runtime/context/image-policy.ts';
import type { BackgroundTaskManager } from '#agent/runtime/tasks/background-tasks.ts';
import type { DurablePendingApproval } from '#agent/storage/session-repository.ts';
import type { QuestionBroker } from './question-broker.ts';
import type { AgentServiceConfig } from './service-config.ts';
import { AgentServiceError } from './service-error.ts';
import type { SessionActivity } from './session-activity.ts';
import { toQueuedSteeringItem } from './steering.ts';

interface SnapshotBuilderDeps<TState> {
  config: AgentServiceConfig<TState>;
  activity: SessionActivity<TState>;
  approvals: ApprovalBroker;
  questions: QuestionBroker;
  compaction: CompactionCoordinator<TState>;
  taskManager: BackgroundTaskManager;
  assertOpen: () => void;
  requireSession: (sessionId: string) => Promise<SessionRecord<TState>>;
}

/** 快照与只读查询组装器：负责会话状态/历史/目录、上下文估算缓存及运行/事件/轨迹/调用记录查询。 */
export function createSnapshotBuilder<TState>(deps: SnapshotBuilderDeps<TState>) {
  const estimates = new Map<
    string,
    { leaf: string | null; until: string | null; summary: string | null; tokens: number }
  >();

  function invalidateEstimate(sessionId: string): void {
    estimates.delete(sessionId);
  }

  function toPendingApproval(durable: DurablePendingApproval): PendingApproval {
    return {
      runId: durable.runId,
      toolCallId: durable.toolCallId,
      toolName: durable.toolName,
      input: structuredClone(durable.input),
      allowSessionAutoApprove: durable.allowSessionAutoApprove,
      ...(durable.expiresAt !== undefined ? { expiresAt: durable.expiresAt } : {}),
    };
  }

  async function getEffectivePendingApproval(runId: string): Promise<PendingApproval | null> {
    const live = deps.approvals.getPending(runId);
    const { repo } = deps.config;
    if (live || !supportsDurableApprovals(repo)) {
      return live;
    }
    const durable = await repo.getPendingApproval(runId);
    return durable ? toPendingApproval(durable) : null;
  }

  async function getSessionPendingApproval(sessionId: string): Promise<PendingApproval | null> {
    const op = deps.activity.operation(sessionId);
    const live = op?.kind === 'run' ? deps.approvals.getPending(op.id) : null;
    const { repo } = deps.config;
    if (live || !supportsDurableApprovals(repo)) {
      return live;
    }
    const durable = await repo.getSessionPendingApproval(sessionId);
    return durable ? toPendingApproval(durable) : null;
  }

  function estimateActiveBranchTokens(
    sessionId: string,
    session: SessionRecord<TState>,
    activeBranch: InternalMessage[]
  ): number {
    const leaf = activeBranch.at(-1)?.id ?? null;
    const until = session.contextSummaryUntilId ?? null;
    const summary = session.contextSummary ?? null;
    const cached = estimates.get(sessionId);
    if (cached && cached.leaf === leaf && cached.until === until && cached.summary === summary) {
      return cached.tokens;
    }
    const estimatedTokens = applyContextWindow({
      messages: projectModelHistory(activeBranch),
      summary,
      summaryUntilId: until,
      maxHistoryTokens: Number.MAX_SAFE_INTEGER,
    }).estimatedTokens;
    // 摘要在同一边界重写也会更新缓存，Map 保留插入顺序即可满足按会话容量上限。
    if (!cached && estimates.size >= 64) {
      estimates.delete(estimates.keys().next().value!);
    }
    estimates.set(sessionId, { leaf, until, summary, tokens: estimatedTokens });
    return estimatedTokens;
  }

  async function listSessions(): Promise<SessionRecord<TState>[]> {
    return await deps.config.repo.listSessions();
  }

  /** 从仓储读取权威运行记录，支持已完成运行和进程重启后的查询。 */
  async function getRun(runId: string): Promise<RunRecord> {
    const run = await deps.config.repo.getRun(runId);
    if (!run) {
      throw new AgentServiceError('RUN_NOT_FOUND', '运行不存在', 404);
    }
    return run;
  }

  /** 运行状态与当前待处理的人工输入，含跨重启的持久审批。 */
  async function getRunState(runId: string): Promise<RunState> {
    const run = await getRun(runId);
    const pendingApproval = await getEffectivePendingApproval(runId);
    const pendingQuestion = deps.questions.getPending(runId);
    return {
      run: pendingApproval && run.status === 'running' ? { ...run, status: 'waiting_approval' } : run,
      pendingApproval,
      ...(pendingQuestion && { pendingQuestion }),
    };
  }

  /** 旧版聚合接口：只在兼容调用中组合目录、完整历史和当前会话状态。 */
  async function getSnapshot(sessionId: string): Promise<SessionSnapshot<TState>> {
    return {
      ...(await getSessionState(sessionId)),
      ...(await getSessionHistory(sessionId)),
      sessions: await listSessions(),
    };
  }

  async function getSessionDirectory(): Promise<SessionDirectory<TState>> {
    const eventCursor = await deps.config.repo.getEventCursor();
    return { sessions: await listSessions(), eventCursor };
  }

  async function getSessionHistory(sessionId: string): Promise<SessionHistory> {
    await deps.requireSession(sessionId);
    const pending = await getSessionPendingApproval(sessionId);
    return {
      allMessages: await deps.config.repo.getAllSessionMessages(sessionId),
      runs: (await deps.config.repo.getRuns(sessionId)).map((run) =>
        pending?.runId === run.id ? { ...run, status: 'waiting_approval' as const } : run
      ),
    };
  }

  /** 当前会话恢复状态，不查询全局目录、旁支消息或历史运行。 */
  async function getSessionState(sessionId: string): Promise<SessionState<TState>> {
    const eventCursor = await deps.config.repo.getEventCursor();
    const session = await deps.requireSession(sessionId);
    const operation = deps.activity.operation(sessionId);
    // 只有运行类操作才有对应的运行条目，压缩期间 activeRun 为 undefined
    const activeRun = operation?.kind === 'run' ? deps.activity.run(operation.id) : undefined;
    const activeBranch = await deps.config.repo.getActiveBranchMessages(sessionId);
    const imageReplayStoppedAt = latestReplayStop(activeBranch, deps.activity.lastModel(sessionId)?.contextWindow);
    const pendingApproval = await getSessionPendingApproval(sessionId);
    const estimatedTokens = estimateActiveBranchTokens(sessionId, session, activeBranch);
    return {
      session,
      activeBranch,
      ...(imageReplayStoppedAt && { imageReplayStoppedAt }),
      activeRunId: activeRun ? operation!.id : (pendingApproval?.runId ?? null),
      activeOperation: activeRun?.compacting ? 'compact' : (operation?.kind ?? (pendingApproval ? 'run' : null)),
      pendingApproval,
      pendingQuestion: activeRun ? deps.questions.getPending(activeRun.draft.runId) : null,
      compactionProgress: deps.compaction.progress(sessionId),
      queuedSteering: activeRun?.steeringQueue.map(toQueuedSteeringItem) ?? [],
      backgroundTasks: deps.taskManager.listForSession(sessionId),
      // 草稿深拷贝后返回，避免调用方修改服务内部状态
      streamingDraft: activeRun ? structuredClone(activeRun.draft) : null,
      estimatedTokens,
      eventCursor,
    };
  }

  /** 查询统一事件日志中的运行追踪，供调试面板使用。 */
  async function getRunEvents(sessionId: string, limit = 200) {
    await deps.requireSession(sessionId);
    return await deps.config.repo.getSessionEvents(sessionId, limit);
  }

  /** 按全局游标增量查询持久事件；游标或数量非法时抛出 INVALID_CURSOR。数量上限为 1001，多取一条用于判断截断。 */
  async function getEventsAfter(
    cursor: number,
    limit = 1000,
    subscriptionSessionId?: string,
    includeDirectory = true
  ): Promise<AgentEventEnvelope<TState>[]> {
    if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1001) {
      throw new AgentServiceError('INVALID_CURSOR', '事件游标或数量无效');
    }
    const repo = deps.config.repo;
    if (subscriptionSessionId === undefined) {
      return repo.getEventsAfter(cursor, limit);
    }
    if (!includeDirectory) {
      return repo.getEventsAfter(cursor, limit, { sessionId: subscriptionSessionId });
    }
    if (repo.getSubscriptionEventsAfter) {
      return await repo.getSubscriptionEventsAfter(subscriptionSessionId, cursor, limit);
    }
    // 自定义仓储只需实现原有筛选。两组分别取前 limit 条，按持久游标去重后取并集的前 limit 条。
    const session = await repo.getEventsAfter(cursor, limit, { sessionId: subscriptionSessionId });
    const lifecycle = await repo.getEventsAfter(cursor, limit, {
      types: ['session_created', 'session_updated', 'session_deleted'],
    });
    const unique = new Map([...session, ...lifecycle].map((event) => [event.cursor!, event]));
    return [...unique.values()].sort((a, b) => a.cursor! - b.cursor!).slice(0, limit);
  }

  /** 宿主按会话、运行或类型分页查询，不依赖具体数据库或日志文件。 */
  async function queryEvents(query: AgentEventQuery = {}): Promise<AgentEventPage<TState>> {
    deps.assertOpen();
    const after = query.after ?? 0;
    const limit = query.limit ?? 200;
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 1000 ||
      (query.types && (query.types.length > 50 || query.types.some((type) => !/^[a-z_]{1,80}$/.test(type)))) ||
      (query.runId !== undefined && !query.runId.trim())
    ) {
      throw new AgentServiceError('INVALID_CURSOR', '事件查询条件无效');
    }
    if (query.sessionId !== undefined) {
      await deps.requireSession(query.sessionId);
    }
    const rows = await deps.config.repo.getEventsAfter(after, limit + 1, query);
    const events = rows.slice(0, limit);
    return { events, nextCursor: events.at(-1)?.cursor ?? after, hasMore: rows.length > limit };
  }

  /** 权威轨迹使用持久公共游标分页，可选 JSONL 由 HTTP 适配层另行查询。 */
  async function queryTraces(sessionId: string, query: Omit<AgentEventQuery, 'sessionId'> = {}): Promise<AgentTraces> {
    const page = await queryEvents({ ...query, sessionId });
    return {
      source: 'session_events',
      sessionId,
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
      records: page.events.map((event) => ({
        source: 'session_events',
        sessionId: event.sessionId,
        runId:
          ('runId' in event
            ? event.runId
            : event.type === 'message_committed'
              ? event.message.runId
              : event.type === 'model_call_finished'
                ? event.call.runId
                : 'task' in event
                  ? event.task.runId
                  : null) ?? null,
        timestamp: event.timestamp,
        cursor: event.cursor!,
        type: event.type,
        event,
      })),
    };
  }

  async function queryModelCalls(query: ModelCallQuery = {}): Promise<ModelCallPage> {
    if (query.sessionId !== undefined) {
      await deps.requireSession(query.sessionId);
    }
    const after = query.after ?? 0;
    const limit = query.limit ?? 100;
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 1000 ||
      (query.includeDescendants && query.sessionId === undefined)
    ) {
      throw new AgentServiceError('INVALID_QUERY', '模型调用查询条件无效');
    }
    return await deps.config.repo.queryModelCalls(query);
  }

  return {
    invalidateEstimate,
    listSessions,
    getRun,
    getRunState,
    getSnapshot,
    getSessionDirectory,
    getSessionHistory,
    getSessionState,
    getRunEvents,
    getEventsAfter,
    queryEvents,
    queryTraces,
    queryModelCalls,
  };
}

export type SnapshotBuilder<TState> = ReturnType<typeof createSnapshotBuilder<TState>>;
