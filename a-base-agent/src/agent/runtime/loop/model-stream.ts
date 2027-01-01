import { randomUUID } from 'node:crypto';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import { readUpstreamError } from '#agent/model/upstream-error.ts';
import { yieldToIo } from '#agent/runtime/guards/io-checkpoint.ts';
import { createStreamWatchdog } from '#agent/runtime/guards/stream-watchdog.ts';
import type {
  AgentEvent,
  ContentBlock,
  ModelCallRecord,
  ModelRequest,
  ModelStreamEvent,
  TokenUsage,
  ToolCallBlock,
} from '#agent/protocol/types.ts';
import { normalizeUsage, usageTokens } from '#agent/protocol/usage.ts';
import { DEFAULT_OUTPUT_TOKENS, estimateMessageTokens } from '#agent/runtime/context/context-window.ts';
import {
  combineAbortSignals,
  createModelRetryPolicy,
  createTimeoutSignal,
  defaultFirstTokenTimeoutMs,
  DEFAULT_MODEL_TIMEOUT_MS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  sleepWithAbort,
  waitWithAbort,
  type ModelFailure,
  type ModelRetryMode,
} from '#agent/runtime/guards/resilience.ts';
import type { AgentRuntimeConfig } from './runtime-config.ts';
import { RuntimeFailure } from './runtime-failure.ts';

type StreamConfig<TState> = Pick<
  AgentRuntimeConfig<TState>,
  | 'maxModelRetries'
  | 'retryBaseDelayMs'
  | 'maxRetryDelayMs'
  | 'modelTimeoutMs'
  | 'modelFirstTokenTimeoutMs'
  | 'modelStreamIdleTimeoutMs'
  | 'sleepFn'
  | 'ioCheckpoint'
  | 'rootRunId'
>;

interface StreamParams<TState> {
  sessionId: string;
  runId: string;
  turnIndex: number;
  adapter: ModelAdapter;
  request: ModelRequest;
  runSignal: AbortSignal;
  firstTokenTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  retryMode: ModelRetryMode;
  remainingTokens: () => number | undefined;
  estimatedInputTokens: number;
  recordCall: (call: ModelCallRecord) => void | Promise<void>;
  emit: (e: AgentEvent<TState>) => void | Promise<void>;
  /** 只有会话运行需要存档，独立推理直接丢弃失败草稿。 */
  commitPartialAttempt?: (response: StreamResult) => Promise<void>;
}

interface StreamResult {
  assistantBlocks: ContentBlock[];
  turnUsage: TokenUsage;
  stopReason: Extract<ModelStreamEvent, { type: 'done' }>['stopReason'];
  outputLimitedByBudget?: boolean;
  usageComplete?: boolean;
  error?: RuntimeFailure;
}

/** 只把创建和读取上游流的异常转换为模型错误，事件投递、记账和存储失败直接向外报告。 */
async function* readModelEvents(
  adapter: ModelAdapter,
  request: ModelRequest,
  signal: AbortSignal
): AsyncGenerator<ModelStreamEvent> {
  let iterator: AsyncIterator<ModelStreamEvent> | undefined;
  try {
    iterator = adapter.stream({ ...request, signal })[Symbol.asyncIterator]();
    while (!signal.aborted) {
      const next = await waitWithAbort(iterator.next(), signal);
      if (next.done) {
        return;
      }
      yield next.value;
    }
  } catch (error) {
    if (!signal.aborted) {
      yield { type: 'error', error: readUpstreamError(error, 'UPSTREAM_ERROR') };
    }
  } finally {
    // 适配器可能忽略取消，不能让清理阻塞会话锁。
    void Promise.resolve()
      .then(() => iterator?.return?.())
      .catch((error) => console.warn('[AgentRuntime] Model stream cleanup failed:', error));
  }
}

/** 每次尝试独立组装内容。思考增量先占据原位置，收到完整块时再填入签名。 */
function createAttemptOutput(adapter: ModelAdapter) {
  const blocks: ContentBlock[] = [];
  const openCalls = new Map<string, ToolCallBlock>();
  let thinking: Extract<ContentBlock, { type: 'thinking' }> | undefined;

  function appendThinking(event: Extract<ModelStreamEvent, { type: 'thinking_delta' | 'thinking_done' }>): boolean {
    if (event.type === 'thinking_delta' ? !event.delta : !event.thinking && !event.opaque && !event.signature) {
      return false;
    }
    if (!thinking) {
      thinking = { type: 'thinking', thinking: '' };
      blocks.push(thinking);
    }
    if (event.type === 'thinking_delta') {
      thinking.thinking += event.delta;
      return true;
    }
    thinking.thinking = event.thinking;
    thinking.opaque =
      event.opaque ?? (event.signature ? { protocol: adapter.protocol, signature: event.signature } : undefined);
    thinking = undefined;
    return true;
  }

  function append(event: ModelStreamEvent): boolean {
    switch (event.type) {
      case 'text_delta': {
        if (!event.delta) {
          return false;
        }
        const last = blocks.at(-1);
        if (last?.type === 'text') {
          last.text += event.delta;
        } else {
          blocks.push({ type: 'text', text: event.delta });
        }
        return true;
      }
      case 'thinking_delta':
      case 'thinking_done':
        return appendThinking(event);
      case 'tool_call_start':
        openCalls.set(event.id, { type: 'tool_call', id: event.id, name: event.name, input: {} });
        return true;
      case 'tool_call_delta':
        return Boolean(event.argsDelta);
      case 'tool_call_done':
        openCalls.delete(event.id);
        blocks.push({
          type: 'tool_call',
          id: event.id,
          name: event.name,
          input: event.input,
          ...(event.inputParseError ? { inputParseError: event.inputParseError } : {}),
          opaque: event.opaque,
        });
        return true;
      case 'done':
        if (event.stopReason === 'max_tokens') {
          blocks.push(...openCalls.values());
        }
        return false;
      default:
        return false;
    }
  }
  return { blocks, append };
}

interface AttemptState {
  output: ReturnType<typeof createAttemptOutput>;
  emittedOutput: boolean;
  failure?: ModelFailure;
  stopReason: StreamResult['stopReason'];
  usage?: TokenUsage;
  usageComplete: boolean;
}

function createAttemptTimers<TState>(
  config: StreamConfig<TState>,
  params: StreamParams<TState>,
  request: ModelRequest
) {
  const modelTimeoutMs = config.modelTimeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS;
  const timeout = createTimeoutSignal(
    modelTimeoutMs,
    new RuntimeFailure('MODEL_TIMEOUT', `Model request timed out after ${modelTimeoutMs}ms`, true)
  );
  const watchdog = createStreamWatchdog(
    params.firstTokenTimeoutMs ?? config.modelFirstTokenTimeoutMs ?? defaultFirstTokenTimeoutMs(request.model),
    params.streamIdleTimeoutMs ?? config.modelStreamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    (phase, ms) =>
      new RuntimeFailure(
        phase === 'first' ? 'MODEL_FIRST_TOKEN_TIMEOUT' : 'MODEL_STREAM_IDLE_TIMEOUT',
        phase === 'first' ? `Model first output timed out after ${ms}ms` : `Model stream was idle for ${ms}ms`,
        true
      )
  );
  const attempt = combineAbortSignals([params.runSignal, timeout.signal, watchdog.signal]);
  return {
    watchdog,
    signal: attempt.signal,
    cleanup() {
      attempt.cleanup();
      timeout.cleanup();
      watchdog.clear();
    },
  };
}

function collectAttemptEvent(
  state: AttemptState,
  event: ModelStreamEvent,
  adapter: ModelAdapter,
  watchdog: ReturnType<typeof createStreamWatchdog>
) {
  if (event.type === 'error') {
    state.failure = event.error;
    if (event.usage) {
      state.usage = normalizeUsage(event.usage, adapter.protocol);
    }
    return 'stop';
  }
  if (state.output.append(event)) {
    state.emittedOutput = true;
    watchdog.arm('idle');
  } else if (event.type !== 'usage' && event.type !== 'done') {
    // 空增量不推进输出，也不能清除客户端的重试状态。
    return 'skip';
  }
  if (event.type === 'usage' || (event.type === 'done' && event.usageReported !== false)) {
    const usage = normalizeUsage(event.usage, adapter.protocol);
    state.usage = usage;
    state.usageComplete =
      event.type === 'done' && usageTokens(usage) > 0 && (!state.emittedOutput || usage.outputTokens > 0);
  }
  if (event.type === 'done') {
    state.stopReason = event.stopReason;
    watchdog.clear();
  }
  return 'emit';
}

function resolveAttemptOutcome(state: AttemptState, runSignal: AbortSignal, signal: AbortSignal) {
  const { stopReason } = state;
  if (runSignal.aborted) {
    state.stopReason = 'aborted';
    state.failure = undefined;
  } else if (signal.reason instanceof RuntimeFailure) {
    state.failure = signal.reason;
  } else if (!state.failure && (stopReason === 'incomplete' || stopReason === 'aborted')) {
    state.failure = {
      code: 'MODEL_STREAM_INCOMPLETE',
      message:
        stopReason === 'aborted' ? 'Model stream aborted upstream' : 'Model stream ended without a complete response',
    };
  }
}

function recordAttempt<TState>(
  config: StreamConfig<TState>,
  params: StreamParams<TState>,
  request: ModelRequest,
  state: AttemptState,
  startedAt: number
) {
  const { adapter, runSignal, sessionId, runId } = params;
  const { output, stopReason, failure, usage, usageComplete } = state;
  const estimatedOutputTokens = output.blocks.length
    ? estimateMessageTokens({
        id: '',
        parentId: null,
        sessionId,
        role: 'assistant',
        content: output.blocks,
        createdAt: 0,
      })
    : 0;
  const limitReached = stopReason === 'max_tokens';
  return params.recordCall({
    id: randomUUID(),
    sessionId,
    runId,
    rootRunId: config.rootRunId ?? runId,
    kind: 'primary',
    model: request.model,
    protocol: adapter.protocol,
    status: runSignal.aborted ? 'cancelled' : failure || limitReached ? 'failed' : 'completed',
    usage: usage && usageTokens(usage) > 0 ? usage : null,
    usageComplete,
    estimatedInputTokens: params.estimatedInputTokens,
    estimatedOutputTokens,
    maxOutputTokens: request.maxTokens ?? DEFAULT_OUTPUT_TOKENS,
    startedAt,
    endedAt: Date.now(),
    error: failure?.message.slice(0, 500) ?? (limitReached ? 'Model response reached its output limit' : undefined),
  });
}

async function streamAttempt<TState>(
  config: StreamConfig<TState>,
  params: StreamParams<TState>,
  request: ModelRequest
) {
  const { adapter, runSignal, runId, turnIndex } = params;
  const startedAt = Date.now();
  const attempt = createAttemptTimers(config, params, request);
  const state: AttemptState = {
    output: createAttemptOutput(adapter),
    emittedOutput: false,
    stopReason: 'incomplete',
    usageComplete: false,
  };
  try {
    attempt.watchdog.arm('first');
    for await (const event of readModelEvents(adapter, request, attempt.signal)) {
      await yieldToIo(config.ioCheckpoint, attempt.signal);
      if (attempt.signal.aborted) {
        break;
      }
      const action = collectAttemptEvent(state, event, adapter, attempt.watchdog);
      if (action === 'stop') {
        break;
      }
      if (action === 'skip') {
        continue;
      }
      await params.emit({ type: 'model_stream', runId, turnIndex, event });
      if (event.type === 'done') {
        break;
      }
    }
  } catch (error) {
    state.failure = { message: error instanceof Error ? error.message : String(error) };
    throw error;
  } finally {
    attempt.cleanup();
    resolveAttemptOutcome(state, runSignal, attempt.signal);
    await recordAttempt(config, params, request, state, startedAt);
  }
  const { output, usage, stopReason, usageComplete, emittedOutput, failure } = state;
  const response: StreamResult = {
    assistantBlocks: output.blocks,
    turnUsage: usage ?? { inputTokens: 0, outputTokens: 0 },
    stopReason,
    usageComplete,
  };
  return { response, emittedOutput, failure };
}

type RetryPlan = ReturnType<ReturnType<typeof createModelRetryPolicy>>;
function streamFailure(failure: ModelFailure, plan: RetryPlan) {
  const code =
    failure instanceof RuntimeFailure
      ? failure.code
      : failure.code === 'MODEL_STREAM_INCOMPLETE'
        ? 'MODEL_STREAM_INCOMPLETE'
        : plan.reason === 'context_overflow'
          ? 'MODEL_CONTEXT_OVERFLOW'
          : 'MODEL_STREAM_ERROR';
  return new RuntimeFailure(code, plan.message, plan.retryable, plan.canFallback, plan.canRecoverContext, plan.reason);
}

function retryRoom<TState>(params: StreamParams<TState>) {
  const remaining = params.remainingTokens();
  const room = remaining === undefined ? Infinity : remaining - params.estimatedInputTokens;
  if (room < 1) {
    throw new RuntimeFailure('TOKEN_BUDGET_EXCEEDED', 'Run token budget cannot fit a retry');
  }
  return room;
}

async function waitForRetry(sleep: typeof sleepWithAbort, delayMs: number, runSignal: AbortSignal) {
  try {
    await sleep(delayMs, runSignal);
  } catch (error) {
    if (!runSignal.aborted) {
      throw error;
    }
  }
}

export async function streamTurnWithRetry<TState>(
  config: StreamConfig<TState>,
  params: StreamParams<TState>
): Promise<StreamResult> {
  const decide = createModelRetryPolicy(config, params.retryMode);
  const sleep = config.sleepFn ?? sleepWithAbort;
  const { runSignal, request, runId, turnIndex } = params;
  // 首次请求已在准备阶段收紧上限，后续请求按每次失败后的剩余预算重新计算。
  let room = Infinity;
  while (!runSignal.aborted) {
    const limited = room < (request.maxTokens ?? Infinity);
    const { response, emittedOutput, failure } = await streamAttempt(
      config,
      params,
      limited ? { ...request, maxTokens: room } : request
    );
    if (!failure) {
      return { ...response, outputLimitedByBudget: limited };
    }
    if (runSignal.aborted) {
      return { ...response, stopReason: 'aborted' };
    }
    const plan = decide(failure, emittedOutput);
    const error = streamFailure(failure, plan);
    const partial: StreamResult = { ...response, stopReason: 'incomplete', error };
    if (!plan.retry) {
      if (emittedOutput) {
        return partial;
      }
      throw error;
    }
    if (emittedOutput && partial.assistantBlocks.length) {
      await params.commitPartialAttempt?.(partial);
    }
    if (runSignal.aborted) {
      break;
    }
    room = retryRoom(params);
    await params.emit({
      type: 'model_retry',
      runId,
      turnIndex,
      ...plan.retry,
      error: { code: error.code, message: plan.message, retryable: true, reason: plan.reason },
    });
    await waitForRetry(sleep, plan.retry.delayMs, runSignal);
  }
  return { assistantBlocks: [], turnUsage: { inputTokens: 0, outputTokens: 0 }, stopReason: 'aborted' };
}
