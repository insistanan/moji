/**
 * 应用服务层：所有宿主（HTTP、CLI、进程内）的统一入口，负责会话命令与查询、会话级互斥、运行与压缩生命周期、审批协调、事件持久化与广播。
 * 关键约束：会话忙碌返回 409；事件先持久化并分配游标再广播；高频增量不分配游标。
 * 运行衔接见 run-lifecycle.ts，会话树操作见 session-tree-service.ts，快照与查询见 snapshot-builder.ts，
 * 插话见 steering.ts，任务唤醒见 application/tasks/task-wake-coordinator.ts。
 */
import { randomUUID } from 'node:crypto';
import { ApprovalBroker } from '#agent/application/approval/approval-broker.ts';
import { supportsDurableApprovals } from '#agent/application/approval/approval-capability.ts';
import { allowsSessionGrant, decideApproval, effectiveApproval } from '#agent/application/approval/approval-rules.ts';
import { CompactionCoordinator } from '#agent/application/compaction/compaction-coordinator.ts';
import { CompactionSummaries } from '#agent/application/compaction/compaction-summaries.ts';
import { SUBAGENT_TASK_KIND } from '#agent/application/subagents/policy.ts';
import { createTaskWakeCoordinator } from '#agent/application/tasks/task-wake-coordinator.ts';
import { TaskWakeQueue } from '#agent/application/tasks/task-wake-queue.ts';
import { type EventSource, TypedEventBus } from '#agent/core/event-bus.ts';
import { isEphemeralEvent } from '#agent/core/events.ts';
import { observeHook } from '#agent/core/hook-observer.ts';
import type {
  AgentEvent,
  AgentEventEnvelope,
  AgentEventPage,
  AgentEventQuery,
  AgentServiceHooks,
  AgentTraces,
  AppendReferencesRequest,
  AppendReferencesResult,
  ApprovalAction,
  ApprovalDecision,
  ApprovalResolutionInput,
  BackgroundTaskOutputSlice,
  BackgroundTaskRecord,
  BackgroundTaskStatus,
  CompactionResult,
  ForkSessionRequest,
  ForkSessionResult,
  ModelCallPage,
  ModelCallQuery,
  ModelSelection,
  PendingApproval,
  QuestionAnswer,
  QueuedSteeringItem,
  ReferenceInboxSummary,
  RunRecord,
  RunState,
  SessionApprovalMode,
  SessionDirectory,
  SessionHistory,
  SessionMetaPatch,
  SessionRecord,
  SessionSnapshot,
  SessionState,
  StartRunRequest,
  SteerRunRequest,
  SwitchBranchOptions,
  SwitchBranchResult,
} from '#agent/protocol/types.ts';
import { validateContextPolicy } from '#agent/runtime/context/context-window.ts';
import { BackgroundTaskManager, type BackgroundTaskLifecycleListener } from '#agent/runtime/tasks/background-tasks.ts';
import type { BlobStore } from '#agent/storage/blob-store.ts';
import type { DurablePendingApproval } from '#agent/storage/session-repository.ts';
import { QuestionBroker } from './question-broker.ts';
import { createReferenceInbox, type ReferenceInbox } from './reference-inbox.ts';
import { resolveReferenceLimits } from './references.ts';
import { createRunLifecycle, type LaunchedRun, normalizeHooks } from './run-lifecycle.ts';
import type { AgentServiceConfig } from './service-config.ts';
import { AgentServiceError } from './service-error.ts';
import { SessionActivity } from './session-activity.ts';
import { createSessionTreeService, type SessionTreeService, validateSubagentPolicy } from './session-tree-service.ts';
import { createSnapshotBuilder, type SnapshotBuilder } from './snapshot-builder.ts';
import { createSteeringController } from './steering.ts';

export type { ResolvedModelTarget } from '#agent/model/adapter.ts';
export type { AgentServiceConfig } from './service-config.ts';

/** 会话应用服务：对外提供命令与查询，并保证同一会话同一时间只有一个运行或压缩。 */
export class AgentService<TState = unknown> {
  // 内部事件总线，发布的事件已附带 envelope 字段（eventId、cursor 等）
  private bus = new TypedEventBus<AgentEventEnvelope<TState>>();
  // 对外只暴露订阅接口，宿主无法直接发布事件
  readonly events: EventSource<AgentEventEnvelope<TState>> = {
    on: this.bus.on.bind(this.bus),
    onAny: this.bus.onAny.bind(this.bus),
  };
  private readonly activity = new SessionActivity<TState>();
  // 压缩不在 runs 表中，因此单独保存其中止控制器
  private readonly compaction: CompactionCoordinator<TState>;
  private readonly compactionSummaries: CompactionSummaries;
  // 宿主无关后台异步任务管理器与自唤醒通道队列
  private taskManager: BackgroundTaskManager;
  private detachTaskListener?: () => void;
  private taskWakes = new TaskWakeQueue();

  private closing?: Promise<void>;
  // 审批协调器：挂起工具调用，直到用户决定、超时或运行被中止
  private approvals: ApprovalBroker;
  private readonly questions = new QuestionBroker();
  // 服务关闭后拒绝新命令
  private closed = false;
  private readonly shutdown = new AbortController();
  private config: AgentServiceConfig<TState>;
  private serviceHooks: AgentServiceHooks<TState>[];
  // 生命周期与子域职责模块：运行、会话树、快照查询、插话、任务唤醒协调
  private runLifecycle!: ReturnType<typeof createRunLifecycle<TState>>;
  private sessionTree!: SessionTreeService<TState>;
  private snapshots!: SnapshotBuilder<TState>;
  private steering!: ReturnType<typeof createSteeringController<TState>>;
  private readonly referenceInbox: ReferenceInbox<TState>;
  private taskWakeCoordinator!: ReturnType<typeof createTaskWakeCoordinator<TState>>;

  constructor(config: AgentServiceConfig<TState>) {
    validateContextPolicy(config.runtime.contextPolicy);
    validateSubagentPolicy(config);
    this.config = config;
    this.referenceInbox = createReferenceInbox(
      config.repo,
      resolveReferenceLimits(config.referencePolicy),
      config.runtime.maxHistoryTokens
    );
    this.compactionSummaries = new CompactionSummaries(config.compactionTimeoutMs, config.compactionTimeouts);
    this.serviceHooks = normalizeHooks(config.hooks);
    this.compaction = new CompactionCoordinator(config, this.compactionSummaries, {
      isBusy: (sessionId) => this.activity.isBusy(sessionId),
      isClosed: () => this.closed,
      guard: async (sessionId, ownerRunId) => {
        if (!ownerRunId) {
          this.assertUserManagedSession(await this.requireAvailableSession(sessionId));
          return;
        }
        this.assertOpen();
        await this.requireSession(sessionId);
        const operation = this.activity.operation(sessionId);
        if (operation?.kind !== 'run' || operation.id !== ownerRunId) {
          throw new AgentServiceError('SESSION_BUSY', '运行已失去会话操作权', 409);
        }
      },
      acquire: (sessionId, operationId, ownerRunId) => {
        const owningRun = ownerRunId ? this.activity.run(ownerRunId) : undefined;
        if (owningRun) {
          owningRun.compacting = true;
        }
        if (!ownerRunId) {
          this.activity.acquire(sessionId, { id: operationId, kind: 'compact' });
        }
        return () => {
          if (owningRun) {
            owningRun.compacting = false;
          }
          if (!ownerRunId) {
            this.activity.release(sessionId, operationId);
          }
        };
      },
      rootRunId: (runId) => this.activity.run(runId)?.rootRunId,
      publish: async (sessionId, event) => await this.publish(sessionId, event),
      onIdle: async (sessionId) => await this.taskWakeCoordinator.drainPendingWakes(sessionId),
      hooks: this.serviceHooks,
    });
    this.taskManager =
      config.taskManager ??
      new BackgroundTaskManager({
        maxConcurrentPerSession: config.backgroundTasks?.maxConcurrentPerSession,
        maxRetainedPerSession: config.backgroundTasks?.maxRetainedPerSession,
        maxOutputBufferChars: config.backgroundTasks?.maxOutputBufferChars,
        shutdownGraceMs: config.backgroundTasks?.shutdownGraceMs,
      });

    // 审批决定落定后处理会话级白名单持久化，并发布 tool_approval_resolved
    this.approvals = new ApprovalBroker(
      config.approvalTimeoutMs ?? 0,
      async (request, decision, feedback) => await this.onApprovalDecided(request, decision, feedback)
    );

    const shared = {
      assertOpen: () => this.assertOpen(),
      requireSession: (sessionId: string) => this.requireSession(sessionId),
      requireAvailableSession: (sessionId: string) => this.requireAvailableSession(sessionId),
      assertUserManagedSession: (session: SessionRecord<TState>) => this.assertUserManagedSession(session),
      publish: (sessionId: string, event: AgentEvent<TState>, committed?: AgentEventEnvelope<TState>) =>
        this.publish(sessionId, event, committed),
      drainPendingWakes: (sessionId: string) => this.taskWakeCoordinator.drainPendingWakes(sessionId),
    };

    // 先完成装配，再注册事件监听器；回调只在构造完成后运行。
    this.runLifecycle = createRunLifecycle<TState>({
      config,
      serviceHooks: this.serviceHooks,
      activity: this.activity,
      taskManager: this.taskManager,
      approvals: this.approvals,
      questions: this.questions,
      compaction: this.compaction,
      compactionSummaries: this.compactionSummaries,
      taskWakes: this.taskWakes,
      referenceInbox: this.referenceInbox,
      ...shared,
      maybeAutoCompact: this.compaction.checkAfterRun.bind(this.compaction),
      eligibleTaskWakes: (sessionId, mode) => this.taskWakeCoordinator.eligibleTaskWakes(sessionId, mode),
    });
    this.taskWakeCoordinator = createTaskWakeCoordinator<TState>({
      taskWakes: this.taskWakes,
      activity: this.activity,
      isClosed: () => this.closed,
      getSession: (sessionId) => this.config.repo.getSession(sessionId),
      getActiveBranchMessageIds: async (sessionId) =>
        new Set((await this.config.repo.getActiveBranchMessages(sessionId)).map((message) => message.id)),
      publish: shared.publish,
      launchWakeRun: (sessionId, selection) => this.runLifecycle.launchRun(sessionId, selection, { wake: true }),
    });
    this.steering = createSteeringController<TState>({ config, activity: this.activity, ...shared });
    this.snapshots = createSnapshotBuilder<TState>({
      config,
      activity: this.activity,
      approvals: this.approvals,
      questions: this.questions,
      compaction: this.compaction,
      taskManager: this.taskManager,
      ...shared,
    });
    this.sessionTree = createSessionTreeService<TState>({
      config,
      activity: this.activity,
      compactionSummaries: this.compactionSummaries,
      taskManager: this.taskManager,
      taskWakes: this.taskWakes,
      shutdown: this.shutdown.signal,
      ...shared,
      runWhileSessionIdle: (sessionId, operation) => this.runWhileSessionIdle(sessionId, operation),
      mutateSession: (sessionId, operation) => this.mutateSession(sessionId, operation),
      invalidateEstimate: (sessionId) => this.snapshots.invalidateEstimate(sessionId),
      launchSubagentRun: (sessionId, request, subagent) =>
        this.runLifecycle.launchRun(sessionId, request, { subagent }),
    });
    // 所有可能失败的配置初始化完成后才订阅，避免构造失败遗留监听器。
    if (this.isBackgroundTasksEnabled()) {
      this.detachTaskListener = this.taskManager.addListener(this.taskListener());
    }
  }

  /** 后台任务的生命周期事件：转成会话事件，并按完成策略决定是否唤醒主会话。 */
  private taskListener(): BackgroundTaskLifecycleListener {
    return {
      onEvicted: async ({ sessionId, id: taskId }) => {
        if (this.closed || !(await this.config.repo.getSession(sessionId))) {
          return;
        }
        if (!this.activity.isManagedChild(sessionId)) {
          await this.taskWakeCoordinator.reportTaskWakeFailure(
            sessionId,
            [taskId],
            'Background task retention expired'
          );
          this.taskWakes.acknowledge(sessionId, [taskId]);
        }
        await this.publish(sessionId, { type: 'task_evicted', sessionId, taskId });
      },
      onSpawned: async (task) => {
        const session = await this.config.repo.getSession(task.sessionId);
        if (this.closed || !session) {
          return;
        }
        this.taskWakes.track(task, task.originMessageId === undefined ? session.activeLeafId : task.originMessageId);
        await this.publish(task.sessionId, { type: 'task_spawned', sessionId: task.sessionId, task });
        this.emitBackgroundTaskHook(task.sessionId, 'spawned', task);
      },
      onProgress: async (ev) => {
        if (this.closed) {
          return;
        }
        await this.publish(ev.sessionId, {
          type: 'task_progress',
          sessionId: ev.sessionId,
          taskId: ev.taskId,
          message: ev.message,
          ...(ev.data !== undefined ? { data: ev.data } : {}),
          ...(ev.outputDelta !== undefined ? { outputDelta: ev.outputDelta } : {}),
        });
      },
      onFinished: async ({ task, wakeModelSelection }) => await this.onTaskFinished(task, wakeModelSelection),
    };
  }

  /** 任务进入终态：发布对应事件，并按完成策略决定是否唤醒主会话。 */
  private async onTaskFinished(
    task: BackgroundTaskRecord,
    wakeModelSelection: ModelSelection | undefined
  ): Promise<void> {
    if (this.closed || !(await this.config.repo.getSession(task.sessionId))) {
      return;
    }
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') {
      const type = `task_${task.status}` as 'task_completed' | 'task_failed' | 'task_cancelled';
      await this.publish(task.sessionId, { type, sessionId: task.sessionId, task });
      this.emitBackgroundTaskHook(task.sessionId, task.status, task);
    }

    if (this.taskWakes.finish(task, this.shouldWakeOnTaskFinish(task), wakeModelSelection)) {
      await this.taskWakeCoordinator.routeTaskWake(task);
    }
  }

  private shouldWakeOnTaskFinish(task: BackgroundTaskRecord): boolean {
    const managedParent = this.activity.isManagedChild(task.sessionId);
    const options = this.config.backgroundTasks;
    if (!managedParent && (options?.enabled === false || options?.wakeOnComplete === false)) {
      return false;
    }
    switch (task.status) {
      case 'completed':
        return task.wakeOnComplete === 'always';
      case 'failed':
        return task.wakeOnComplete === 'always' || task.wakeOnComplete === 'error_only';
      case 'cancelled':
        return managedParent && task.kind === SUBAGENT_TASK_KIND;
      default:
        return false;
    }
  }

  private async onApprovalDecided(request: PendingApproval, decision: ApprovalDecision, feedback?: string) {
    const run = this.activity.run(request.runId);
    if (!run) {
      throw new Error('Approval refers to an inactive run');
    }
    const final = await this.resolveApprovalScope(run.sessionId, decision);
    await this.commitApproval(
      run.sessionId,
      request,
      final,
      feedback,
      run.rootRunId === request.runId && supportsDurableApprovals(this.config.repo)
    );
    if (final === 'approved_session') {
      await this.rememberApproval(run.sessionId, request.toolName);
    }
    return final;
  }

  private async resolveApprovalScope(sessionId: string, decision: ApprovalDecision): Promise<ApprovalDecision> {
    if (decision !== 'approved_session') {
      return decision;
    }
    return effectiveApproval(decision, (await this.requireSession(sessionId)).approvalMode);
  }

  private async commitApproval(
    sessionId: string,
    request: PendingApproval,
    decision: ApprovalDecision,
    feedback?: string,
    durable = true
  ) {
    const event = {
      type: 'tool_approval_resolved' as const,
      runId: request.runId,
      toolCallId: request.toolCallId,
      decision,
      ...(feedback ? { feedback } : {}),
    };
    if (!durable) {
      return this.publish(sessionId, event);
    }
    const { repo } = this.config;
    if (!supportsDurableApprovals(repo)) {
      throw new Error('当前仓储无法领取持久审批');
    }
    const committed = await repo.claimPendingApproval(event);
    if (!committed) {
      throw new AgentServiceError('APPROVAL_NOT_FOUND', '未找到对应的待审批工具调用', 404);
    }
    await this.publish(sessionId, event, committed);
  }

  private async rememberApproval(sessionId: string, toolName: string) {
    if (!this.canPersistAutoApproval(toolName)) {
      return;
    }
    const session = await this.requireSession(sessionId);
    if (!allowsSessionGrant(session.approvalMode)) {
      return;
    }
    await this.sessionTree.saveSessionPatch(sessionId, {
      autoApprovedTools: [...new Set([...(session.autoApprovedTools ?? []), toolName])],
    });
  }

  /** 工具允许会话级自动批准，且宿主没有另行禁止。 */
  private canPersistAutoApproval(toolName: string): boolean {
    const matchingTool = (this.config.getRunTools?.() ?? this.config.runtime.tools).find(
      (tool) => tool.name === toolName
    );
    return (
      (this.config.canAutoApproveTool ? this.config.canAutoApproveTool(toolName) : true) &&
      matchingTool?.allowSessionAutoApprove !== false
    );
  }

  /** 返回当前服务挂载的 BlobStore（供 HTTP 路由暴露 /api/blobs/:blobId）。 */
  getBlobStore(): BlobStore | undefined {
    return this.config.blobStore;
  }

  /** 供 HTTP 装配查询任务能力开关；单独隐藏任务元工具不关闭宿主管理接口。 */
  isBackgroundTasksEnabled(): boolean {
    return this.config.backgroundTasks?.enabled !== false;
  }

  /** 返回当前服务关联的通用后台任务管理器。 */
  getTaskManager(): BackgroundTaskManager {
    return this.taskManager;
  }

  async listBackgroundTasks(
    sessionId: string,
    filter?: { status?: BackgroundTaskStatus }
  ): Promise<BackgroundTaskRecord[]> {
    await this.requireSession(sessionId);
    return this.taskManager.listForSession(sessionId, filter);
  }

  async getBackgroundTask(sessionId: string, taskId: string): Promise<BackgroundTaskRecord | undefined> {
    await this.requireSession(sessionId);
    return this.taskManager.getForSession(sessionId, taskId);
  }

  async getBackgroundTaskOutput(
    sessionId: string,
    taskId: string,
    options?: { offset?: number; limit?: number; tailChars?: number }
  ): Promise<BackgroundTaskOutputSlice | undefined> {
    await this.requireSession(sessionId);
    return this.taskManager.getOutput(sessionId, taskId, options);
  }

  async cancelBackgroundTask(sessionId: string, taskId: string, reason?: string): Promise<boolean> {
    this.assertOpen();
    await this.requireSession(sessionId);
    return this.taskManager.cancelTask(sessionId, taskId, reason);
  }

  listSessions(): Promise<SessionRecord<TState>[]> {
    return this.snapshots.listSessions();
  }

  /** 从仓储读取权威运行记录，支持已完成运行和进程重启后的查询。 */
  getRun(runId: string): Promise<RunRecord> {
    return this.snapshots.getRun(runId);
  }

  /** 运行状态与当前待处理的人工输入，含跨重启的持久审批。 */
  getRunState(runId: string): Promise<RunState> {
    return this.snapshots.getRunState(runId);
  }

  createSession(
    title: string,
    id = `session-${randomUUID()}`,
    options?: {
      approvalMode?: SessionApprovalMode | null;
    }
  ): Promise<SessionRecord<TState>> {
    return this.sessionTree.createSession(title, id, options);
  }

  updateSession(sessionId: string, patch: SessionMetaPatch): Promise<SessionRecord<TState>> {
    return this.sessionTree.updateSession(sessionId, patch);
  }

  forkSession(sourceSessionId: string, request: ForkSessionRequest = {}): Promise<ForkSessionResult<TState>> {
    return this.sessionTree.forkSession(sourceSessionId, request);
  }

  deleteSession(sessionId: string): Promise<void> {
    return this.sessionTree.deleteSession(sessionId);
  }

  switchBranch(
    sessionId: string,
    leafMessageId: string | null,
    options?: SwitchBranchOptions,
    runtime?: { signal?: AbortSignal }
  ): Promise<SwitchBranchResult> {
    return this.sessionTree.switchBranch(sessionId, leafMessageId, options, runtime);
  }

  /** 旧版聚合接口：只在兼容调用中组合目录、完整历史和当前会话状态。 */
  getSnapshot(sessionId: string): Promise<SessionSnapshot<TState>> {
    return this.snapshots.getSnapshot(sessionId);
  }

  getSessionDirectory(): Promise<SessionDirectory<TState>> {
    return this.snapshots.getSessionDirectory();
  }

  getSessionHistory(sessionId: string): Promise<SessionHistory> {
    return this.snapshots.getSessionHistory(sessionId);
  }

  /** 当前会话恢复状态，不查询全局目录、旁支消息或历史运行。 */
  getSessionState(sessionId: string): Promise<SessionState<TState>> {
    return this.snapshots.getSessionState(sessionId);
  }

  /** 查询统一事件日志中的运行追踪，供调试面板使用。 */
  getRunEvents(sessionId: string, limit = 200) {
    return this.snapshots.getRunEvents(sessionId, limit);
  }

  /** 按全局游标增量查询持久事件；游标或数量非法时抛出 INVALID_CURSOR。数量上限为 1001，多取一条用于判断截断。 */
  getEventsAfter(
    cursor: number,
    limit = 1000,
    subscriptionSessionId?: string,
    includeDirectory = true
  ): Promise<AgentEventEnvelope<TState>[]> {
    return this.snapshots.getEventsAfter(cursor, limit, subscriptionSessionId, includeDirectory);
  }

  /** 宿主按会话、运行或类型分页查询，不依赖具体数据库或日志文件。 */
  queryEvents(query: AgentEventQuery = {}): Promise<AgentEventPage<TState>> {
    return this.snapshots.queryEvents(query);
  }

  /** 权威轨迹使用持久公共游标分页，可选 JSONL 由 HTTP 适配层另行查询。 */
  queryTraces(sessionId: string, query: Omit<AgentEventQuery, 'sessionId'> = {}): Promise<AgentTraces> {
    return this.snapshots.queryTraces(sessionId, query);
  }

  async appendReferences(sessionId: string, request: AppendReferencesRequest): Promise<AppendReferencesResult> {
    this.assertOpen();
    const session = await this.requireSession(sessionId);
    this.assertUserManagedSession(session);
    return this.referenceInbox.append(session, request);
  }

  /** 参考收件箱的可观测聚合：待投递数量、最久等待时长与未投递原因，不含资料正文。 */
  async getReferenceInboxStats(sessionId: string): Promise<ReferenceInboxSummary> {
    this.assertOpen();
    const session = await this.requireSession(sessionId);
    this.assertUserManagedSession(session);
    return this.referenceInbox.summary(sessionId);
  }

  /** 启动一次运行：校验输入与附件、解析模型、占用会话后在后台执行；立即返回 runId 与 completion Promise。 */
  startRun(sessionId: string, request: StartRunRequest): Promise<LaunchedRun<TState>> {
    return this.runLifecycle.launchRun(sessionId, request);
  }

  queryModelCalls(query: ModelCallQuery = {}): Promise<ModelCallPage> {
    return this.snapshots.queryModelCalls(query);
  }

  getSubagentParent(
    sessionId: string,
    runId: string
  ): Promise<{ signal: AbortSignal; rootSessionId: string; depth: number }> {
    return this.sessionTree.getSubagentParent(sessionId, runId);
  }

  runSubagent(
    parentSessionId: string,
    parentRunId: string,
    task: { title: string; instruction: string },
    signal: AbortSignal,
    onCreated: (sessionId: string) => void
  ): Promise<{ sessionId: string; text: string }> {
    return this.sessionTree.runSubagent(parentSessionId, parentRunId, task, signal, onCreated);
  }

  /** 运行中实时插话：不中止当前运行，将纠偏消息加入 activeRun 队列并在下一轮推理前持久化注入。 */
  steerRun(
    sessionId: string,
    request: SteerRunRequest
  ): Promise<{ ok: true; runId: string; steeringId: string; queuedCount: number }> {
    return this.steering.steerRun(sessionId, request);
  }

  getQueuedSteering(sessionId: string): Promise<{ runId: string | null; items: QueuedSteeringItem[] }> {
    return this.steering.getQueuedSteering(sessionId);
  }

  editQueuedSteering(sessionId: string, runId: string, steeringId: string, input: string): Promise<QueuedSteeringItem> {
    return this.steering.editQueuedSteering(sessionId, runId, steeringId, input);
  }

  removeQueuedSteering(sessionId: string, runId: string, steeringId: string): Promise<void> {
    return this.steering.removeQueuedSteering(sessionId, runId, steeringId);
  }

  /** 保留会话操作权直到旧运行完整收尾，再以新输入开启运行。 */
  async interruptRun(
    sessionId: string,
    runId: string,
    request: StartRunRequest & { input: string }
  ): Promise<LaunchedRun<TState>> {
    await this.steering.requireSteeringRun(sessionId, runId);
    if (!request.input?.trim()) {
      throw new AgentServiceError('EMPTY_INPUT', '请输入要发送的指令');
    }
    const replacement = await this.runLifecycle.prepareReplacement(sessionId, request);
    const current = this.steering.requireCurrentRun(sessionId, runId);
    const completion = current.activeRun.completion;
    if (!completion) {
      throw new AgentServiceError('SESSION_BUSY', '运行正在初始化，请稍后重试', 409);
    }
    this.activity.beginInterrupt(sessionId);
    try {
      current.activeRun.controller.abort();
      await completion;
    } finally {
      this.activity.endInterrupt(sessionId);
    }
    return await this.runLifecycle.launchRun(sessionId, request, { replacement });
  }

  /** 请求中止运行：内存活跃运行触发中止信号；重启恢复态持久待审批运行则直接取消并闭合未完成工具消息。 */
  async abortRun(runId: string): Promise<void> {
    const run = this.activity.run(runId);
    if (run) {
      run.controller.abort();
      return;
    }
    const durable = supportsDurableApprovals(this.config.repo)
      ? await this.config.repo.getPendingApproval(runId)
      : null;
    if (!durable || this.activity.isBusy(durable.sessionId)) {
      throw new AgentServiceError('RUN_NOT_ACTIVE', '任务当前未运行', 404);
    }
    this.assertOpen();
    return this.activity.reserve(durable.sessionId, { id: runId, kind: 'run' }, async () => {
      await this.commitApproval(durable.sessionId, durable, 'cancelled');
      await this.runLifecycle.cancelRecoveredApproval(durable);
    });
  }

  async answerQuestion(runId: string, questionId: string, answer: QuestionAnswer): Promise<void> {
    this.assertOpen();
    this.questions.answer(runId, questionId, answer);
  }

  /** 提交审批结果：内存挂起时直接唤醒；服务重启恢复态则原子领取持久化快照、落盘决策并续跑运行。 */
  async approveTool(runId: string, toolCallId: string, resolution: boolean | ApprovalResolutionInput): Promise<void> {
    this.assertOpen();
    const input = typeof resolution === 'boolean' ? { approved: resolution } : resolution;
    const action = input.decision ?? (input.approved ? 'approve_once' : 'deny');
    if (this.approvals.hasPending(runId)) {
      await this.approvals.approve(runId, toolCallId, {
        decision: action,
        feedback: input.feedback,
      });
      return;
    }
    const missing = new AgentServiceError('APPROVAL_NOT_FOUND', '未找到对应的待审批工具调用', 404);
    if (this.activity.run(runId)) {
      throw missing;
    }
    const pending = supportsDurableApprovals(this.config.repo)
      ? await this.config.repo.getPendingApproval(runId)
      : null;
    if (!pending || pending.toolCallId !== toolCallId || this.activity.isBusy(pending.sessionId)) {
      throw missing;
    }
    this.assertOpen();
    return this.activity.reserve(pending.sessionId, { id: runId, kind: 'run' }, async () => {
      await this.resolveRecoveredApproval(pending, action, input.feedback);
    });
  }

  private async resolveRecoveredApproval(
    claimed: DurablePendingApproval,
    action: ApprovalAction,
    rawFeedback?: string
  ): Promise<void> {
    const resolved = decideApproval(claimed, action, rawFeedback);
    const decision = await this.resolveApprovalScope(claimed.sessionId, resolved.decision);
    const approved = decision === 'approved' || decision === 'approved_session';
    await this.runLifecycle.resumeApprovalRun(
      claimed,
      () => this.commitApproval(claimed.sessionId, claimed, decision, resolved.feedback),
      { approved, feedback: resolved.feedback },
      decision === 'approved_session' ? () => this.rememberApproval(claimed.sessionId, claimed.toolName) : undefined
    );
  }

  /** 压缩会话历史：调用模型生成摘要并持久化；与运行互斥，并登记在 completions 中。 */
  async compact(
    sessionId: string,
    selection: ModelSelection = {},
    options: { signal?: AbortSignal } = {}
  ): Promise<CompactionResult<TState>> {
    this.assertOpen();
    return this.activity.track(this.compaction.perform(sessionId, selection, undefined, undefined, options.signal));
  }

  async cancelCompaction(sessionId: string, operationId?: string): Promise<void> {
    this.assertOpen();
    this.assertUserManagedSession(await this.requireSession(sessionId));
    this.compaction.cancel(sessionId, operationId);
  }

  private emitBackgroundTaskHook(
    sessionId: string,
    event: 'spawned' | 'completed' | 'failed' | 'cancelled',
    task: BackgroundTaskRecord
  ): void {
    for (const hook of this.serviceHooks) {
      if (!hook.onBackgroundTaskEvent) {
        continue;
      }
      queueMicrotask(() => {
        observeHook('AgentService', 'onBackgroundTaskEvent', () =>
          hook.onBackgroundTaskEvent?.({
            sessionId,
            event,
            task: structuredClone(task),
          })
        );
      });
    }
  }

  /** 关闭服务：拒绝新命令，中止所有后台任务、运行、压缩与影子预压缩任务并等待其结束；传 preservePendingApprovals 时保留待审批快照供重启续跑。 */
  close(options?: { preservePendingApprovals?: boolean }): Promise<void> {
    this.closing ??= this.closeOperations(options);
    return this.closing;
  }

  private async closeOperations(options?: { preservePendingApprovals?: boolean }): Promise<void> {
    this.closed = true;
    this.shutdown.abort(new AgentServiceError('SERVICE_CLOSED', '服务已关闭', 503));
    this.taskWakes.clear();
    this.detachTaskListener?.();
    this.detachTaskListener = undefined;
    if (options?.preservePendingApprovals && supportsDurableApprovals(this.config.repo)) {
      // 子代理的审批只在内存中等待，停机时仍须走正常取消流程。
      this.approvals.suspendPending((runId) => this.activity.run(runId)?.rootRunId === runId);
    }
    this.activity.abortRuns();
    this.compaction.cancelAll();
    const results = await Promise.allSettled([
      this.taskManager.close(),
      this.compactionSummaries.close(),
      ...this.activity.pendingCompletions(),
    ]);
    const failure = results.find(
      (result) =>
        result.status === 'rejected' &&
        !(result.reason instanceof AgentServiceError && result.reason.code === 'COMPACTION_CANCELLED')
    );
    if (failure?.status === 'rejected') {
      throw failure.reason;
    }
  }

  private async requireSession(sessionId: string): Promise<SessionRecord<TState>> {
    const session = await this.config.repo.getSession(sessionId);
    if (!session) {
      throw new AgentServiceError('SESSION_NOT_FOUND', '会话不存在', 404);
    }
    return session;
  }

  private assertUserManagedSession(session: SessionRecord<TState>): void {
    if (session.subagent) {
      throw new AgentServiceError('MANAGED_SUBAGENT', '子代理会话由父任务管理', 409);
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new AgentServiceError('SERVICE_CLOSED', '服务已关闭', 503);
    }
  }

  /** 持有会话操作锁直到扩展配置写入完成，避免空闲检查与异步写入之间的竞态。 */
  async runWhileSessionIdle<T>(sessionId: string, operation: () => T | Promise<T>): Promise<T> {
    return this.mutateSession(sessionId, (session) => {
      this.assertUserManagedSession(session);
      return operation();
    });
  }

  private async mutateSession<T>(
    sessionId: string,
    operation: (session: SessionRecord<TState>) => T | Promise<T>
  ): Promise<T> {
    const result = await this.activity.reserve(sessionId, { id: randomUUID(), kind: 'extension' }, async () => {
      const session = await this.requireAvailableSession(sessionId);
      return operation(session);
    });
    await this.taskWakeCoordinator.drainPendingWakes(sessionId);
    return result;
  }

  /** 配置变更与工具目录变更只能在没有活动操作时提交。 */
  assertConfigurationIdle(): void {
    this.assertOpen();
    if (this.activity.hasActivity) {
      throw new AgentServiceError('CONFIGURATION_BUSY', '当前有运行或压缩操作，暂不能修改配置', 409);
    }
  }

  /** 调用方已占用会话；跨重启的挂起审批还需从仓储确认。 */
  private async requireAvailableSession(sessionId: string): Promise<SessionRecord<TState>> {
    this.assertOpen();
    const session = await this.requireSession(sessionId);
    const { repo } = this.config;
    if (supportsDurableApprovals(repo) && (await repo.getSessionPendingApproval(sessionId))) {
      throw new AgentServiceError('SESSION_BUSY', '当前会话有待审批运行，请先审批或中止', 409);
    }
    this.assertOpen();
    return session;
  }

  /**
   * 供微内核编排层发布的治理事实事件入口（如 mode_switched、skill_imported、catalog_delta），
   * 自动持久化并分配游标，同时触发对应 AgentServiceHooks；对外 events 仍保持只读。
   */
  async notifyGovernanceEvent(sessionId: string, event: AgentEvent<TState>): Promise<void> {
    if (this.closed) {
      return;
    }
    await this.publish(sessionId, event);
    if (event.type === 'mode_switched') {
      this.notifyHooks('onModeSwitch', (hook) =>
        hook.onModeSwitch?.({
          sessionId: event.sessionId,
          runId: event.runId,
          fromModeId: event.fromModeId,
          toModeId: event.toModeId,
          reason: event.reason,
        })
      );
    } else if (event.type === 'catalog_delta') {
      this.notifyHooks('onCatalogDelta', (hook) =>
        hook.onCatalogDelta?.({
          sessionId: event.sessionId,
          fromVersion: event.fromVersion,
          toVersion: event.toVersion,
          summary: event.summary,
        })
      );
    }
  }

  private notifyHooks(name: string, call: (hook: AgentServiceHooks<TState>) => unknown): void {
    for (const hook of this.serviceHooks) {
      observeHook('AgentService', name, () => call(hook));
    }
  }

  /** 发布事件：持久事件先写入 session_events 获得游标再广播；高频增量只分配 eventId，游标为 null 且不落库。广播前做结构克隆。 */
  private async publish(
    sessionId: string,
    event: AgentEvent<TState>,
    committed?: AgentEventEnvelope<TState>
  ): Promise<void> {
    const envelope =
      committed ??
      (isEphemeralEvent(event)
        ? { ...event, eventId: randomUUID(), sessionId, timestamp: Date.now(), cursor: null }
        : await this.config.repo.appendSessionEvent(sessionId, event));
    this.bus.emit(structuredClone(envelope));
  }
}
