import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { TypedEventBus } from '#agent/core/event-bus.ts';
import { isEphemeralEvent } from '#agent/core/events.ts';
import { abandonedToolResult } from '#agent/core/tool-results.ts';
import type {
  AgentError,
  AgentEvent,
  AgentEventEnvelope,
  AgentRuntimeHooks,
  ContentBlock,
  ImageAttachment,
  InternalMessage,
  ReferenceData,
  StructuredOutputSchema,
  TokenUsage,
  ToolCallBlock,
  ToolDefinition,
} from '#agent/protocol/types.ts';
import { isUserInputMessage } from '#agent/protocol/types.ts';
import { validateContextPolicy } from '#agent/runtime/context/context-window.ts';
import { yieldToIo } from '#agent/runtime/guards/io-checkpoint.ts';
import { LoopDetector, type ToolObservation } from '#agent/runtime/guards/loop-detector.ts';
import {
  combineAbortSignals,
  DEFAULT_MAX_RUN_DURATION_MS,
  DEFAULT_MAX_TOTAL_TOKENS,
} from '#agent/runtime/guards/resilience.ts';
import { RunClock } from '#agent/runtime/guards/run-clock.ts';
import {
  validateOutputSchemaDefinition,
  validateStructuredOutputText,
} from '#agent/runtime/guards/structured-output.ts';
import {
  type RecoveredApproval,
  RunSuspendedForApprovalError,
  ToolExecutor,
} from '#agent/runtime/tools/tool-executor.ts';
import type { CommittedMessageBatch } from '#agent/storage/session-repository.ts';
import type { ResolvedModelTarget } from '#agent/model/adapter.ts';
import {
  createModelInvoker,
  createRunCallRecorder,
  type ModelInvoker,
  type TurnStreamResult,
} from './model-invocation.ts';
import { settleRun } from './run-settlement.ts';
import type { AgentRuntimeConfig } from './runtime-config.ts';
import { RuntimeFailure } from './runtime-failure.ts';
import {
  createTurnContextManager,
  type RunProgress,
  type RunResult,
  type RunState,
  type TurnContext,
  type TurnContextManager,
} from './turn-context.ts';
import { decideTurnDisposition } from './turn-disposition.ts';

export type { AgentRuntimeConfig, RuntimeSteeringMessage } from './runtime-config.ts';

/** 单轮结果：继续下一轮，或结束运行（finish 分支携带 run_finished 已发布的结果）。 */
type TurnOutcome = { kind: 'continue'; consumeReferences: boolean } | { kind: 'finish'; result: RunResult };

/** 会话互斥由服务层保证。运行中断时仍需为已提交的工具调用补齐结果，以便后续回放。 */
export class AgentRuntime<TState = Record<string, unknown>> {
  /** 事件总线，订阅者（如 SSE、JSONL 追踪）通过它接收运行事件。 */
  public readonly events: TypedEventBus<AgentEvent<TState>>;
  private config: AgentRuntimeConfig<TState>;
  private toolsByName: Map<string, ToolDefinition<any, TState>>;
  private hooksList: AgentRuntimeHooks<TState>[];
  private toolExecutor: ToolExecutor<TState>;
  private turnContext: TurnContextManager<TState>;
  private modelInvoker: ModelInvoker<TState>;

  constructor(config: AgentRuntimeConfig<TState>) {
    if (config.maxTurns !== undefined && (!Number.isSafeInteger(config.maxTurns) || config.maxTurns < 1)) {
      throw new Error('maxTurns must be a positive integer when configured');
    }
    if (config.maxTokens !== undefined && (!Number.isSafeInteger(config.maxTokens) || config.maxTokens < 1)) {
      throw new Error('maxTokens must be a positive integer when configured');
    }
    this.config = config;
    validateContextPolicy(config.contextPolicy);
    // 复用外部共享总线，避免同一运行的事件分散到多个订阅者。
    this.events = config.eventBus ?? new TypedEventBus<AgentEvent<TState>>();
    const exposedTools = config.tools.filter(
      (tool) => tool.catalog?.visibility !== 'hidden' || tool.catalog.sessionGated === true
    );
    this.toolsByName = new Map(exposedTools.map((tool) => [tool.name, tool]));
    // Zod schema 只在构造时转一次 JSON Schema，之后每轮复用，保持工具定义稳定（有利于 Prompt Cache）。
    const cachedToolSpecs = exposedTools.map((t) => ({
      name: t.name,
      description: t.description,
      inputJsonSchema: z.toJSONSchema(t.inputSchema) as Record<string, unknown>,
    }));
    this.hooksList = config.hooks ? (Array.isArray(config.hooks) ? config.hooks : [config.hooks]) : [];
    this.turnContext = createTurnContextManager<TState>({
      config,
      cachedToolSpecs,
      hooksList: this.hooksList,
      publishCommittedMessages: (committed) => this.publishCommittedMessages(committed),
    });
    this.modelInvoker = createModelInvoker<TState>({
      config,
      turnContext: this.turnContext,
    });
    this.toolExecutor = new ToolExecutor<TState>({
      repo: config.repo,
      toolsByName: this.toolsByName,
      hooksList: this.hooksList,
      blobStore: config.blobStore,
      isToolAutoApproved: config.isToolAutoApproved,
      resolveToolExecution: config.resolveToolExecution,
      checkToolAvailability: config.checkToolAvailability,
      authorizeTool: config.authorizeTool,
      metaToolNames: config.metaToolNames,
      approvalHandler: config.approvalHandler,
      questionHandler: config.questionHandler,
      persistApproval: config.persistApproval,
      approvalTimeoutMs: config.approvalTimeoutMs,
      defaultToolTimeoutMs: config.defaultToolTimeoutMs,
      defaultMaxToolOutputChars: config.defaultMaxToolOutputChars,
      maxConcurrentTools: config.maxConcurrentTools,
      taskManager: config.taskManager,
      defaultWakeSelection: config.defaultWakeSelection,
      contextPolicy: config.toolContextPolicy,
    });
  }

  private createRunContext(
    params: RunState<TState>['params'],
    runId: string,
    initialUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 },
    initialBudgetSpent = initialUsage.inputTokens + initialUsage.outputTokens,
    elapsedRunMs = 0
  ): { state: RunState<TState>; cleanup: () => void } {
    const maxTurns = this.config.maxTurns ?? Infinity;
    const maxTotalTokens = this.config.maxTotalTokens ?? DEFAULT_MAX_TOTAL_TOKENS;
    const maxRunDurationMs = this.config.maxRunDurationMs ?? DEFAULT_MAX_RUN_DURATION_MS;
    const totalUsage: TokenUsage = { ...initialUsage };
    const progress: RunProgress = {
      overflowRecoveryAttempted: false,
      outputContinuations: 0,
      truncatedToolRecoveries: 0,
      loopDetector: new LoopDetector(this.config.loopGuard),
      taskNotifications: new Map(),
      taskNotificationAcks: new Set(),
      budgetSpent: initialBudgetSpent,
    };

    const clock = new RunClock(maxRunDurationMs, elapsedRunMs, params.onWaitingForUser);
    const runTimeoutSignal = clock.signal;
    const { signal: runSignal, cleanup: cleanupRunSignal } = combineAbortSignals([params.signal, runTimeoutSignal]);

    const publish = async (
      event: AgentEvent<TState>,
      committed?: AgentEventEnvelope<TState>,
      afterPublish?: () => void
    ) => {
      const published = this.config.publishEvent?.(event, committed);
      if (published) {
        await published;
      }
      this.events.emit(event);
      afterPublish?.();
    };
    const emit: RunState<TState>['emit'] = async (event, afterPublish) => {
      const committed = isEphemeralEvent(event)
        ? undefined
        : await this.config.repo.appendRunEventWithSessionEvent(params.sessionId, runId, event);
      return publish(event, committed, afterPublish);
    };

    const recordCall = createRunCallRecorder({
      sessionId: params.sessionId,
      totalUsage,
      progress,
      emit,
    });
    const remainingTokens = () => (maxTotalTokens > 0 ? Math.max(0, maxTotalTokens - progress.budgetSpent) : undefined);

    const commitMessage: RunState<TState>['commitMessage'] = async (msg, afterCommit) => {
      const committed = await this.config.repo.commitMessageWithEvent(msg);
      afterCommit?.();
      await this.publishCommittedMessages([committed]);
      return committed.message;
    };

    // 外层 catch 也可能进入 fail。首次写入即使被拒绝，也要把原错误交给调用方，不能再写另一种终态。
    let settlement: Promise<RunResult> | undefined;
    const settle = async (status: 'completed' | 'cancelled' | 'failed', error?: AgentError): Promise<RunResult> => {
      const outcome = { runId, status, totalUsage, error, activeDurationMs: clock.elapsedMs };
      await settleRun(this.config.repo, params.sessionId, outcome, publish);
      return { runId, status };
    };
    const finish: RunState<TState>['finish'] = (status) => {
      settlement ??= settle(status);
      return settlement;
    };
    const wasCancelled = () => {
      if (params.signal?.aborted) {
        return true;
      }
      if (runTimeoutSignal?.aborted) {
        throw new RuntimeFailure('RUN_TIMEOUT', `Run exceeded maximum duration (${maxRunDurationMs} ms)`);
      }
      return false;
    };

    const fail = async (err: unknown): Promise<RunResult> => {
      if (settlement) {
        return settlement;
      }
      const cancelled = params.signal?.aborted && !(err instanceof RuntimeFailure);
      const timedOut = runTimeoutSignal?.aborted && !(err instanceof RuntimeFailure);
      if (state.pendingToolCalls.length) {
        await this.repairOrphanToolCalls(state);
      }
      if (cancelled) {
        return finish('cancelled');
      }
      if (timedOut) {
        err = new RuntimeFailure('RUN_TIMEOUT', `Run exceeded ${maxRunDurationMs}ms`);
      }
      const errorObj: AgentError =
        err instanceof RuntimeFailure
          ? {
              code: err.code,
              message: err.message,
              retryable: err.retryable,
              ...(err.reason && { reason: err.reason }),
            }
          : {
              code: 'RUN_FAILED',
              message: err instanceof Error ? err.message : String(err),
              retryable: false,
            };
      settlement ??= settle('failed', errorObj);
      return settlement;
    };

    const state: RunState<TState> = {
      params,
      runId,
      emit,
      commitMessage,
      recordCall,
      remainingTokens,
      runSignal,
      clock,
      maxTotalTokens,
      maxTurns,
      progress,
      finish,
      fail,
      wasCancelled,
      pendingToolCalls: [],
    };
    return {
      state,
      cleanup: () => {
        cleanupRunSignal();
        clock.cleanup();
      },
    };
  }

  private async publishCommittedMessages(committed: CommittedMessageBatch<TState>): Promise<void> {
    for (const envelope of committed) {
      const event = { type: 'message_committed' as const, message: envelope.message };
      try {
        await this.config.publishEvent?.(event, envelope);
      } catch (error) {
        throw new RuntimeFailure('RUN_FAILED', error instanceof Error ? error.message : String(error));
      }
      this.events.emit(event);
    }
  }

  private async settleAnswer(
    state: RunState<TState>,
    turnIndex: number,
    turnUsage: TokenUsage,
    assistantBlocks: ContentBlock[]
  ): Promise<TurnOutcome> {
    const { runId, params, progress, wasCancelled } = state;
    await state.emit({ type: 'turn_finished', runId, turnIndex, usage: turnUsage });
    if (wasCancelled()) {
      return { kind: 'finish', result: await state.finish('cancelled') };
    }
    if (
      turnIndex + 1 < state.maxTurns &&
      (this.config.hasPendingSteering?.() ||
        (await this.config.readTaskNotifications?.('wake'))?.some(
          ({ taskId }) => !progress.taskNotifications.has(taskId)
        ))
    ) {
      return { kind: 'continue', consumeReferences: true };
    }
    if (params.outputSchema) {
      const finalText = assistantBlocks
        .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
        .map((block) => block.text)
        .join('');
      const check = validateStructuredOutputText(finalText, params.outputSchema);
      if (!check.ok) {
        throw new RuntimeFailure('STRUCTURED_OUTPUT_INVALID', check.error, false);
      }
    }
    return { kind: 'finish', result: await state.finish('completed') };
  }

  /**
   * 执行一次完整运行：用户输入 -> 多轮“模型调用 + 工具执行”，直到模型不再调用工具、
   * 或触发取消、超时、预算等终止条件。
   * 运行失败返回 failed。终态写入失败会拒绝调用，写入后的通知故障只记录诊断。
   */
  async run(params: {
    sessionId: string;
    userInput?: string;
    context?: string;
    references?: ReferenceData[];
    attachments?: ImageAttachment[];
    existingUserMessageId?: string;
    /** 调用方可指定 runId；未指定时自动生成 UUID。 */
    runId?: string;
    reasoningEffort?: 'off' | 'low' | 'medium' | 'high';
    outputSchema?: StructuredOutputSchema;
    signal?: AbortSignal;
    onWaitingForUser?: (waiting: boolean) => void;
  }): Promise<RunResult> {
    this.validateRunSchema(params.outputSchema);
    const runId = params.runId ?? randomUUID();
    const { state, cleanup } = this.createRunContext(params, runId);

    try {
      try {
        const triggerMessageId =
          params.existingUserMessageId ?? (params.userInput !== undefined ? randomUUID() : undefined);
        // 同步检查点先裁决。即使随后取消，也先为已发生的错误登记运行并写入失败终态。
        const created = this.config.repo.createRun(params.sessionId, runId, triggerMessageId);
        let pause: Promise<void> | undefined;
        try {
          if (!state.runSignal.aborted) {
            pause = this.config.ioCheckpoint?.();
          }
        } catch (error) {
          await created;
          return await state.fail(
            new RuntimeFailure('RUN_FAILED', error instanceof Error ? error.message : String(error))
          );
        }
        await created;
        // 首个检查点须在 await created 前取得，才能把同步检查异常登记成运行失败。
        while (pause) {
          await pause;
          pause = state.runSignal.aborted ? undefined : this.config.ioCheckpoint?.();
        }
        await state.emit({ type: 'run_started', sessionId: params.sessionId, runId, timestamp: Date.now() });
        if (params.existingUserMessageId) {
          await this.requireRetryTarget(params.sessionId, params.existingUserMessageId);
        } else if (params.userInput !== undefined) {
          await this.turnContext.commitInitialUserInput(
            state,
            triggerMessageId!,
            params.userInput,
            params.attachments,
            params.references
          );
        }
      } catch (error) {
        return state.fail(error);
      }
      // 首轮启动资料已在用户输入提交点一次性消费；任务唤醒或审批恢复的首轮都不是新用户输入，不额外消费。
      return await this.runTurnsFrom(state, 0, false);
    } finally {
      cleanup();
    }
  }

  private validateRunSchema(schema: StructuredOutputSchema | undefined): void {
    if (schema === undefined) {
      return;
    }
    const schemaError = validateOutputSchemaDefinition(schema);
    if (schemaError) {
      throw new RuntimeFailure('INVALID_OUTPUT_SCHEMA', schemaError, false);
    }
  }

  private async requireRetryTarget(sessionId: string, messageId: string): Promise<void> {
    const branch = await this.config.repo.getActiveBranchMessages(sessionId);
    if (!branch.some((message) => message.id === messageId && isUserInputMessage(message))) {
      throw new RuntimeFailure('INVALID_RETRY_TARGET', `Target user message ${messageId} not on active branch`, false);
    }
  }

  /**
   * 跨重启恢复持久待审批运行：复用已落盘的 assistant 消息与前置工具结果，
   * 对当前已决定的 toolCallId 执行（批准）或注入纠偏反馈（拒绝），再继续后续轮次。
   */
  async resumeFromApproval(params: {
    sessionId: string;
    runId: string;
    assistantMessageId: string;
    turnIndex: number;
    approval: RecoveredApproval;
    priorUsage: TokenUsage;
    /** 重启前已消耗的运行预算（含未报告调用的估算）；缺省时退回已报告用量。 */
    priorBudgetSpent?: number;
    elapsedRunMs?: number;
    completedToolResults?: Array<Extract<ContentBlock, { type: 'tool_result' }>>;
    context?: string;
    reasoningEffort?: 'off' | 'low' | 'medium' | 'high';
    outputSchema?: StructuredOutputSchema;
    signal?: AbortSignal;
  }): Promise<RunResult> {
    const { state, cleanup } = this.createRunContext(
      {
        sessionId: params.sessionId,
        context: params.context,
        reasoningEffort: params.reasoningEffort,
        outputSchema: params.outputSchema,
        signal: params.signal,
      },
      params.runId,
      params.priorUsage,
      params.priorBudgetSpent,
      params.elapsedRunMs
    );

    try {
      const branch = await this.config.repo.getActiveBranchMessages(params.sessionId);
      const assistantMsg = branch.at(-1);
      if (!assistantMsg || assistantMsg.id !== params.assistantMessageId || assistantMsg.role !== 'assistant') {
        return state.fail(
          new RuntimeFailure(
            'APPROVAL_RESUME_MISMATCH',
            `待恢复的助手消息 ${params.assistantMessageId} 不再位于当前激活叶子，无法继续审批运行`,
            false
          )
        );
      }
      const toolCalls = assistantMsg.content.filter((block): block is ToolCallBlock => block.type === 'tool_call');
      if (toolCalls.filter((tc) => tc.id === params.approval.toolCallId).length !== 1) {
        return state.fail(
          new RuntimeFailure(
            'APPROVAL_RESUME_MISMATCH',
            `助手消息 ${params.assistantMessageId} 中无法唯一定位待审批调用 ${params.approval.toolCallId}`,
            false
          )
        );
      }
      state.pendingToolCalls = toolCalls;
      const preResolved = new Map((params.completedToolResults ?? []).map((result) => [result.toolCallId, result]));

      const firstOutcome = await this.executeToolPhase(
        state,
        params.turnIndex,
        assistantMsg.id,
        assistantMsg.usage ?? { inputTokens: 0, outputTokens: 0 },
        (await this.turnContext.resolveTurnTarget(state, params.turnIndex)).imageInput !== false,
        preResolved,
        params.approval
      );
      if (firstOutcome.kind === 'finish') {
        return firstOutcome.result;
      }
      return await this.runTurnsFrom(state, params.turnIndex + 1, firstOutcome.consumeReferences);
    } catch (error) {
      return state.fail(error);
    } finally {
      cleanup();
    }
  }

  /** 连续推进后续轮次；起始轮与资料消费决定由新输入或审批续跑入口显式给出。 */
  private async runTurnsFrom(
    state: RunState<TState>,
    firstTurnIndex: number,
    firstConsumesReferences: boolean
  ): Promise<RunResult> {
    let consumeReferences = firstConsumesReferences;
    for (let turnIndex = firstTurnIndex; ; turnIndex++) {
      const outcome = await this.runOneTurn(state, turnIndex, consumeReferences);
      if (outcome.kind === 'finish') {
        return outcome.result;
      }
      consumeReferences = outcome.consumeReferences;
    }
  }

  /**
   * 执行单轮：消费插话 -> 读取仓库 -> 流式调用（含重试/溢出恢复/备用模型）-> 提交 assistant 消息 ->
   * 有工具调用则执行工具并提交结果。返回 continue 表示进入下一轮，finish 表示运行结束。
   * 需要跨轮保留的字段写入 RunState.progress，其余为本轮局部变量。
   */
  private async runOneTurn(
    state: RunState<TState>,
    turnIndex: number,
    consumeReferences: boolean
  ): Promise<TurnOutcome> {
    const { params, runId, runSignal, progress, wasCancelled } = state;

    try {
      await yieldToIo(this.config.ioCheckpoint, runSignal);
      if (turnIndex > 0 && !runSignal.aborted) {
        await this.config.waitBeforeNextTurn?.(runSignal, (waiting) => state.clock.setWaiting(waiting));
      }
      if (wasCancelled()) {
        return { kind: 'finish', result: await state.finish('cancelled') };
      }

      await this.turnContext.consumeTurnSteeringAndReferences(state, turnIndex, consumeReferences);
      await state.emit({ type: 'turn_started', runId, turnIndex });

      const { turn, initialTarget } = await this.turnContext.beginTurn(state, turnIndex);
      const streamResult = await this.modelInvoker.streamTurnWithFallback(turn, initialTarget);
      await yieldToIo(this.config.ioCheckpoint, runSignal);
      const { modelRequest, outputLimitedByTotalBudget } = turn;
      const { assistantBlocks, turnUsage, stopReason } = streamResult;
      progress.nextTurnNotice = undefined;

      for (const hook of this.hooksList) {
        if (!hook.afterModelResponse) {
          continue;
        }
        await hook.afterModelResponse({
          sessionId: params.sessionId,
          runId,
          turnIndex,
          getState: async () => this.config.repo.getDomainState(params.sessionId),
          signal: runSignal,
          assistantBlocks,
          turnUsage,
          stopReason,
        });
      }

      const assistantMessage = await this.modelInvoker.commitAssistantResponse(
        turn,
        streamResult,
        progress.fallbackInUse ?? initialTarget
      );
      const disposition = this.decideTurn(state, streamResult, modelRequest.maxTokens, outputLimitedByTotalBudget);
      if (disposition.kind === 'fail') {
        throw disposition.error;
      }
      return await this.applyTurnDisposition(turn, disposition, assistantMessage, initialTarget, streamResult);
    } catch (error) {
      if (error instanceof RunSuspendedForApprovalError) {
        return { kind: 'finish', result: { runId, status: 'waiting_approval' } };
      }
      // 在本轮交还控制权之前结算，避免稍后排队的插话或取消抢在失败事件之前。
      return { kind: 'finish', result: await state.fail(error) };
    }
  }

  private async applyTurnDisposition(
    turn: TurnContext<TState>,
    disposition: Exclude<ReturnType<typeof decideTurnDisposition>, { kind: 'fail' }>,
    assistantMessage: InternalMessage | undefined,
    initialTarget: ResolvedModelTarget,
    { turnUsage, assistantBlocks }: TurnStreamResult
  ): Promise<TurnOutcome> {
    const { run: state, turnIndex } = turn;
    const { progress, maxTurns } = state;
    if (disposition.kind !== 'execute-tools') {
      progress.loopDetector.observe([]);
    }
    if (disposition.kind === 'recover-truncated-tools' || disposition.kind === 'continue-output') {
      await this.modelInvoker.applyTruncationRecovery(turn, disposition.kind, turnUsage, (runState, content) =>
        this.commitToolResults(runState, content)
      );
      if (turnIndex + 1 >= maxTurns) {
        throw new RuntimeFailure('MAX_TURNS_EXCEEDED', `Exceeded maxTurns (${maxTurns})`, false);
      }
      return { kind: 'continue', consumeReferences: false };
    }
    progress.outputContinuations = 0;
    await this.turnContext.settleTaskNotifications(turn);

    // 没有工具调用：检查是否有未消费的运行中插话，若有且未达轮次上限则继续下一轮响应插话；否则结束运行。
    if (disposition.kind === 'settle-answer') {
      return await this.settleAnswer(state, turnIndex, turnUsage, assistantBlocks);
    }

    // 工具阶段使用 runSignal（包含运行超时），因此超时同样会中止尚未开始的工具。
    if (!assistantMessage) {
      throw new Error('Tool calls require a committed assistant message');
    }
    const imageInput = (progress.fallbackInUse ?? initialTarget).imageInput !== false;
    return await this.executeToolPhase(state, turnIndex, assistantMessage.id, turnUsage, imageInput);
  }

  private decideTurn(
    state: RunState<TState>,
    streamResult: TurnStreamResult,
    maxTokens: number | undefined,
    outputLimitedByTotalBudget: boolean
  ) {
    const { runSignal, progress, maxTotalTokens } = state;
    return decideTurnDisposition(streamResult, {
      aborted: runSignal.aborted,
      hasToolCalls: state.pendingToolCalls.length > 0,
      budgetSpent: progress.budgetSpent,
      maxTotalTokens,
      maxTokens,
      outputLimitedByBudget: outputLimitedByTotalBudget || !!streamResult.outputLimitedByBudget,
      continuationsLeft: (this.config.contextPolicy?.maxOutputContinuations ?? 2) - progress.outputContinuations,
      truncatedToolRecoveriesLeft: (this.config.maxTruncatedToolRecoveries ?? 1) - progress.truncatedToolRecoveries,
    });
  }

  /** 执行单轮工具阶段并提交 tool 消息、治理事实与循环检测，供常规轮次和重启审批续跑共用。 */
  private async executeToolPhase(
    state: RunState<TState>,
    turnIndex: number,
    assistantMessageId: string,
    turnUsage: TokenUsage,
    imageInput: boolean,
    preResolvedResults?: ReadonlyMap<string, Extract<ContentBlock, { type: 'tool_result' }>>,
    recoveredApproval?: RecoveredApproval
  ): Promise<TurnOutcome> {
    const { params, runId, runSignal, maxTurns, progress, wasCancelled } = state;
    try {
      let observations: ToolObservation[] = [];
      const toolResults = await this.toolExecutor.executeToolCalls(
        {
          sessionId: params.sessionId,
          runId,
          turnIndex,
          assistantMessageId,
          imageInput,
          toolCalls: state.pendingToolCalls,
          clock: state.clock,
          preResolvedResults,
          recoveredApproval,
          signal: runSignal,
          emit: state.emit,
          recordExecutionIntent: (intent) =>
            this.config.repo.recordToolExecutionIntent({
              ...intent,
              sessionId: params.sessionId,
              runId,
              assistantMessageId,
            }),
        },
        (tools) => {
          observations = tools;
        }
      );

      await yieldToIo(this.config.ioCheckpoint, runSignal);
      const toolResultMsg = await this.commitToolResults(state, toolResults);
      try {
        await this.config.onGovernanceCommitted?.({ sessionId: params.sessionId, runId, message: toolResultMsg });
      } catch (govErr) {
        throw new RuntimeFailure(
          'GOVERNANCE_EVENT_FAILED',
          `治理事实发布失败（工具消息已提交，模式状态以消息树为准）：${govErr instanceof Error ? govErr.message : String(govErr)}`,
          false
        );
      }
      // 在 turn_finished 的同一发布栈中裁决终态，排队的中止不能覆盖已确定的失败。
      let terminal: Promise<RunResult> | undefined;
      await state.emit({ type: 'turn_finished', runId, turnIndex, usage: turnUsage }, () => {
        if (wasCancelled()) {
          terminal = state.finish('cancelled');
          return;
        }
        const decision = progress.loopDetector.observe(observations);
        if (decision?.stop) {
          terminal = state.fail(new RuntimeFailure(decision.code, decision.message));
        } else if (turnIndex + 1 >= maxTurns) {
          terminal = state.fail(new RuntimeFailure('MAX_TURNS_EXCEEDED', `Exceeded maxTurns (${maxTurns})`));
        } else if (decision) {
          progress.nextTurnNotice = { kind: 'loop-guard', text: `[系统提示] ${decision.message}` };
        }
      });
      return terminal ? { kind: 'finish', result: await terminal } : { kind: 'continue', consumeReferences: true };
    } catch (error) {
      if (error instanceof RunSuspendedForApprovalError) {
        return { kind: 'finish', result: { runId, status: 'waiting_approval' } };
      }
      return { kind: 'finish', result: await state.fail(error) };
    }
  }

  private async commitToolResults(state: RunState<TState>, content: ContentBlock[]): Promise<InternalMessage> {
    return await state.commitMessage(
      {
        id: randomUUID(),
        sessionId: state.params.sessionId,
        runId: state.runId,
        role: 'tool',
        content,
        createdAt: Date.now(),
      },
      () => {
        // 先清空待闭合列表，后广播；广播失败也不能再写一份结果。
        state.pendingToolCalls = [];
      }
    );
  }

  /**
   * 异常收尾：为已提交 assistant 消息、但 tool 结果尚未写入的 tool_call 补写 synthetic 错误结果，
   * 保持 tool_call / tool_result 配对。补写本身失败只记录日志，不掩盖原始错误。
   */
  private async repairOrphanToolCalls(state: RunState<TState>): Promise<void> {
    if (!state.pendingToolCalls.length) {
      return;
    }
    try {
      await this.commitToolResults(state, state.pendingToolCalls.map(abandonedToolResult));
    } catch (repairErr) {
      console.error('[AgentRuntime] Failed to close orphan tool_calls:', repairErr);
    }
  }
}
