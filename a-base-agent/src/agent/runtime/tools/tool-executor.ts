/** 运行时工具调度与执行器：预处理（校验/拦截/代理解析）、按批并发或串行调度、审批/钩子/超时/截断/媒体外部化。 */
import type {
  AgentEvent,
  AgentHookContext,
  AgentRuntimeHooks,
  ModelSelection,
  SessionApprovalMode,
  ToolCallBlock,
  ToolContext,
  ToolDefinition,
  ToolExecutionOutput,
  ToolExecutionResolution,
  UserQuestion,
} from '#agent/protocol/types.ts';
import type { BlobStore } from '#agent/storage/blob-store.ts';
import type { RunClock } from '#agent/runtime/guards/run-clock.ts';
import { externalizeToolResultParts } from '#agent/runtime/context/message-media.ts';
import { isDeepStrictEqual } from 'node:util';
import type { ToolExecutionIntent, ToolStateRepository } from '#agent/storage/session-repository.ts';

import type { ToolObservation } from '#agent/runtime/guards/loop-detector.ts';
import { readGovernanceDelta } from '#agent/core/governance-output.ts';
import { cancelledToolResult } from '#agent/core/tool-results.ts';
import { BackgroundTaskManager } from '#agent/runtime/tasks/background-tasks.ts';
import {
  combineAbortSignals,
  createTimeoutSignal,
  DEFAULT_MAX_CONCURRENT_TOOLS,
  DEFAULT_MAX_TOOL_OUTPUT_CHARS,
  DEFAULT_TOOL_TIMEOUT_MS,
  truncateToolOutput,
  waitWithAbort,
} from '#agent/runtime/guards/resilience.ts';
import { createStreamWatchdog } from '#agent/runtime/guards/stream-watchdog.ts';

/** 内部哨兵错误：优雅停机且保留持久待审批状态时抛出，通知运行循环静默退出而不写入终态。 */
export class RunSuspendedForApprovalError extends Error {
  constructor() {
    super('Run suspended while waiting for durable approval');
    this.name = 'RunSuspendedForApprovalError';
  }
}

/** 审批回调返回结果：兼容布尔值，或包含 scope 与拒绝反馈的对象。 */
export type ApprovalOutcome = boolean | { approved: boolean; scope?: 'once' | 'session'; feedback?: string };

/**
 * 工具审批回调。返回 true / { approved: true } 表示批准执行，false / { approved: false, feedback? } 表示拒绝。
 * 超时、取消等非批准结果应由宿主以 false 返回（例如 ApprovalBroker）。
 */
export type ApprovalHandler = (req: {
  runId: string;
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  allowSessionAutoApprove?: boolean;
  /** 在线等待与持久快照共用同一次审批的截止时间。 */
  expiresAt?: number;
  elapsedRunMs?: number;
  /** 持久审批恢复所需的批次上下文（可选）。 */
  assistantMessageId?: string;
  turnIndex?: number;
  completedToolResults?: Array<ToolObservation['result']>;
  signal: AbortSignal;
}) => Promise<ApprovalOutcome>;

export type ToolExecutionResolver<TState> = (req: {
  tc: ToolCallBlock;
  tool: ToolDefinition<any, TState>;
  parsedInput: unknown;
  ctx: ToolContext<TState>;
}) => ToolExecutionResolution<TState> | void;

type ToolAuthorization<TState> =
  | (Pick<ToolExecutionResolution<TState>, 'earlyError' | 'needsApproval' | 'allowSessionAutoApprove'> & {
      forceApproval?: boolean;
      exemptStrictApproval?: boolean;
    })
  | void;

export type ToolAuthorizer<TState> = (
  request: Parameters<ToolExecutionResolver<TState>>[0]
) => ToolAuthorization<TState> | Promise<ToolAuthorization<TState>>;
export interface RecoveredApproval {
  toolCallId: string;
  toolName: string;
  input: unknown;
  decision: Exclude<ApprovalOutcome, boolean>;
  remember?: () => Promise<void>;
}

type ToolResult = ToolObservation['result'];

interface SettledCall {
  kind: 'settled';
  tc: ToolCallBlock;
  result: ToolResult;
}

/** 只解析一次。授权使用的参数、审批展示的参数和实际执行的参数必须相同。 */
interface ResolvedCall<TState> {
  kind: 'resolved';
  tc: ToolCallBlock;
  tool: ToolDefinition<any, TState>;
  parsedInput: unknown;
  effectiveToolName: string;
  resolution: ToolExecutionResolution<TState> | void;
}

interface ExecuteToolCall<TState> extends Omit<ResolvedCall<TState>, 'kind' | 'resolution'> {
  kind: 'execute';
  allowSessionAutoApprove: boolean;
  timeoutMs?: number;
  maxTimeoutMs?: number;
  maxOutputChars?: number;
  needsApproval: boolean;
  concurrencySafe: boolean;
}

type PreparedToolCall<TState> = SettledCall | ExecuteToolCall<TState>;

interface ScheduledCall<TState> {
  call: ResolvedCall<TState> | SettledCall;
  decision: PreparedToolCall<TState>;
  result?: ToolResult;
}

/** 并发任务只占用本批次的槽位。停止派发后仍等待已启动的任务退出。 */
class ToolQueue {
  private readonly running = new Set<Promise<void>>();
  private failure?: { cause: unknown };
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = Math.max(1, limit);
  }

  async waitForSlot(concurrent: boolean) {
    if (!concurrent) {
      await this.drain();
    } else if (this.running.size >= this.limit) {
      await Promise.race(this.running);
    }
    this.throwIfFailed();
  }

  start(task: Promise<void>) {
    const pending = task
      .catch((error) => {
        this.failure ??= { cause: error };
      })
      .finally(() => this.running.delete(pending));
    this.running.add(pending);
  }

  async drain() {
    await Promise.all(this.running);
  }

  throwIfFailed() {
    if (this.failure) {
      throw this.failure.cause;
    }
  }
}

interface ToolBatchContext<TState> {
  clock?: RunClock;
  sessionId: string;
  runId: string;
  turnIndex: number;
  assistantMessageId?: string;
  imageInput?: boolean;
  toolCalls: ToolCallBlock[];
  /** 重启续跑时直接复用的同批前置结果，跳过审批与执行。 */
  preResolvedResults?: ReadonlyMap<string, ToolResult>;
  /** 只有与审批时的工具和实际参数完全一致才可复用。 */
  recoveredApproval?: RecoveredApproval;
  recordExecutionIntent?: (
    intent: Omit<ToolExecutionIntent, 'sessionId' | 'runId' | 'assistantMessageId'>
  ) => void | Promise<void>;
  signal: AbortSignal;
  emit: (e: AgentEvent<TState>) => void | Promise<void>;
}

export interface ToolExecutorDeps<TState> {
  repo: ToolStateRepository<TState>;
  toolsByName: Map<string, ToolDefinition<any, TState>>;
  hooksList: AgentRuntimeHooks<TState>[];
  blobStore?: BlobStore;
  isToolAutoApproved?: (toolName: string) => boolean;
  resolveToolExecution?: ToolExecutionResolver<TState>;
  checkToolAvailability?: (
    tool: ToolDefinition<any, TState>,
    runTools: ReadonlyMap<string, ToolDefinition<any, TState>>,
    context: { sessionId: string; runId: string }
  ) => string | undefined | Promise<string | undefined>;
  authorizeTool?: ToolAuthorizer<TState>;
  metaToolNames?: ReadonlySet<string>;
  approvalHandler?: ApprovalHandler;
  questionHandler?: (
    runId: string,
    toolCallId: string,
    question: UserQuestion,
    timeoutMs: number,
    signal: AbortSignal,
    emit: ToolBatchContext<TState>['emit']
  ) => Promise<string | undefined>;
  persistApproval?: (request: Parameters<ApprovalHandler>[0]) => Promise<void>;
  /** 审批等待时限（毫秒）；正数时在请求形成时生成一次截止时间。 */
  approvalTimeoutMs?: number;
  defaultToolTimeoutMs?: number;
  defaultMaxToolOutputChars?: number;
  maxConcurrentTools?: number;
  taskManager?: BackgroundTaskManager;
  defaultWakeSelection?: ModelSelection;
  contextPolicy?: {
    taskGroupId: string;
    allowStateUpdates: boolean;
    canSpawnTasks: (toolName: string) => boolean;
  };
}

export class ToolExecutor<TState> {
  private readonly deps: ToolExecutorDeps<TState>;
  private readonly taskManager: BackgroundTaskManager;

  constructor(deps: ToolExecutorDeps<TState>) {
    this.deps = deps;
    this.taskManager = deps.taskManager ?? new BackgroundTaskManager();
  }

  /**
   * 执行一轮中的全部工具调用。返回值与 toolCalls 一一对应、顺序一致。
   * 每个调用都必然会得到 tool_result，以满足协议对 tool_call / tool_result 配对的要求。
   */
  async executeToolCalls(
    ctx: ToolBatchContext<TState>,
    observe?: (tools: ToolObservation[]) => void
  ): Promise<ToolResult[]> {
    const initialMode = (await this.deps.repo.getSession(ctx.sessionId))?.approvalMode ?? 'default';
    const calls = await Promise.all(ctx.toolCalls.map((tc) => this.resolveCall(ctx, tc)));
    // 所有调用完成预检后才允许第一个工具启动。
    const batch = await Promise.all(
      calls.map(
        async (call): Promise<ScheduledCall<TState>> => ({
          call,
          decision: call.kind === 'settled' ? call : await this.authorizeCall(ctx, call, initialMode),
        })
      )
    );
    const queue = new ToolQueue(this.deps.maxConcurrentTools ?? DEFAULT_MAX_CONCURRENT_TOOLS);
    try {
      for (const entry of batch) {
        await this.dispatch(ctx, entry, batch, initialMode, queue);
      }
    } finally {
      await queue.drain();
    }
    queue.throwIfFailed();
    const observations = batch.map(({ call, result }) => {
      if (!result) {
        throw new Error(`Tool result missing: ${call.tc.id}`);
      }
      return call.kind === 'settled'
        ? { name: call.tc.name, input: call.tc.input, result }
        : { name: call.effectiveToolName, input: call.parsedInput, result };
    });
    observe?.(observations);
    return observations.map(({ result }) => result);
  }

  /** 等到槽位后读取档位和白名单。档位变化可能把并发读取改为串行审批。 */
  private async dispatch(
    ctx: ToolBatchContext<TState>,
    entry: ScheduledCall<TState>,
    batch: ScheduledCall<TState>[],
    checkedMode: SessionApprovalMode,
    queue: ToolQueue
  ): Promise<void> {
    const { call } = entry;
    if (call.kind === 'settled') {
      entry.result = call.result;
      return;
    }
    let item = entry.decision;
    while (!ctx.signal.aborted) {
      await queue.waitForSlot(item.kind === 'settled' || item.concurrencySafe);
      if (item.kind === 'execute') {
        const reason = await this.deps.checkToolAvailability?.(call.tool, this.deps.toolsByName, ctx);
        if (reason) {
          entry.result = await this.finishEarly(ctx, call.tc, call.effectiveToolName, reason);
          return;
        }
      }
      const session = await this.deps.repo.getSession(ctx.sessionId);
      queue.throwIfFailed();
      const current = session?.approvalMode ?? 'default';
      if (current !== checkedMode) {
        checkedMode = current;
        item = await this.authorizeCall(ctx, call, current);
        continue;
      }
      if (item.kind === 'settled') {
        entry.result = item.result;
        return;
      }
      item = this.applySessionApproval(item, session?.autoApprovedTools);
      // 从读取策略到发出 tool_started 之间不要再让出执行权。
      if (item.concurrencySafe) {
        queue.start(
          this.runSingleTool(ctx, item).then((result) => {
            entry.result = result;
          })
        );
      } else {
        const completed = item.needsApproval ? batch.flatMap((prior) => (prior.result ? [prior.result] : [])) : [];
        entry.result = await this.runSingleTool(ctx, item, completed);
      }
      return;
    }
    entry.result = cancelledToolResult(call.tc);
  }

  private applySessionApproval(item: ExecuteToolCall<TState>, approved?: readonly string[]): ExecuteToolCall<TState> {
    if (
      item.needsApproval &&
      item.allowSessionAutoApprove &&
      (this.deps.isToolAutoApproved?.(item.effectiveToolName) || approved?.includes(item.effectiveToolName))
    ) {
      return { ...item, needsApproval: false };
    }
    return item;
  }

  private async resolveCall(
    ctx: ToolBatchContext<TState>,
    tc: ToolCallBlock
  ): Promise<ResolvedCall<TState> | SettledCall> {
    const reused = ctx.preResolvedResults?.get(tc.id);
    if (reused) {
      return this.settledCall(tc, reused);
    }
    const tool = this.deps.toolsByName.get(tc.name);
    if (!tool) {
      return this.rejectedCall(tc, `Unknown tool: ${tc.name}`);
    }

    const unavailable = await this.deps.checkToolAvailability?.(tool, this.deps.toolsByName, ctx);
    if (unavailable) {
      return this.rejectedCall(tc, unavailable);
    }
    if (tc.inputParseError) {
      return this.rejectedCall(
        tc,
        `Invalid arguments for tool "${tc.name}": ${tc.inputParseError}. Return a JSON object matching the tool schema.`
      );
    }
    const parsed = tool.inputSchema.safeParse(tc.input);
    if (!parsed.success) {
      return this.rejectedCall(tc, `Invalid arguments: ${parsed.error.message}`);
    }

    const probeCtx = await this.createToolContext(ctx, ctx.signal, { toolCallId: tc.id, toolName: tc.name }, 'prepare');
    let resolution = this.deps.resolveToolExecution?.({ tc, tool, parsedInput: parsed.data, ctx: probeCtx });
    // 宿主预阻断优先；代理自身负责解析目标，宿主仍可覆写执行策略。
    if (!resolution?.earlyError && tool.resolveExecution) {
      resolution = { ...(await tool.resolveExecution(parsed.data, probeCtx)), ...resolution };
    }
    if (resolution?.earlyError) {
      return this.rejectedCall(tc, resolution.earlyError);
    }

    return this.resolveEffectiveCall(ctx, tc, tool, parsed.data, resolution);
  }

  private async resolveEffectiveCall(
    ctx: ToolBatchContext<TState>,
    tc: ToolCallBlock,
    tool: ResolvedCall<TState>['tool'],
    parsedInput: unknown,
    resolution: ResolvedCall<TState>['resolution']
  ): Promise<ResolvedCall<TState> | SettledCall> {
    const effectiveTool = resolution?.effectiveTool ?? tool;
    if (effectiveTool !== tool) {
      const unavailable = await this.deps.checkToolAvailability?.(effectiveTool, this.deps.toolsByName, ctx);
      if (unavailable) {
        return this.rejectedCall(tc, unavailable);
      }
    }
    const effectiveToolName = resolution?.effectiveToolName ?? effectiveTool.name;
    let input = resolution?.effectiveInput !== undefined ? resolution.effectiveInput : parsedInput;
    if (this.deps.hooksList.some((hook) => hook.beforeToolExecute)) {
      const gated = await this.runBeforeHooks(ctx, tc, effectiveToolName, input);
      if ('blocked' in gated) {
        return this.settledCall(tc, gated.blocked);
      }
      if (ctx.signal.aborted) {
        return this.settledCall(tc, cancelledToolResult(tc));
      }
      input = gated.input;
    }
    return { kind: 'resolved', tc, tool: effectiveTool, effectiveToolName, parsedInput: input, resolution };
  }

  private async approvalPolicy(
    call: ResolvedCall<TState>,
    approvalMode: SessionApprovalMode,
    auth: ToolAuthorization<TState>,
    isMetaTool: boolean,
    effectiveProbeCtx: ToolContext<TState>
  ) {
    const { tool: effectiveTool, resolution } = call;
    const strict =
      approvalMode === 'always_ask' && !auth?.exemptStrictApproval && !(isMetaTool && effectiveTool.readOnly === true);
    const toolAllowsAutoApprove = effectiveTool.allowSessionAutoApprove !== false;
    const forceApproval = auth?.forceApproval === true;
    let needsApproval = forceApproval || strict;
    if (!needsApproval && approvalMode !== 'auto_allow') {
      needsApproval = await this.requiresApproval(call, auth, effectiveProbeCtx);
    }
    return {
      needsApproval,
      allowSessionAutoApprove:
        !forceApproval &&
        !strict &&
        toolAllowsAutoApprove &&
        auth?.allowSessionAutoApprove !== false &&
        resolution?.allowSessionAutoApprove !== false,
    };
  }

  private async requiresApproval(
    call: ResolvedCall<TState>,
    auth: ToolAuthorization<TState>,
    effectiveProbeCtx: ToolContext<TState>
  ) {
    const { tool: effectiveTool, parsedInput: effectiveInput, resolution } = call;
    return (
      auth?.needsApproval === true ||
      (resolution?.needsApproval ??
        auth?.needsApproval ??
        (typeof effectiveTool.requiresApproval === 'function'
          ? await effectiveTool.requiresApproval(effectiveInput, effectiveProbeCtx)
          : Boolean(effectiveTool.requiresApproval)))
    );
  }

  private async authorizeCall(
    ctx: ToolBatchContext<TState>,
    call: ResolvedCall<TState>,
    approvalMode: SessionApprovalMode
  ): Promise<PreparedToolCall<TState>> {
    const { tc, tool: effectiveTool, effectiveToolName, parsedInput: effectiveInput, resolution } = call;
    const effectiveProbeCtx = await this.createToolContext(
      ctx,
      ctx.signal,
      { toolCallId: tc.id, toolName: effectiveToolName },
      'prepare'
    );
    const isMetaTool = this.deps.metaToolNames?.has(effectiveTool.name) === true;
    if (
      effectiveTool.readOnly !== true &&
      !isMetaTool &&
      (approvalMode === 'read_only' || this.deps.contextPolicy?.allowStateUpdates === false)
    ) {
      return this.rejectedCall(tc, `当前会话只读，禁止执行非只读工具 "${effectiveToolName}"。`);
    }
    const auth = await this.deps.authorizeTool?.({
      tc: { ...tc, name: effectiveTool.name },
      tool: effectiveTool,
      parsedInput: effectiveInput,
      ctx: effectiveProbeCtx,
    });
    if (auth?.earlyError) {
      return this.rejectedCall(tc, auth.earlyError);
    }

    const { needsApproval, allowSessionAutoApprove } = await this.approvalPolicy(
      call,
      approvalMode,
      auth,
      isMetaTool,
      effectiveProbeCtx
    );

    return {
      kind: 'execute',
      tc,
      tool: effectiveTool,
      parsedInput: effectiveInput,
      effectiveToolName,
      allowSessionAutoApprove,
      timeoutMs: resolution?.timeoutMs ?? effectiveTool.timeoutMs,
      maxTimeoutMs: resolution?.maxTimeoutMs ?? effectiveTool.maxTimeoutMs,
      maxOutputChars: resolution?.maxOutputChars ?? effectiveTool.maxOutputChars,
      needsApproval,
      // 调度覆写也不能把写工具或需审批工具提升为并发执行。
      concurrencySafe:
        effectiveTool.readOnly === true &&
        !effectiveTool.userInput &&
        effectiveTool.concurrencySafe === true &&
        !needsApproval &&
        resolution?.concurrencySafe !== false,
    };
  }

  /** 结果已确定的调用：不进入执行调度。 */
  private settledCall(tc: ToolCallBlock, result: ToolResult): SettledCall {
    return { kind: 'settled', tc, result };
  }

  /** 不进入执行的调用：不需要审批，也不能并入并发批次。 */
  private rejectedCall(tc: ToolCallBlock, message: string): SettledCall {
    return this.settledCall(tc, {
      type: 'tool_result',
      toolCallId: tc.id,
      toolName: tc.name,
      isError: true,
      content: [{ type: 'text', text: message }],
    });
  }

  /** 构造传给工具的上下文。updateState 先写入仓库，再广播 state_updated；emitProgress 发出流式进度。 */
  private async createToolContext(
    ctx: Pick<ToolBatchContext<TState>, 'sessionId' | 'runId' | 'turnIndex' | 'emit' | 'imageInput'>,
    signal: AbortSignal,
    meta: { toolCallId: string; toolName: string; readOnly?: boolean },
    phase: 'prepare' | 'execute' = 'execute',
    onProgress?: () => void
  ): Promise<ToolContext<TState>> {
    const policy = this.deps.contextPolicy;
    const tasks = this.taskManager.createToolContext({
      sessionId: ctx.sessionId,
      groupId: policy?.taskGroupId ?? ctx.sessionId,
      originMessageId: (await this.deps.repo.getSession(ctx.sessionId))?.activeLeafId,
      runId: ctx.runId,
      toolCallId: meta.toolCallId,
      toolName: meta.toolName,
      defaultWakeSelection: this.deps.defaultWakeSelection,
      signal,
    });
    return {
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      toolCallId: meta.toolCallId,
      toolName: meta.toolName,
      turnIndex: ctx.turnIndex,
      imageInput: ctx.imageInput,
      signal,
      getState: async () => this.deps.repo.getDomainState(ctx.sessionId),
      updateState: async (updater: (prev: TState) => TState) => {
        signal.throwIfAborted();
        if (phase === 'prepare') {
          throw new Error('Tool preparation cannot update session state');
        }
        if (meta.readOnly === true || policy?.allowStateUpdates === false) {
          throw new Error('This tool cannot update session state');
        }
        const next = updater(await this.deps.repo.getDomainState(ctx.sessionId));
        signal.throwIfAborted();
        await this.deps.repo.setDomainState(ctx.sessionId, next);
        await ctx.emit({ type: 'state_updated', sessionId: ctx.sessionId, state: next });
      },
      emitProgress: (message: string, data?: Record<string, unknown>) => {
        if (signal.aborted) {
          return;
        }
        onProgress?.();
        ctx.emit({
          type: 'tool_progress',
          runId: ctx.runId,
          toolCallId: meta.toolCallId,
          toolName: meta.toolName,
          message,
          ...(data ? { data } : {}),
        });
      },
      tasks:
        phase === 'prepare'
          ? {
              ...tasks,
              spawn: () => {
                throw new Error('Tool preparation cannot start background tasks');
              },
              cancel: () => {
                throw new Error('Tool preparation cannot cancel background tasks');
              },
            }
          : policy && !policy.canSpawnTasks(meta.toolName)
            ? {
                ...tasks,
                spawn: () => {
                  throw new Error('This tool cannot start background tasks');
                },
              }
            : tasks,
    };
  }

  private async runSingleTool(
    ctx: ToolBatchContext<TState>,
    item: ExecuteToolCall<TState>,
    completedResults: ToolResult[] = []
  ): Promise<ToolResult> {
    const { tc, tool, needsApproval, effectiveToolName } = item;
    if (ctx.signal.aborted) {
      return cancelledToolResult(tc);
    }
    const restored = ctx.recoveredApproval;
    if (restored && restored.toolCallId === tc.id) {
      const denial = this.restoredApprovalDenial(ctx, item, restored);
      if (denial) {
        return denial;
      }
      if (item.allowSessionAutoApprove) {
        await restored.remember?.();
      }
    } else if (needsApproval) {
      await ctx.recordExecutionIntent?.({
        toolCallId: tc.id,
        toolName: effectiveToolName,
        readOnly: tool.readOnly === true,
        status: 'pending_approval',
      });
      const request = () => this.requestApproval(ctx, item, completedResults);
      const denied = await (ctx.clock ? ctx.clock.waitForUser(request) : request());
      if (denied) {
        return denied;
      }
    }

    return this.executeApprovedTool(ctx, item, needsApproval || restored?.toolCallId === tc.id);
  }

  private async executeApprovedTool(
    ctx: ToolBatchContext<TState>,
    item: ExecuteToolCall<TState>,
    afterApproval: boolean
  ): Promise<ToolResult> {
    const { tc, tool, effectiveToolName, parsedInput } = item;
    // 等待期间可能已收紧为只读。明确批准只能满足询问，不能越过新的写入限制。
    if (afterApproval && tool.readOnly !== true && !this.deps.metaToolNames?.has(tool.name)) {
      const mode = (await this.deps.repo.getSession(ctx.sessionId))?.approvalMode;
      if (mode === 'read_only') {
        return this.finishEarly(
          ctx,
          tc,
          effectiveToolName,
          `当前会话只读，禁止执行非只读工具 "${effectiveToolName}"。`
        );
      }
    }

    if (ctx.signal.aborted) {
      return cancelledToolResult(tc);
    }
    await ctx.emit({
      type: 'tool_started',
      runId: ctx.runId,
      toolCallId: tc.id,
      toolName: effectiveToolName,
      input: parsedInput,
    });

    const elapsed = () => ctx.clock?.elapsedMs ?? performance.now();
    const startAt = elapsed();
    const rawOutput = await this.executeWithGuards(ctx, item, parsedInput);
    const output = await this.finalizeOutput(ctx, item, parsedInput, rawOutput, Math.round(elapsed() - startAt));

    return {
      type: 'tool_result',
      toolCallId: tc.id,
      toolName: tc.name,
      content: output.content,
      isError: Boolean(output.isError),
      ...(!output.isError && output.governanceDelta ? { governanceDelta: output.governanceDelta } : {}),
    };
  }

  private restoredApprovalDenial(
    ctx: ToolBatchContext<TState>,
    item: ExecuteToolCall<TState>,
    restored: RecoveredApproval
  ) {
    const { tc, effectiveToolName, parsedInput } = item;
    if (!restored.decision.approved) {
      return this.buildDeniedToolResult(ctx, tc, effectiveToolName, restored.decision.feedback);
    }
    if (restored.toolName !== effectiveToolName || !isDeepStrictEqual(restored.input, parsedInput)) {
      return this.buildDeniedToolResult(ctx, tc, effectiveToolName, '恢复时工具或参数已变化，请重新发起调用并确认。');
    }
  }

  /** 挂起等待审批决定。拒绝时直接给出错误结果，批准返回 undefined。 */
  private async requestApproval(
    ctx: ToolBatchContext<TState>,
    item: ExecuteToolCall<TState>,
    completedResults: ToolResult[]
  ): Promise<ToolResult | undefined> {
    const { tc, parsedInput, effectiveToolName } = item;

    // 先挂上回调再发事件，避免事件处理里同步回复时没有等待者。
    const timeoutMs = this.deps.approvalTimeoutMs ?? 0;
    const expiresAt = timeoutMs > 0 ? Date.now() + timeoutMs : undefined;
    const request = {
      runId: ctx.runId,
      toolCallId: tc.id,
      toolName: effectiveToolName,
      input: parsedInput as Record<string, unknown>,
      allowSessionAutoApprove: item.allowSessionAutoApprove,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      elapsedRunMs: ctx.clock?.elapsedMs,
      assistantMessageId: ctx.assistantMessageId,
      turnIndex: ctx.turnIndex,
      completedToolResults: completedResults,
      signal: ctx.signal,
    };
    await this.deps.persistApproval?.(request);
    const decisionPromise = this.deps.approvalHandler?.(request) ?? Promise.resolve(false);
    const [rawDecision] = await Promise.all([
      decisionPromise,
      ctx.emit({
        type: 'tool_approval_requested',
        runId: ctx.runId,
        toolCallId: tc.id,
        toolName: effectiveToolName,
        input: parsedInput,
        allowSessionAutoApprove: item.allowSessionAutoApprove,
      }),
    ]);
    if (ctx.signal.aborted) {
      return cancelledToolResult(tc);
    }
    const outcome = typeof rawDecision === 'boolean' ? { approved: rawDecision } : rawDecision;
    if (outcome.approved) {
      return undefined;
    }
    return this.buildDeniedToolResult(ctx, tc, effectiveToolName, outcome.feedback);
  }

  private async buildDeniedToolResult(
    ctx: ToolBatchContext<TState>,
    tc: ToolCallBlock,
    effectiveToolName: string,
    feedback?: string
  ): Promise<ToolResult> {
    const trimmed = feedback?.trim();
    const deniedText = trimmed
      ? `Tool "${effectiveToolName}" execution was denied by user. User feedback: ${trimmed}`
      : `Tool "${effectiveToolName}" execution was denied by user.`;
    return this.finishEarly(ctx, tc, effectiveToolName, deniedText);
  }

  /**
   * 钩子与工具共用的上下文基座：会话、运行、轮次、状态读取与取消信号。
   * 三处钩子调用只在这里构造一次，避免字段漂移。
   */
  private baseContext(ctx: ToolBatchContext<TState>): AgentHookContext<TState> {
    return {
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      turnIndex: ctx.turnIndex,
      getState: async () => this.deps.repo.getDomainState(ctx.sessionId),
      signal: ctx.signal,
    };
  }

  /** 依次执行 beforeToolExecute。钩子可以改写输入，也可以阻断执行。 */
  private async runBeforeHooks(
    ctx: ToolBatchContext<TState>,
    tc: ToolCallBlock,
    effectiveToolName: string,
    parsedInput: unknown
  ): Promise<{ input: unknown } | { blocked: ToolResult }> {
    let input = parsedInput;
    for (const hook of this.deps.hooksList) {
      if (ctx.signal.aborted) {
        return { blocked: cancelledToolResult(tc) };
      }
      if (!hook.beforeToolExecute) {
        continue;
      }
      const hookResult = await hook.beforeToolExecute({
        ...this.baseContext(ctx),
        toolCallId: tc.id,
        toolName: effectiveToolName,
        input,
      });
      if (hookResult && 'input' in hookResult && hookResult.input !== undefined) {
        input = hookResult.input;
      }
      if (hookResult?.block) {
        return {
          blocked: await this.finishEarly(
            ctx,
            tc,
            effectiveToolName,
            `Tool "${effectiveToolName}" blocked by hook: ${hookResult.block.reason}`
          ),
        };
      }
    }
    return { input };
  }

  /** 审批拒绝和钩子阻断共用的收尾：发 tool_finished（耗时为 0）并返回错误结果。 */
  private async finishEarly(
    ctx: ToolBatchContext<TState>,
    tc: ToolCallBlock,
    effectiveToolName: string,
    text: string
  ): Promise<ToolResult> {
    const output: ToolExecutionOutput = { content: [{ type: 'text', text }], isError: true };
    await ctx.emit({
      type: 'tool_finished',
      runId: ctx.runId,
      toolCallId: tc.id,
      toolName: effectiveToolName,
      output,
      durationMs: 0,
    });
    return { type: 'tool_result', toolCallId: tc.id, toolName: tc.name, content: output.content, isError: true };
  }

  private async invokeTool(
    ctx: ToolBatchContext<TState>,
    item: ExecuteToolCall<TState>,
    input: unknown,
    toolCtx: ToolContext<TState>,
    toolSignal: AbortSignal,
    idle: ReturnType<typeof createStreamWatchdog>
  ): Promise<ToolExecutionOutput> {
    const { tool, tc } = item;
    const { questionHandler, metaToolNames } = this.deps;
    const clock = ctx.clock;
    if (tool.userInput && clock) {
      toolCtx.waitForUserInput = (receive) => {
        toolSignal.throwIfAborted();
        return clock.waitForUser(() => waitWithAbort(receive(toolSignal), toolSignal));
      };
    }
    if (tool.userInput && metaToolNames?.has(tool.name) && questionHandler && clock) {
      // 内置通道由服务处理取消，等待结算事件写入后再结束工具。
      toolCtx.askUser = (question, timeoutMs) =>
        clock.waitForUser(() => questionHandler(ctx.runId, tc.id, question, timeoutMs, toolSignal, ctx.emit));
      try {
        return await tool.execute(input, toolCtx);
      } catch (error) {
        if (toolSignal.aborted && error === toolSignal.reason) {
          return this.executionError(error);
        }
        throw error;
      }
    }
    idle.arm('idle');
    try {
      return await waitWithAbort(tool.execute(input, toolCtx), toolSignal);
    } catch (error) {
      return this.executionError(error);
    }
  }

  /** 合并运行中止与超时信号后执行工具。超时、中止和工具抛出的异常都转成错误输出，不向外抛。 */
  private async executeWithGuards(
    ctx: ToolBatchContext<TState>,
    item: ExecuteToolCall<TState>,
    input: unknown
  ): Promise<ToolExecutionOutput> {
    const { tc, tool, effectiveToolName } = item;
    const timeouts = this.resolveTimeouts(item);
    if ('error' in timeouts) {
      return this.executionError(timeouts.error);
    }
    const { timeoutMs, maxTimeoutMs } = timeouts;
    const executionController = new AbortController();
    const idle = createStreamWatchdog(
      0,
      timeoutMs,
      (_, ms) => new Error(`Tool "${effectiveToolName}" timed out after ${ms}ms without progress`)
    );
    const hard = createTimeoutSignal(
      maxTimeoutMs,
      new Error(`Tool "${effectiveToolName}" reached its hard timeout (${maxTimeoutMs}ms)`)
    );
    const { signal: toolSignal, cleanup: cleanupToolSignal } = combineAbortSignals([
      ctx.signal,
      executionController.signal,
      idle.signal,
      hard.signal,
    ]);

    try {
      if (toolSignal.aborted) {
        return this.executionError(toolSignal.reason);
      }
      const unavailable = await this.deps.checkToolAvailability?.(tool, this.deps.toolsByName, ctx);
      if (unavailable) {
        return this.executionError(unavailable);
      }
      for (const [name, ms] of Object.entries({ timeoutMs, maxTimeoutMs })) {
        if (!Number.isSafeInteger(ms) || ms < 0 || ms > 2_147_483_647) {
          return this.executionError(`Invalid tool ${name}: expected an integer between 0 and 2147483647`);
        }
      }
      const toolCtx = await this.createToolContext(
        ctx,
        toolSignal,
        {
          toolCallId: tc.id,
          toolName: effectiveToolName,
          readOnly: tool.readOnly,
        },
        'execute',
        () => idle.arm('idle')
      );
      await ctx.recordExecutionIntent?.({
        toolCallId: tc.id,
        toolName: effectiveToolName,
        readOnly: tool.readOnly === true,
        status: 'in_flight',
      });
      const changed = await this.deps.checkToolAvailability?.(tool, this.deps.toolsByName, ctx);
      if (changed) {
        return this.executionError(changed);
      }
      if (toolSignal.aborted) {
        return this.executionError(toolSignal.reason);
      }
      return await this.invokeTool(ctx, item, input, toolCtx, toolSignal, idle);
    } finally {
      idle.clear();
      hard.cleanup();
      // 工具即使忽略取消、或返回后仍保留上下文，也不能再向会话提交状态。
      executionController.abort(new Error('Tool execution finished'));
      cleanupToolSignal();
    }
  }

  private resolveTimeouts(
    item: ExecuteToolCall<TState>
  ): { error: string } | { timeoutMs: number; maxTimeoutMs: number } {
    const { tool } = item;
    if (tool.userInput && (!tool.readOnly || item.timeoutMs || item.maxTimeoutMs)) {
      return { error: 'User input tools must be read-only and manage their own input deadlines' };
    }
    const timeoutMs = tool.userInput
      ? 0
      : (item.timeoutMs ?? this.deps.defaultToolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS);

    const maxTimeoutMs = tool.userInput ? 0 : (item.maxTimeoutMs ?? Math.max(timeoutMs, 600_000));
    return { timeoutMs, maxTimeoutMs };
  }

  private executionError(error: unknown): ToolExecutionOutput {
    return {
      content: [
        { type: 'text', text: `Tool execution threw error: ${error instanceof Error ? error.message : String(error)}` },
      ],
      isError: true,
    };
  }

  /** 截断输出、外部化媒体，再交给 afterToolExecute。钩子改写后的输出重新走一遍截断和外部化。 */
  private async finalizeOutput(
    ctx: ToolBatchContext<TState>,
    item: ExecuteToolCall<TState>,
    input: unknown,
    rawOutput: ToolExecutionOutput,
    durationMs: number
  ): Promise<ToolExecutionOutput & { governanceDelta?: ReturnType<typeof readGovernanceDelta> }> {
    const { tc, tool, effectiveToolName } = item;
    const maxOutputChars =
      item.maxOutputChars ??
      tool.maxOutputChars ??
      this.deps.defaultMaxToolOutputChars ??
      DEFAULT_MAX_TOOL_OUTPUT_CHARS;
    // 治理增量在截断前提取，截断只影响展示内容。
    const governanceDelta = readGovernanceDelta(rawOutput);

    let output = this.boundOutput(rawOutput, maxOutputChars);
    for (const hook of this.deps.hooksList) {
      if (!hook.afterToolExecute) {
        continue;
      }
      const hookOutput = await hook.afterToolExecute({
        ...this.baseContext(ctx),
        toolCallId: tc.id,
        toolName: effectiveToolName,
        input,
        output,
        durationMs,
      });
      if (hookOutput) {
        output = this.boundOutput(hookOutput, maxOutputChars);
      }
    }

    await ctx.emit({
      type: 'tool_finished',
      runId: ctx.runId,
      toolCallId: tc.id,
      toolName: effectiveToolName,
      output,
      durationMs,
    });
    return governanceDelta ? { ...output, governanceDelta } : output;
  }

  /** 按字符上限截断（配置 blobStore 时同步外置超长全文），并把图片等内容换成 blob 引用，避免大块数据进入消息历史。 */
  private boundOutput(output: ToolExecutionOutput, maxOutputChars: number): ToolExecutionOutput {
    const blobStore = this.deps.blobStore;
    const truncated = truncateToolOutput(
      output,
      maxOutputChars,
      blobStore ? { offloadText: (fullText) => blobStore.saveText(fullText) } : undefined
    );
    if (!blobStore) {
      return truncated;
    }
    return { ...truncated, content: externalizeToolResultParts(truncated.content, blobStore) };
  }
}
