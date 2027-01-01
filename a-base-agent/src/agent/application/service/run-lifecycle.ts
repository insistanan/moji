import { randomUUID } from 'node:crypto';
import { observeHook } from '#agent/core/hook-observer.ts';
import { cancelledToolResult } from '#agent/core/tool-results.ts';
import { createIoCheckpoint } from '#agent/runtime/guards/io-checkpoint.ts';
import { validateOutputSchemaDefinition } from '#agent/runtime/guards/structured-output.ts';
import type { ResolvedModelTarget } from '#agent/model/adapter.ts';
import type {
  AgentEvent,
  AgentEventEnvelope,
  AgentServiceHooks,
  ContextUsageEstimate,
  ModelSelection,
  ModelStreamEvent,
  ReferenceData,
  SessionRecord,
  StartRunRequest,
  StartedRun,
  StreamingRunSnapshot,
  TokenUsage,
} from '#agent/protocol/types.ts';
import { isUserInputMessage } from '#agent/protocol/types.ts';
import type { DurablePendingApproval } from '#agent/storage/session-repository.ts';
import type { AgentRuntimeConfig } from '#agent/runtime/loop/runtime-config.ts';
import { AgentRuntime } from '#agent/runtime/loop/agent-loop.ts';
import { settleRun } from '#agent/runtime/loop/run-settlement.ts';
import type { RunResult } from '#agent/runtime/loop/turn-context.ts';
import type { ApprovalOutcome } from '#agent/runtime/tools/tool-executor.ts';
import { callBudgetTokens } from '#agent/runtime/guards/usage.ts';
import { DEFAULT_CONTEXT_WINDOW } from '#agent/runtime/context/context-window.ts';
import type { ActiveRun, SessionActivity } from './session-activity.ts';
import { type BackgroundTaskManager, taskWaitHandler } from '#agent/runtime/tasks/background-tasks.ts';
import type { ApprovalBroker } from '#agent/application/approval/approval-broker.ts';
import type { CompactionCoordinator } from '#agent/application/compaction/compaction-coordinator.ts';
import type { CompactionSummaries } from '#agent/application/compaction/compaction-summaries.ts';
import type { TaskWakeQueue, TaskWakeNotification } from '#agent/application/tasks/task-wake-queue.ts';
import { createSubagentRunProfile } from '#agent/application/subagents/run-profile.ts';
import type { SubagentAccess, SubagentApproval } from '#agent/application/subagents/policy.ts';
import { saveAttachments, validateAttachments } from './attachments.ts';
import { AgentServiceError } from './service-error.ts';
import type { ReferenceInbox } from './reference-inbox.ts';
import type { AgentServiceConfig } from './service-config.ts';
import type { QuestionBroker } from './question-broker.ts';
import { supportsDurableApprovals } from '#agent/application/approval/approval-capability.ts';

interface PreparedRunInput {
  references: ReferenceData[];
  attachments: Awaited<ReturnType<typeof validateAttachments>>;
}

/** launchRun 的可选参数：唤醒运行、已解析的模型，或子代理继承的信号与审批。 */
interface LaunchOptions<TState> {
  wake?: boolean;
  replacement?: PreparedRunInput & { target: ResolvedModelTarget };
  subagent?: {
    signal: AbortSignal;
    inheritedApproval?: SubagentApproval<TState>;
    inheritedAccess?: SubagentAccess<TState>;
    target: ResolvedModelTarget;
    rootRunId: string;
  };
}

/** 启动成功后的运行句柄：公开信息 + 后台执行的 completion Promise。 */
export type LaunchedRun<TState> = StartedRun & {
  completion: ReturnType<AgentRuntime<TState>['run']>;
};

export function normalizeHooks<THook>(hooks?: THook | THook[]): THook[] {
  if (!hooks) {
    return [];
  }
  return Array.isArray(hooks) ? hooks : [hooks];
}

/**
 * 运行创建与收尾的依赖；会话占用和运行登记由 activity 统一维护。
 * 服务配置用于组装每次运行的模型、工具和上下文；
 * 每轮推理前消费插话，模型收到任务通知后再确认交付。
 */
interface RunLifecycleDeps<TState> {
  config: AgentServiceConfig<TState>;
  serviceHooks: AgentServiceHooks<TState>[];
  activity: SessionActivity<TState>;
  taskManager: BackgroundTaskManager;
  approvals: ApprovalBroker;
  questions: QuestionBroker;
  compaction: CompactionCoordinator<TState>;
  compactionSummaries: CompactionSummaries;
  taskWakes: TaskWakeQueue;
  referenceInbox: ReferenceInbox<TState>;
  publish: (sessionId: string, event: AgentEvent<TState>, committed?: AgentEventEnvelope<TState>) => Promise<void>;
  requireAvailableSession: (sessionId: string) => Promise<SessionRecord<TState>>;
  assertOpen: () => void;
  requireSession: (sessionId: string) => Promise<SessionRecord<TState>>;
  assertUserManagedSession: (session: SessionRecord<TState>) => void;
  maybeAutoCompact: (
    sessionId: string,
    selection: ModelSelection,
    target: ResolvedModelTarget,
    estimate?: ContextUsageEstimate
  ) => Promise<void>;
  drainPendingWakes: (sessionId: string) => Promise<void>;
  eligibleTaskWakes: (sessionId: string, mode: 'turn' | 'wake') => Promise<TaskWakeNotification[]>;
}

function validateRunOutputSchema(request: StartRunRequest) {
  if (request.outputSchema !== undefined) {
    const error = validateOutputSchemaDefinition(request.outputSchema);
    if (error) {
      throw new AgentServiceError('INVALID_OUTPUT_SCHEMA', error);
    }
  }
}

function requireRunInput(request: StartRunRequest, prepared: PreparedRunInput, wake = false) {
  const input = request.input?.trim() ?? '';
  if (!wake && !input && !prepared.attachments.length && !request.existingUserMessageId) {
    throw new AgentServiceError(
      'EMPTY_INPUT',
      prepared.references.length ? '参考资料须随用户输入或附件一起提交' : '请输入指令或附带图片'
    );
  }
  return input;
}

/** 运行生命周期：创建 ActiveRun、维护流式草稿、衔接运行结束（自动压缩 + 任务唤醒）。 */
export function createRunLifecycle<TState>(deps: RunLifecycleDeps<TState>) {
  const checkpoint = createIoCheckpoint();
  /** 新运行与审批续跑共用运行时装配、上下文测量捕获和多运行时 I/O 让步。 */
  function assembleRuntime(
    sessionId: string,
    request: StartRunRequest,
    runId: string,
    target: ResolvedModelTarget,
    activeRun: ActiveRun<TState>,
    childPolicy: RunLifecycleDeps<TState>['config']['subagentPolicy'],
    sessionRecord: SessionRecord<TState>
  ) {
    let lastContextEstimate: ContextUsageEstimate | undefined;
    let lastModelTarget: ResolvedModelTarget | undefined;
    const runtime = new AgentRuntime<TState>({
      ...buildRuntimeConfig(
        deps,
        sessionId,
        request,
        runId,
        target,
        activeRun,
        childPolicy,
        sessionRecord,
        (estimate, modelTarget) => {
          lastContextEstimate = estimate;
          lastModelTarget = modelTarget;
        }
      ),
      ioCheckpoint: () => (deps.activity.runCount > 1 ? checkpoint() : undefined),
    });
    return {
      runtime,
      target: () => lastModelTarget ?? target,
      estimate: () => lastContextEstimate,
    };
  }

  async function launchRun(
    sessionId: string,
    request: StartRunRequest,
    options: LaunchOptions<TState> = {}
  ): Promise<LaunchedRun<TState>> {
    const runId = randomUUID();
    return deps.activity.reserve(sessionId, { id: runId, kind: 'run' }, () =>
      prepareRun(sessionId, runId, request, options)
    );
  }

  /** 普通运行和中断替换共用无写入的预检。分支相关的资料选择须在旧运行收尾后复核。 */
  async function validateStart(sessionId: string, request: StartRunRequest) {
    if (request.context !== undefined && typeof request.context !== 'string') {
      throw new AgentServiceError('INVALID_CONTEXT', 'context 必须是字符串');
    }
    validateRunOutputSchema(request);
    const references = deps.referenceInbox.prepareStart(request);
    const attachments = await validateAttachments(request.attachments ?? [], deps.config.blobStore);
    if (
      request.existingUserMessageId &&
      !(await deps.config.repo.getAllSessionMessages(sessionId)).some(
        (message) => message.id === request.existingUserMessageId && isUserInputMessage(message)
      )
    ) {
      throw new AgentServiceError('INVALID_RETRY_TARGET', '未找到可用于重新生成的用户消息节点');
    }
    return { references, attachments };
  }

  async function prepareReplacement(sessionId: string, request: StartRunRequest) {
    const prepared = await validateStart(sessionId, request);
    if (prepared.references.some((item) => item.key)) {
      await deps.referenceInbox.selectStart(await deps.requireSession(sessionId), prepared.references, request);
    }
    return { ...prepared, target: deps.config.resolveModel(request) };
  }

  function resolveChildPolicy(sessionRecord: SessionRecord<TState>, subagent: LaunchOptions<TState>['subagent']) {
    if (!subagent) {
      deps.assertUserManagedSession(sessionRecord);
    }
    subagent?.signal.throwIfAborted();
    const childPolicy = sessionRecord.subagent ? deps.config.subagentPolicy : undefined;
    if (sessionRecord.subagent && !childPolicy) {
      throw new AgentServiceError('SUBAGENTS_DISABLED', '当前宿主未启用子代理');
    }
    return childPolicy;
  }

  async function prepareRun(
    sessionId: string,
    runId: string,
    request: StartRunRequest,
    options: LaunchOptions<TState>
  ): Promise<LaunchedRun<TState>> {
    const sessionRecord = await deps.requireAvailableSession(sessionId);
    const childPolicy = resolveChildPolicy(sessionRecord, options.subagent);
    const prepared = options.replacement ?? (await validateStart(sessionId, request));
    const input = requireRunInput(request, prepared, options.wake);
    const references = prepared.references.length
      ? await deps.referenceInbox.selectStart(sessionRecord, prepared.references, request)
      : prepared.references;
    deps.assertOpen();
    const target = options.subagent?.target ?? options.replacement?.target ?? deps.config.resolveModel(request);
    const attachments = saveAttachments(prepared.attachments, deps.config.blobStore);
    const activeRun = createActiveRun(sessionId, runId, options);
    if (!options.wake && !childPolicy) {
      deps.activity.rememberModel(sessionId, toModelSelection(request));
    }

    const {
      runtime,
      target: finalTarget,
      estimate: finalEstimate,
    } = assembleRuntime(sessionId, request, runId, target, activeRun, childPolicy, sessionRecord);
    // 占用会话并登记运行；任何失败都会在 catch 中释放
    deps.activity.startRun(runId, activeRun);
    try {
      // 原地重试：先把分支叶子切回所选用户消息并清理影子缓存，再广播 branch_switched
      if (request.existingUserMessageId) {
        deps.compactionSummaries.invalidate(sessionId);
        await deps.config.repo.switchBranchLeaf(sessionId, request.existingUserMessageId);
        await deps.publish(sessionId, {
          type: 'branch_switched',
          sessionId,
          leafMessageId: request.existingUserMessageId,
        });
      }
      const completion = trackRun(
        runtime.run({
          sessionId,
          runId,
          userInput: options.wake ? undefined : input,
          context: request.context,
          references: options.wake ? undefined : references,
          attachments,
          existingUserMessageId: request.existingUserMessageId,
          reasoningEffort: target.reasoningEffort,
          outputSchema: request.outputSchema,
          signal: activeRun.signal,
          onWaitingForUser: options.subagent && taskWaitHandler(options.subagent.signal),
        }),
        activeRun,
        request,
        finalTarget,
        finalEstimate
      );
      return {
        runId,
        sessionId,
        protocol: target.adapter.protocol,
        model: target.model,
        reasoningEffort: target.reasoningEffort,
        completion,
      };
      // 启动失败（例如分支切换失败）时释放会话，避免会话被永久占用
    } catch (error) {
      releaseRun(deps, activeRun, false);
      throw error;
    }
  }

  /** 跨重启恢复持久待审批运行：复用原 runId 与已落盘上下文续跑工具和后续轮次。 */
  async function resumeApprovalRun(
    durable: DurablePendingApproval,
    commit: () => Promise<void>,
    decision: Exclude<ApprovalOutcome, boolean>,
    remember?: () => Promise<void>
  ): Promise<void> {
    const { sessionId, runId, resumeContext } = durable;
    const request: StartRunRequest = {
      ...resumeContext.modelSelection,
      ...(resumeContext.fallbackModel ? { fallbackModel: resumeContext.fallbackModel } : {}),
      ...(resumeContext.outputSchema ? { outputSchema: resumeContext.outputSchema } : {}),
      ...(resumeContext.context !== undefined ? { context: resumeContext.context } : {}),
    };

    // 先准备续跑所需信息，读库或模型配置失败时审批仍可重试。
    const sessionRecord = await deps.requireSession(sessionId);
    const { totalUsage: priorUsage, budgetSpent: priorBudgetSpent } = await readRunAccounting(deps, sessionId, runId);
    const target = deps.config.resolveModel(toModelSelection(request));
    const activeRun = createActiveRun<TState>(sessionId, runId, {});
    const {
      runtime,
      target: finalTarget,
      estimate: finalEstimate,
    } = assembleRuntime(sessionId, request, runId, target, activeRun, undefined, sessionRecord);
    validateRunOutputSchema(request);
    deps.assertOpen();
    deps.activity.startRun(runId, activeRun);
    try {
      await commit();
    } catch (error) {
      releaseRun(deps, activeRun, false);
      throw error;
    }
    const completion = trackRun(
      runtime.resumeFromApproval({
        priorUsage,
        priorBudgetSpent,
        sessionId,
        runId,
        assistantMessageId: durable.assistantMessageId,
        turnIndex: resumeContext.turnIndex,
        elapsedRunMs: resumeContext.elapsedRunMs,
        approval: {
          toolCallId: durable.toolCallId,
          toolName: durable.toolName,
          input: durable.input,
          decision,
          remember,
        },
        completedToolResults: resumeContext.completedToolResults,
        context: resumeContext.context,
        reasoningEffort: target.reasoningEffort,
        outputSchema: resumeContext.outputSchema,
        signal: activeRun.signal,
      }),
      activeRun,
      request,
      finalTarget,
      finalEstimate
    );
    void completion.catch((error) => console.error('[AgentService] 审批续跑失败:', error));
  }

  /** 取消重启后留存的持久待审批运行：闭合未完成的工具调用消息并结算运行。 */
  async function cancelRecoveredApproval(claimed: DurablePendingApproval): Promise<void> {
    const branch = await deps.config.repo.getActiveBranchMessages(claimed.sessionId);
    const leaf = branch.at(-1);
    if (leaf && leaf.id === claimed.assistantMessageId && leaf.role === 'assistant') {
      const completedMap = new Map(
        (claimed.resumeContext.completedToolResults ?? []).map((item) => [item.toolCallId, item])
      );
      const calls = leaf.content.filter((b) => b.type === 'tool_call');
      if (calls.length > 0) {
        const committed = await deps.config.repo.commitMessageWithEvent({
          id: randomUUID(),
          sessionId: claimed.sessionId,
          runId: claimed.runId,
          role: 'tool',
          content: calls.map((call) => completedMap.get(call.id) ?? cancelledToolResult(call)),
          createdAt: Date.now(),
        });
        await deps.publish(claimed.sessionId, { type: 'message_committed', message: committed.message }, committed);
      }
    }
    const priorUsage = (
      await deps.config.repo.queryModelCalls({
        sessionId: claimed.sessionId,
        runId: claimed.runId,
        limit: 1,
      })
    ).totalUsage;
    const { sessionId, runId } = claimed;
    await settleRun(
      deps.config.repo,
      sessionId,
      { runId, status: 'cancelled', totalUsage: priorUsage, activeDurationMs: claimed.resumeContext.elapsedRunMs },
      (event, committed) => {
        deps.activity.release(sessionId, runId);
        return deps.publish(sessionId, event, committed);
      }
    );
  }

  function trackRun(
    execution: Promise<RunResult>,
    active: ActiveRun<TState>,
    request: StartRunRequest,
    target: () => ResolvedModelTarget,
    estimate: () => ContextUsageEstimate | undefined
  ) {
    const {
      sessionId,
      draft: { runId },
    } = active;
    async function completeRun() {
      let result: RunResult | undefined;
      try {
        result = await execution;
      } finally {
        // 终态写入或事件追加失败时没有结束广播，也要在压缩和唤醒检查前释放运行。
        releaseRun(deps, active, result?.status === 'completed');
      }
      if (result.status === 'completed' && active.rootRunId === runId) {
        await deps.maybeAutoCompact(sessionId, request, target(), estimate());
        await deps.drainPendingWakes(sessionId);
      }
      return result;
    }
    active.completion = deps.activity.track(completeRun());
    return active.completion;
  }

  return { launchRun, prepareReplacement, resumeApprovalRun, cancelRecoveredApproval };
}

/** 持久化恢复上下文前剥离敏感模型凭证，避免 apiKey 落盘。 */
function stripSensitiveSelection(selection: ModelSelection): ModelSelection {
  const { apiKey: _omitted, ...safe } = selection;
  return safe;
}

/** 按同一次运行的调用明细重建实报累计与预算消耗；未报告调用沿用运行时的估算口径。 */
async function readRunAccounting<TState>(
  deps: RunLifecycleDeps<TState>,
  sessionId: string,
  runId: string
): Promise<{ totalUsage: TokenUsage; budgetSpent: number }> {
  let after = 0;
  let budgetSpent = 0;
  for (;;) {
    const page = await deps.config.repo.queryModelCalls({ sessionId, runId, after, limit: 1000 });
    for (const call of page.calls) {
      budgetSpent += callBudgetTokens(call);
    }
    if (!page.hasMore) {
      return { totalUsage: page.totalUsage, budgetSpent };
    }
    if (page.nextCursor <= after) {
      throw new Error('模型调用记录的分页游标未推进，无法恢复运行预算');
    }
    after = page.nextCursor;
  }
}

/** 只保留请求里实际给出的模型字段，避免把 undefined 写进选择记录。 */
function toModelSelection(request: StartRunRequest): ModelSelection {
  const selection: ModelSelection = {};
  const stringKeys = ['modelKey', 'protocol', 'model', 'reasoningEffort', 'apiKey', 'baseUrl'] as const;
  for (const key of stringKeys) {
    const value = request[key];
    if (value) {
      (selection as Record<string, unknown>)[key] = value;
    }
  }
  if (request.imageInput !== undefined) {
    selection.imageInput = request.imageInput;
  }
  const numberKeys = [
    'contextWindow',
    'maxOutputTokens',
    'autoCompactThreshold',
    'firstTokenTimeoutMs',
    'streamIdleTimeoutMs',
  ] as const;
  for (const key of numberKeys) {
    const value = request[key];
    if (value !== undefined) {
      (selection as Record<string, unknown>)[key] = value;
    }
  }
  return selection;
}

/** 登记一次运行：子代理的中止信号并入本次运行。 */
function createActiveRun<TState>(sessionId: string, runId: string, options: LaunchOptions<TState>): ActiveRun<TState> {
  const controller = new AbortController();
  return {
    sessionId,
    controller,
    signal: options.subagent ? AbortSignal.any([controller.signal, options.subagent.signal]) : controller.signal,
    inheritedApproval: options.subagent?.inheritedApproval,
    inheritedAccess: options.subagent?.inheritedAccess,
    draft: { runId, turnIndex: 0, thinking: '', text: '', activeTools: [] },
    steeringQueue: [],
    rootRunId: options.subagent?.rootRunId ?? runId,
  };
}

/** 组装运行时配置：上下文窗口、子代理配置、审批、插话、任务通知和事件发布都在这里接上。 */
function buildRuntimeConfig<TState>(
  deps: RunLifecycleDeps<TState>,
  sessionId: string,
  request: StartRunRequest,
  runId: string,
  target: ResolvedModelTarget,
  activeRun: ActiveRun<TState>,
  childPolicy: RunLifecycleDeps<TState>['config']['subagentPolicy'],
  sessionRecord: SessionRecord<TState>,
  onEstimate: (estimate: ContextUsageEstimate, modelTarget: ResolvedModelTarget) => void
): AgentRuntimeConfig<TState> {
  const defaultWindow = deps.config.autoCompact?.enabled
    ? (deps.config.autoCompact.defaultContextWindow ?? DEFAULT_CONTEXT_WINDOW)
    : undefined;
  const tools = deps.config.getRunTools?.() ?? deps.config.runtime.tools;
  const primaryFallback = !childPolicy
    ? (request.fallbackModel ?? target.fallbackModel ?? deps.config.fallbackModel)
    : undefined;
  return {
    ...deps.config.runtime,
    ...target,
    tools,
    contextWindow: target.contextWindow ?? defaultWindow,
    defaultContextWindow: defaultWindow,
    ...(primaryFallback ? { resolveFallbackModel: () => deps.config.resolveModel(primaryFallback) } : {}),
    ...(childPolicy &&
      sessionRecord.subagent &&
      createSubagentRunProfile(childPolicy, sessionRecord.subagent, {
        tools,
        taskManager: deps.taskManager,
        runId,
        resolveModel: deps.config.resolveModel,
        authorizeTool: deps.config.runtime.authorizeTool,
        inheritedApproval: activeRun.inheritedApproval,
        inheritedAccess: activeRun.inheritedAccess,
        checkToolAvailability: deps.config.runtime.checkToolAvailability,
      })),
    hooks: [...deps.serviceHooks, ...normalizeHooks(deps.config.runtime.hooks)],
    blobStore: deps.config.blobStore,
    repo: deps.config.repo,
    taskManager: deps.taskManager,
    rootRunId: activeRun.rootRunId,
    onContextEstimate: (estimate, modelTarget) => {
      onEstimate(estimate, modelTarget);
      deps.config.runtime.onContextEstimate?.(estimate, modelTarget);
    },
    compactContext: (ctx) => deps.compaction.duringRun(sessionId, request, ctx),
    questionHandler: childPolicy ? undefined : deps.questions.request.bind(deps.questions),
    approvalTimeoutMs: deps.approvals.timeoutMs,
    persistApproval: async ({ assistantMessageId, turnIndex, completedToolResults, ...req }) => {
      if (assistantMessageId && !childPolicy && supportsDurableApprovals(deps.config.repo)) {
        await deps.config.repo.savePendingApproval({
          runId: req.runId,
          sessionId,
          assistantMessageId,
          toolCallId: req.toolCallId,
          toolName: req.toolName,
          input: req.input,
          allowSessionAutoApprove: req.allowSessionAutoApprove !== false,
          ...(req.expiresAt !== undefined ? { expiresAt: req.expiresAt } : {}),
          resumeContext: {
            turnIndex: turnIndex ?? 0,
            elapsedRunMs: req.elapsedRunMs,
            modelSelection: stripSensitiveSelection(toModelSelection(request)),
            ...(request.fallbackModel ? { fallbackModel: stripSensitiveSelection(request.fallbackModel) } : {}),
            ...(request.outputSchema ? { outputSchema: request.outputSchema } : {}),
            ...(request.context !== undefined ? { context: request.context } : {}),
            ...(completedToolResults?.length ? { completedToolResults } : {}),
          },
          createdAt: Date.now(),
        });
      }
    },
    approvalHandler: ({ signal, runId, toolCallId, toolName, input, allowSessionAutoApprove, expiresAt }) =>
      deps.approvals.request(
        {
          runId,
          toolCallId,
          toolName,
          input,
          allowSessionAutoApprove,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        },
        signal
      ),
    // 子代理不继承主会话资料。仅支持原子消息批次的仓储仍可随新输入提交资料。
    consumeReferences: !childPolicy && deps.referenceInbox.supported ? deps.referenceInbox.consume : undefined,
    hasPendingSteering: () => activeRun.steeringQueue.length > 0,
    consumeSteering: () => activeRun.steeringQueue.splice(0, activeRun.steeringQueue.length),
    readTaskNotifications: (mode) => deps.eligibleTaskWakes(sessionId, mode),
    deferTaskNotifications: (taskIds) => deps.taskWakes.defer(sessionId, taskIds),
    acknowledgeTaskNotifications: async (taskIds) => {
      deps.taskWakes.acknowledge(sessionId, taskIds);
      for (const taskId of taskIds) {
        await deps.publish(sessionId, { type: 'task_wake_delivered', sessionId, runId, taskId });
      }
    },
    // 先更新草稿；run_finished 时先释放会话再广播，客户端收到结束事件后可立即发起新操作。
    publishEvent: async (event, committed) => {
      updateDraftOf(deps.activity, event);
      if (event.type === 'run_finished') {
        releaseRun(deps, activeRun, event.status === 'completed');
      }
      await deps.publish(sessionId, event, committed);
    },
  };
}

/** 结束广播与异常收尾共用同一释放点。只处理本次登记，避免影响监听器已启动的后继运行。 */
function releaseRun<TState>(deps: RunLifecycleDeps<TState>, active: ActiveRun<TState>, completed: boolean) {
  const { runId } = active.draft;
  if (deps.activity.run(runId) !== active) {
    return;
  }
  if (!completed) {
    active.controller.abort();
  }
  deps.activity.release(active.sessionId, runId);
  const { onRunReleased } = deps.config;
  if (onRunReleased) {
    observeHook('AgentService', 'onRunReleased', () => onRunReleased(runId));
  }
}

/** 按事件维护流式草稿，供快照恢复；只需要运行表，不接触审批、压缩或任务唤醒。 */
function updateDraftOf<TState>(activity: SessionActivity<TState>, event: AgentEvent<TState>): void {
  const runId = 'runId' in event ? event.runId : event.type === 'message_committed' ? event.message.runId : undefined;
  const draft = runId ? activity.run(runId)?.draft : undefined;
  if (!draft) {
    return;
  }
  if (event.type === 'turn_started' || event.type === 'model_retry') {
    resetTurnDraft(draft, event);
  } else if (event.type === 'model_fallback') {
    delete draft.retryAttempt;
  } else if (event.type === 'model_stream') {
    applyDraftStream(draft, event.event);
  } else if (event.type === 'message_committed' && event.message.role === 'assistant') {
    draft.text = '';
    draft.thinking = '';
  } else if (event.type === 'tool_started') {
    draft.activeTools.push({ id: event.toolCallId, name: event.toolName, status: 'running' });
  } else if (event.type === 'tool_finished') {
    const tool = draft.activeTools.find((tool) => tool.id === event.toolCallId);
    if (tool) {
      tool.status = 'done';
      tool.durationMs = event.durationMs;
    }
  }
}

function resetTurnDraft(
  draft: StreamingRunSnapshot,
  event: Extract<AgentEvent<unknown>, { type: 'turn_started' | 'model_retry' }>
): void {
  draft.turnIndex = event.turnIndex;
  draft.text = '';
  draft.thinking = '';
  draft.activeTools = [];
  if (event.type === 'model_retry') {
    draft.retryAttempt = event.attempt;
  } else {
    delete draft.retryAttempt;
  }
}

function applyDraftStream(draft: StreamingRunSnapshot, event: ModelStreamEvent): void {
  if (event.type === 'usage') {
    return;
  }
  delete draft.retryAttempt;
  if (event.type === 'text_delta') {
    draft.text += event.delta;
  } else if (event.type === 'thinking_delta') {
    draft.thinking += event.delta;
  }
}
