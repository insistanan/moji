import { randomUUID } from 'node:crypto';
import { CONTINUE_CHECKPOINT_PROMPT, CONTINUE_OUTPUT_PROMPT } from '#agent/prompts/context/continuation.ts';
import { buildEarlierSummaryPrompt, buildTrimNotice } from '#agent/prompts/context/history.ts';
import { wrapReferenceData } from '#agent/prompts/context/reference-data.ts';
import type { ModelAdapter, ResolvedModelTarget } from '#agent/model/adapter.ts';
import type {
  AgentEvent,
  AgentRuntimeHooks,
  ContentBlock,
  ContextUsageEstimate,
  ImageAttachment,
  InternalMessage,
  ModelCallRecord,
  ModelRequest,
  ReferenceData,
  SessionRecord,
  StructuredOutputSchema,
  ToolCallBlock,
  ToolSpec,
} from '#agent/protocol/types.ts';
import { isUserInputMessage } from '#agent/protocol/types.ts';
import {
  type ActiveHistory,
  activeHistory,
  type ContextWindowResult,
  DEFAULT_OUTPUT_TOKENS,
  estimateModelContext,
  fitOutputTokens,
  modelInputBudget,
  outputTokenMargin,
  projectModelHistory,
  startsWithUserInput,
  trimActiveHistory,
} from '#agent/runtime/context/context-window.ts';
import {
  createEphemeralMessage,
  createTaskNotificationMessage,
  includesTaskNotifications,
  isEphemeralMessage,
} from '#agent/runtime/context/ephemeral-messages.ts';
import {
  externalizeContentBlocks,
  hydrateMessagesForModel,
  projectImagesForModel,
  userContentBlocks,
} from '#agent/runtime/context/message-media.ts';
import { ModelImages } from '#agent/runtime/context/model-images.ts';
import { projectReferencesForModel } from '#agent/runtime/context/reference-projection.ts';
import type { LoopDetector } from '#agent/runtime/guards/loop-detector.ts';
import type { RunClock } from '#agent/runtime/guards/run-clock.ts';
import type { CommittedMessageBatch, NewMessage, SessionRepository } from '#agent/storage/session-repository.ts';
import type { AgentRuntimeConfig } from './runtime-config.ts';
import { RuntimeFailure } from './runtime-failure.ts';

/** 跨轮持续状态：备用模型、溢出恢复标记、续写次数、任务通知与已消耗预算。 */
export interface RunProgress {
  fallbackInUse?: ResolvedModelTarget;
  /** 投递前准备好的请求信息只供紧接着的这一轮使用，避免重复调用宿主。 */
  preparedTurn?: {
    target: ResolvedModelTarget;
    dynamicContext: string | null;
  };
  overflowRecoveryAttempted: boolean;
  outputContinuations: number;
  truncatedToolRecoveries: number;
  loopDetector: LoopDetector;
  nextTurnNotice?: { kind: 'loop-guard' | 'truncated-tools'; text: string };
  taskNotifications: Map<string, string>;
  /** 已随上下文提供、待成功提交后确认的投递 ID；跨续写轮次保留。 */
  taskNotificationAcks: Set<string>;
  budgetSpent: number;
}

export type RunResult = { runId: string; status: 'completed' | 'cancelled' | 'failed' | 'waiting_approval' };

/** 同一次运行的所有轮次共享这份状态。 */
export interface RunState<TState> {
  params: {
    sessionId: string;
    context?: string;
    references?: ReferenceData[];
    reasoningEffort?: ResolvedModelTarget['reasoningEffort'];
    outputSchema?: StructuredOutputSchema;
    signal?: AbortSignal;
    onWaitingForUser?: (waiting: boolean) => void;
  };
  runId: string;
  emit: (event: AgentEvent<TState>, afterPublish?: () => void) => Promise<void>;
  commitMessage: (msg: NewMessage & { runId: string }, afterCommit?: () => void) => Promise<InternalMessage>;
  recordCall: (call: ModelCallRecord) => Promise<void>;
  remainingTokens: () => number | undefined;
  runSignal: AbortSignal;
  clock: RunClock;
  maxTotalTokens: number;
  /** 已解析的轮次上限（未配置时为 Infinity）。 */
  maxTurns: number;
  progress: RunProgress;
  /** 结束运行：写入 run_finished（触发会话释放）并返回运行结果；终态提交后才释放会话。 */
  finish: (status: 'completed' | 'cancelled') => Promise<RunResult>;
  fail: (error: unknown) => Promise<RunResult>;
  /** 判断运行是否被取消；运行超时则抛出 RUN_TIMEOUT。 */
  wasCancelled: () => boolean;
  /** 已提交到历史、但对应 tool 结果尚未写入的 tool_call；失败时由收尾逻辑补写结果。 */
  pendingToolCalls: ToolCallBlock[];
}

/** 单轮工作区：只存活于本轮，跨轮字段统一走 RunState.progress。 */
export interface TurnContext<TState> {
  run: RunState<TState>;
  turnIndex: number;
  sessionRecord: Awaited<ReturnType<SessionRepository<TState>['getSession']>>;
  rawHistory: InternalMessage[];
  domainState: TState;
  turnAdapter: ModelAdapter;
  preparedDynamicContext?: string | null;
  modelRequest: ModelRequest;
  outputLimitedByTotalBudget: boolean;
}

interface TurnContextDeps<TState> {
  config: AgentRuntimeConfig<TState>;
  cachedToolSpecs: ToolSpec[];
  hooksList: AgentRuntimeHooks<TState>[];
  publishCommittedMessages: (committed: CommittedMessageBatch<TState>) => Promise<void>;
}

/** 单轮上下文装配器：负责目标模型解析、参考资料排空、图片回放保护、请求组装与预算裁剪。 */
export function createTurnContextManager<TState>(deps: TurnContextDeps<TState>) {
  const { config, cachedToolSpecs, hooksList, publishCommittedMessages } = deps;
  const modelImages = new ModelImages(config.blobStore);

  async function resolveTurnTarget(state: RunState<TState>, turnIndex: number): Promise<ResolvedModelTarget> {
    const { sessionId, reasoningEffort } = state.params;
    const target =
      state.progress.fallbackInUse ?? (await config.resolveTurnModel?.({ sessionId, runId: state.runId, turnIndex }));
    // 切换模型后只使用目标自己的限制和宿主默认窗口。
    const settings = target ?? config;
    return {
      adapter: settings.adapter,
      model: settings.model,
      reasoningEffort: target?.reasoningEffort ?? reasoningEffort ?? 'off',
      contextWindow: settings.contextWindow ?? config.defaultContextWindow,
      cacheIdentity: settings.cacheIdentity,
      autoCompactThreshold: settings.autoCompactThreshold,
      maxOutputTokens: settings.maxOutputTokens,
      imageInput: settings.imageInput,
      firstTokenTimeoutMs: settings.firstTokenTimeoutMs,
      streamIdleTimeoutMs: settings.streamIdleTimeoutMs,
    };
  }

  function buildSystemPrompts(
    state: RunState<TState>,
    domainState: TState,
    customPrompt: string | null,
    history: ContextWindowResult
  ): ModelRequest['systemPrompts'] {
    const { sessionId, context } = state.params;
    const { activeSummary, trimmedCount } = history;
    const prompts = [
      ...config.buildSystemPrompts(domainState, customPrompt, {
        sessionId,
        runId: state.runId,
        summary: activeSummary,
      }),
    ];
    if (activeSummary) {
      prompts.push({ text: buildEarlierSummaryPrompt(activeSummary) });
    } else if (trimmedCount > 0) {
      prompts.push({ text: buildTrimNotice(trimmedCount) });
    }
    if (context?.trim()) {
      prompts.push({ text: wrapReferenceData(context) });
    }
    return prompts;
  }

  function imageOptions(target: ResolvedModelTarget) {
    return {
      imageInput: target.imageInput,
      contextWindow: target.contextWindow,
      policy: config.contextPolicy,
      images: modelImages,
    };
  }

  /** 预算估算和正式请求使用相同的摘要续接提示与资料包装。 */
  function projectHistory(
    sessionId: string,
    summaryUntilId: string | null | undefined,
    history: ActiveHistory
  ): InternalMessage[] {
    const messages = projectReferencesForModel(history.messages);
    if (!history.activeSummary || startsWithUserInput(history.messages)) {
      return messages;
    }
    return [
      {
        id: `checkpoint-${summaryUntilId}`,
        parentId: null,
        sessionId,
        role: 'user',
        content: [{ type: 'text', text: CONTINUE_CHECKPOINT_PROMPT }],
        createdAt: 0,
      },
      ...messages,
    ];
  }

  async function collectTaskNotifications(progress: RunProgress): Promise<void> {
    for (const item of (await config.readTaskNotifications?.('turn')) ?? []) {
      if (!progress.taskNotifications.has(item.taskId)) {
        progress.taskNotifications.set(item.taskId, item.text);
        progress.taskNotificationAcks.add(item.taskId);
      }
    }
    // 工具轮之间保留最近的通知，直到模型完成后续工作。
    while (progress.taskNotifications.size > 8) {
      const oldest = progress.taskNotifications.keys().next().value!;
      progress.taskNotifications.delete(oldest);
      progress.taskNotificationAcks.delete(oldest);
    }
  }

  async function readDynamicContext(
    state: RunState<TState>,
    domainState: TState,
    turnIndex: number,
    summary: string | null
  ) {
    return (
      (await config.buildDynamicContext?.(domainState, {
        sessionId: state.params.sessionId,
        runId: state.runId,
        turnIndex,
        summary,
      })) ?? null
    );
  }

  function appendTurnContext(
    request: ModelRequest,
    state: RunState<TState>,
    turnIndex: number,
    dynamicContext: string | null
  ) {
    const { sessionId } = state.params;
    const { taskNotifications, nextTurnNotice, outputContinuations } = state.progress;
    const appendTail = (key: string, text: string) => {
      request.messages.push(createEphemeralMessage(sessionId, `${key}-${turnIndex}`, text));
    };
    if (dynamicContext?.trim()) {
      appendTail('tail', '[运行时状态]\n' + dynamicContext.trim());
    }
    if (taskNotifications.size) {
      request.messages.push(createTaskNotificationMessage(sessionId, turnIndex, taskNotifications));
    }
    if (nextTurnNotice) {
      appendTail(`tail-${nextTurnNotice.kind}`, nextTurnNotice.text);
    }
    if (outputContinuations) {
      appendTail('tail-output-continuation', CONTINUE_OUTPUT_PROMPT);
    }
  }

  /** 有待投递项时提前准备本轮上下文，预算和首次请求复用同一批动态内容。 */
  async function prepareTargetAndEstimateReferenceBudget(
    state: RunState<TState>,
    turnIndex: number,
    session: SessionRecord<TState>,
    history: ContextWindowResult
  ): Promise<number> {
    const target = await resolveTurnTarget(state, turnIndex);
    await collectTaskNotifications(state.progress);
    const dynamicContext = await readDynamicContext(state, session.domainState, turnIndex, history.activeSummary);
    state.progress.preparedTurn = { target, dynamicContext };
    const { contextWindow } = target;
    const modelLimit =
      contextWindow === undefined
        ? Infinity
        : modelInputBudget(contextWindow, outputTokenMargin(contextWindow) + 1, config.contextPolicy);
    const limit = Math.min(modelLimit, (state.remainingTokens() ?? Infinity) - 1);
    if (limit === Infinity) {
      return limit;
    }
    const request: ModelRequest = {
      model: target.model,
      reasoningEffort: target.reasoningEffort,
      tools: cachedToolSpecs,
      outputSchema: state.params.outputSchema,
      messages: projectHistory(session.id, session.contextSummaryUntilId, {
        ...history,
        messages: await projectImagesForModel(history.messages, imageOptions(target)),
      }),
      systemPrompts: buildSystemPrompts(state, session.domainState, session.systemPrompt ?? null, history),
    };
    appendTurnContext(request, state, turnIndex, dynamicContext);
    return limit - estimateModelContext(request, target.adapter, target.cacheIdentity).tokens;
  }

  async function deliverReferences(
    state: RunState<TState>,
    turnIndex: number,
    trailingMessages: Array<NewMessage & { runId: string }>
  ): Promise<boolean> {
    const committed = await config.consumeReferences?.({
      sessionId: state.params.sessionId,
      runId: state.runId,
      trailingMessages,
      signal: state.runSignal,
      availableTokens: (session, history) =>
        prepareTargetAndEstimateReferenceBudget(state, turnIndex, session, history),
    });
    if (!committed) {
      return false;
    }
    await publishCommittedMessages(committed);
    return true;
  }

  /** 依次执行 beforeModelRequest 钩子，钩子可以替换整个请求；结束后补做图片回放保护。 */
  async function applyRequestHooks(
    ctx: TurnContext<TState>,
    target: ResolvedModelTarget,
    request: ModelRequest
  ): Promise<ModelRequest> {
    let current = request;
    for (const hook of hooksList) {
      const updated = await hook.beforeModelRequest?.({
        sessionId: ctx.run.params.sessionId,
        runId: ctx.run.runId,
        turnIndex: ctx.turnIndex,
        getState: async () => config.repo.getDomainState(ctx.run.params.sessionId),
        signal: ctx.run.runSignal,
        request: current,
      });
      if (updated) {
        current = updated;
      }
    }
    if (!hooksList.some((hook) => hook.beforeModelRequest)) {
      return current;
    }
    const messages = await projectImagesForModel(current.messages, {
      ...imageOptions(target),
      userInputIds: new Set(ctx.rawHistory.filter(isUserInputMessage).map((message) => message.id)),
    });
    return { ...current, messages: hydrateMessagesForModel(messages, config.blobStore) };
  }

  /**
   * 组装一轮的模型请求：裁剪历史、拼系统提示、回填图片、追加动态上下文和任务通知。
   * 宿主动态上下文默认追加到消息尾部，可配置为系统提示。临时尾消息只用于本次请求。
   */
  async function buildTurnRequest(ctx: TurnContext<TState>, target: ResolvedModelTarget) {
    const { turnIndex, turnAdapter } = ctx;
    const { params } = ctx.run;
    // 容量不足先压缩再报错，不用隐式裁剪掩盖超限；宿主仍可显式选择历史裁剪。
    const maxHistoryTokens = config.maxHistoryTokens ?? Number.MAX_SAFE_INTEGER;
    const active = activeHistory({
      messages: ctx.rawHistory,
      summary: ctx.sessionRecord?.contextSummary,
      summaryUntilId: ctx.sessionRecord?.contextSummaryUntilId,
    });
    const projectedHistory = {
      ...active,
      messages: await projectImagesForModel(active.messages, imageOptions(target)),
    };
    const windowed = trimActiveHistory(projectedHistory, maxHistoryTokens);
    await ctx.run.emit({
      type: 'context_window_applied',
      runId: ctx.run.runId,
      turnIndex,
      trimmedCount: windowed.trimmedCount,
      estimatedTokens: windowed.estimatedTokens,
    });

    const systemPrompts = buildSystemPrompts(
      ctx.run,
      ctx.domainState,
      ctx.sessionRecord?.systemPrompt ?? null,
      windowed
    );
    const messages = hydrateMessagesForModel(
      projectHistory(params.sessionId, ctx.sessionRecord?.contextSummaryUntilId, windowed),
      config.blobStore,
      modelImages
    );

    const dynamicContext =
      ctx.preparedDynamicContext !== undefined
        ? ctx.preparedDynamicContext
        : await readDynamicContext(ctx.run, ctx.domainState, turnIndex, windowed.activeSummary);
    ctx.preparedDynamicContext = undefined;
    const request: ModelRequest = {
      model: target.model,
      sessionId: params.sessionId,
      systemPrompts,
      messages,
      tools: cachedToolSpecs,
      ...(params.outputSchema ? { outputSchema: params.outputSchema } : {}),
      reasoningEffort: target.reasoningEffort,
    };
    appendTurnContext(request, ctx.run, turnIndex, dynamicContext);
    request.maxTokens =
      config.maxTokens ?? target.maxOutputTokens ?? turnAdapter.defaultMaxTokens?.(request) ?? DEFAULT_OUTPUT_TOKENS;
    if (target.maxOutputTokens !== undefined) {
      request.maxTokens = Math.min(request.maxTokens, target.maxOutputTokens);
    }
    const finalRequest = await applyRequestHooks(ctx, target, request);
    return { request: finalRequest, projectedHistory };
  }

  /** 调用宿主的压缩钩子；reason 区分阈值触发与溢出恢复。 */
  function compactNow(
    ctx: TurnContext<TState>,
    target: ResolvedModelTarget,
    reason: 'threshold' | 'overflow',
    estimatedTokens: number,
    inputBudget: number
  ) {
    return config.compactContext?.({
      sessionId: ctx.run.params.sessionId,
      runId: ctx.run.runId,
      target,
      estimatedTokens,
      inputBudget,
      signal: ctx.run.runSignal,
      reason,
      remainingTokens: ctx.run.remainingTokens(),
      recordCall: ctx.run.recordCall,
    });
  }

  /** 压缩改写了仓库里的历史，重新读取会话、分支和领域状态。 */
  async function reloadBranch(ctx: TurnContext<TState>): Promise<void> {
    ctx.sessionRecord = await config.repo.getSession(ctx.run.params.sessionId);
    ctx.rawHistory = projectModelHistory(await config.repo.getActiveBranchMessages(ctx.run.params.sessionId));
    ctx.domainState = await config.repo.getDomainState(ctx.run.params.sessionId);
  }

  /**
   * 请求前的压缩检查。先按未裁剪的完整历史估算，避免滑动窗口把超限掩盖掉；
   * 压缩成功后重新从仓库组装请求。
   */
  async function prepareTurnRequest(
    ctx: TurnContext<TState>,
    target: ResolvedModelTarget
  ): Promise<{ request: ModelRequest; estimate: ContextUsageEstimate }> {
    const { request, projectedHistory } = await buildTurnRequest(ctx, target);
    const inputBudget = target.contextWindow
      ? modelInputBudget(target.contextWindow, undefined, config.contextPolicy)
      : undefined;
    const estimate = estimateModelContext(request, ctx.turnAdapter, target.cacheIdentity);
    if (inputBudget === undefined) {
      return { request, estimate };
    }

    const estimatedTokens = estimate.tokens;
    const historyCost =
      config.maxHistoryTokens === undefined
        ? estimatedTokens
        : estimateModelContext(
            {
              ...request,
              messages: [
                ...projectHistory(ctx.run.params.sessionId, ctx.sessionRecord?.contextSummaryUntilId, projectedHistory),
                ...request.messages.filter(isEphemeralMessage),
              ],
            },
            ctx.turnAdapter,
            target.cacheIdentity
          ).tokens;

    const compacted = await compactNow(ctx, target, 'threshold', Math.max(estimatedTokens, historyCost), inputBudget);
    if (!compacted) {
      return { request, estimate };
    }

    await reloadBranch(ctx);
    const rebuilt = (await buildTurnRequest(ctx, target)).request;
    return { request: rebuilt, estimate: estimateModelContext(rebuilt, ctx.turnAdapter, target.cacheIdentity) };
  }

  /** 模型输出上限只在这一处统一收敛：目录上限、上下文窗口和运行 token 预算取最小值。 */
  function resolveOutputLimit(
    ctx: TurnContext<TState>,
    target: ResolvedModelTarget,
    desired: number,
    estimate: ContextUsageEstimate
  ) {
    let maxTokens = Math.min(desired, target.maxOutputTokens ?? Number.MAX_SAFE_INTEGER);
    maxTokens = Math.min(maxTokens, fitOutputTokens(maxTokens, target.contextWindow, estimate));
    if (maxTokens < 1) {
      throw new RuntimeFailure('CONTEXT_BUDGET_EXCEEDED', 'Model context cannot fit any output');
    }
    ctx.outputLimitedByTotalBudget = false;
    if (ctx.run.maxTotalTokens > 0) {
      const remaining = ctx.run.maxTotalTokens - ctx.run.progress.budgetSpent - estimate.tokens;
      if (remaining < 1) {
        throw new RuntimeFailure('TOKEN_BUDGET_EXCEEDED', 'Run token budget cannot fit the next model request');
      }
      ctx.outputLimitedByTotalBudget = remaining < maxTokens;
      maxTokens = Math.min(maxTokens, remaining);
    }
    return maxTokens;
  }

  /** 准备并校验本轮最终请求：必要时先阈值压缩，再校验输入预算并收敛 maxTokens。 */
  async function prepareModelRequestForTurn(ctx: TurnContext<TState>, target: ResolvedModelTarget): Promise<number> {
    const { request: modelRequest, estimate } = await prepareTurnRequest(ctx, target);
    const estimatedTokens = estimate.tokens;
    if (
      target.contextWindow &&
      estimatedTokens > modelInputBudget(target.contextWindow, undefined, config.contextPolicy)
    ) {
      throw new RuntimeFailure(
        'CONTEXT_BUDGET_EXCEEDED',
        `Model input exceeds the reserved context budget (${estimatedTokens} tokens; window ${target.contextWindow})`
      );
    }
    modelRequest.maxTokens = resolveOutputLimit(ctx, target, modelRequest.maxTokens ?? DEFAULT_OUTPUT_TOKENS, estimate);
    ctx.modelRequest = modelRequest;
    return estimatedTokens;
  }

  /** 将用户输入与图片附件构造为 ContentBlock，并在配置 BlobStore 时外部化媒体内容。 */
  function buildUserContentBlocks(text: string, attachments?: ImageAttachment[]): ContentBlock[] {
    return externalizeContentBlocks(userContentBlocks(text, attachments), config.blobStore);
  }

  /** 提交首轮用户输入及随附参考资料，并在启用参考收件箱时一并排空投递。 */
  async function commitInitialUserInput(
    state: RunState<TState>,
    triggerMessageId: string,
    userInput: string,
    attachments?: ImageAttachment[],
    references: ReferenceData[] = []
  ): Promise<void> {
    const userBlocks = buildUserContentBlocks(userInput, attachments);
    const createdAt = Date.now();
    const trailingMessages: Array<NewMessage & { runId: string }> = [
      ...references.map((reference) => ({
        id: randomUUID(),
        sessionId: state.params.sessionId,
        runId: state.runId,
        role: 'user' as const,
        reference: { source: reference.source, ...(reference.key ? { key: reference.key } : {}) },
        content: [{ type: 'text' as const, text: reference.text }],
        createdAt,
      })),
      {
        id: triggerMessageId,
        sessionId: state.params.sessionId,
        runId: state.runId,
        role: 'user' as const,
        content: userBlocks,
        createdAt,
      },
    ];
    const delivered = config.consumeReferences && (await deliverReferences(state, 0, trailingMessages));
    if (!delivered && references.length > 0) {
      const commitBatch = config.repo.commitMessageBatchWithEvents;
      if (!commitBatch) {
        throw new RuntimeFailure('REFERENCE_STORAGE_UNSUPPORTED', '当前会话仓储不支持参考资料的原子持久化提交', false);
      }
      state.runSignal.throwIfAborted();
      const committed = await commitBatch.call(config.repo, trailingMessages);
      await publishCommittedMessages(committed);
    } else if (!delivered) {
      await state.commitMessage(trailingMessages[0]!);
    }
  }

  /** 消费本轮待注入插话，并在自然续轮时连同参考收件箱一起计费与提交。 */
  async function consumeTurnSteeringAndReferences(
    state: RunState<TState>,
    turnIndex: number,
    consumeReferences: boolean
  ): Promise<void> {
    // 只有自然续轮消费收件箱。把同一截止点的插话一起计费并提交，避免可选资料挤占用户输入。
    const queuedSteering = config.consumeSteering?.() ?? [];
    const steering = queuedSteering.map((item) => ({
      id: randomUUID(),
      sessionId: state.params.sessionId,
      runId: state.runId,
      role: 'user' as const,
      content: buildUserContentBlocks(item.text, item.attachments),
      createdAt: Date.now(),
    }));
    const delivered = consumeReferences && (await deliverReferences(state, turnIndex, steering));
    for (const [index, message] of steering.entries()) {
      if (!delivered) {
        await state.commitMessage(message);
      }
      await state.emit({
        type: 'steering_applied',
        runId: state.runId,
        steeringId: queuedSteering[index]!.id,
        messageId: message.id,
      });
    }
  }

  /** 从仓储读取当前轮次的会话、分支与领域状态，并复用投递前已预解析的目标与动态上下文。 */
  async function beginTurn(
    state: RunState<TState>,
    turnIndex: number
  ): Promise<{ turn: TurnContext<TState>; initialTarget: ResolvedModelTarget }> {
    const { sessionId } = state.params;
    const { progress } = state;
    // 每轮都从仓库重新读取会话与激活分支，历史以持久化数据为准（包括上一轮写入的工具结果与刚注入的插话）。
    const sessionRecord = await config.repo.getSession(sessionId);
    const rawHistory = projectModelHistory(await config.repo.getActiveBranchMessages(sessionId));
    const domainState = await config.repo.getDomainState(sessionId);

    const prepared = progress.preparedTurn;
    progress.preparedTurn = undefined;
    const initialTarget = prepared?.target ?? (await resolveTurnTarget(state, turnIndex));
    if (!prepared) {
      await collectTaskNotifications(progress);
    }

    const turn: TurnContext<TState> = {
      run: state,
      turnIndex,
      sessionRecord,
      rawHistory,
      domainState,
      turnAdapter: initialTarget.adapter,
      preparedDynamicContext: prepared?.dynamicContext,
      modelRequest: undefined!,
      outputLimitedByTotalBudget: false,
    };
    return { turn, initialTarget };
  }

  /** 按模型请求中实际包含的任务通知确认交付，被钩子过滤掉的通知延后留待自然续轮。 */
  async function settleTaskNotifications(turn: TurnContext<TState>): Promise<void> {
    const { run, turnIndex, modelRequest } = turn;
    const { progress } = run;
    if (run.runSignal.aborted || !progress.taskNotificationAcks.size) {
      return;
    }
    const taskIds = [...progress.taskNotificationAcks];
    if (includesTaskNotifications(modelRequest.messages, turnIndex, progress.taskNotifications)) {
      await config.acknowledgeTaskNotifications?.(taskIds);
      progress.taskNotificationAcks.clear();
    } else {
      config.deferTaskNotifications?.(taskIds);
    }
  }

  return {
    resolveTurnTarget,
    commitInitialUserInput,
    consumeTurnSteeringAndReferences,
    beginTurn,
    settleTaskNotifications,
    compactNow,
    reloadBranch,
    prepareModelRequestForTurn,
  };
}

export type TurnContextManager<TState> = ReturnType<typeof createTurnContextManager<TState>>;
