import { randomUUID } from 'node:crypto';
import type { ResolvedModelTarget } from '#agent/model/adapter.ts';
import {
  COMPACTION_SUMMARY_SYSTEM_PROMPT,
  shrinkCompactionPlan,
  type CompactionPlan,
} from '#agent/runtime/context/compaction.ts';
import {
  estimateModelRequestTokens,
  estimateTextTokens,
  fitOutputTokens,
  modelInputBudget,
  validateContextPolicy,
} from '#agent/runtime/context/context-window.ts';
import {
  classifyModelFailure,
  combineAbortSignals,
  createTimeoutSignal,
  isContextOverflowError,
  type ModelFailure,
  sleepWithAbort,
  waitWithAbort,
} from '#agent/runtime/guards/resilience.ts';
import { addUsage, normalizeUsage, usageTokens } from '#agent/protocol/usage.ts';
import { callBudgetTokens } from '#agent/runtime/guards/usage.ts';
import type {
  CompactionProgress,
  ContextPolicy,
  ModelCallRecord,
  ModelRequest,
  ModelStreamEvent,
  TokenUsage,
  TranscriptLevel,
} from '#agent/protocol/types.ts';

import { createCompactionStreamWatchdog, resolveCompactionTimeouts, type CompactionTimeouts } from './timeouts.ts';

/** 摘要响应的默认输出上限，独立于主模型的 maxTokens。 */
export const DEFAULT_SUMMARY_MAX_TOKENS = 16_384;

class SummaryLimitError extends Error {
  constructor(limit: number) {
    super(`摘要达到 ${limit} token 输出上限（max_tokens），未保存不完整的摘要。请提高摘要输出上限或更换模型后重试。`);
  }
}

function summaryUsage(event: ModelStreamEvent, target: ResolvedModelTarget) {
  if (
    event.type === 'usage' ||
    (event.type === 'done' && event.usageReported !== false) ||
    (event.type === 'error' && event.usage)
  ) {
    return normalizeUsage(event.usage!, target.adapter.protocol);
  }
}

function requireSummaryStop(event: Extract<ModelStreamEvent, { type: 'done' }>, request: ModelRequest) {
  if (event.stopReason === 'max_tokens') {
    throw new SummaryLimitError(request.maxTokens!);
  }
  if (event.stopReason !== 'end_turn') {
    throw new Error(`摘要流未正常结束：${event.stopReason}`);
  }
}

type SummaryAttempt = { budgetSpent: number } & (
  | { summary: string }
  | { failure: Error; upstream?: ModelFailure; producedOutput: boolean }
);

function summaryRetry(
  outcome: Extract<SummaryAttempt, { failure: Error }>,
  attempt: number,
  truncatedAt: number,
  overflowRetried: boolean
) {
  const { failure, upstream, producedOutput } = outcome;
  if (attempt >= 2 || truncatedAt) {
    throw failure;
  }
  if (failure instanceof SummaryLimitError) {
    return 'expand';
  }
  if (producedOutput) {
    throw failure;
  }
  if (!overflowRetried && isContextOverflowError(failure.message, upstream?.code)) {
    return 'shrink';
  }
  const classification = classifyModelFailure(upstream ?? failure);
  if (classification.retryable && (upstream || classification.reason !== 'unknown')) {
    return 'backoff';
  }
  throw failure;
}

interface SummaryStream {
  summary: string;
  completed: boolean;
  usage: TokenUsage | null;
  usageComplete: boolean;
  upstream?: ModelFailure;
}

function collectSummaryEvent(
  state: SummaryStream,
  event: ModelStreamEvent,
  target: ResolvedModelTarget,
  request: ModelRequest,
  signal: AbortSignal
) {
  const reported = summaryUsage(event, target);
  if (reported) {
    state.usage = reported;
    if (event.type === 'done') {
      state.usageComplete = usageTokens(reported) > 0 && (!state.summary || reported.outputTokens > 0);
    }
  }
  signal.throwIfAborted();
  switch (event.type) {
    case 'error':
      state.upstream = event.error;
      throw new Error(event.error.message);
    case 'tool_call_done':
      throw new Error('摘要模型试图执行工具');
    case 'done':
      requireSummaryStop(event, request);
      state.completed = true;
      break;
    case 'text_delta':
    case 'thinking_delta':
      return event.delta.length > 0;
  }
  return false;
}

interface SummaryResult {
  summary: string;
  usage: TokenUsage;
  transcriptLevel: TranscriptLevel;
  droppedTurnsCount: number;
}

interface SummaryRequestOptions {
  policy?: ContextPolicy;
  runId?: string;
  rootRunId?: string;
  remainingTokens?: number;
  onCall?: (call: ModelCallRecord) => void | Promise<void>;
  onProgress?: (progress: Pick<CompactionProgress, 'phase' | 'attempt' | 'summaryChars'>) => void | Promise<void>;
}

interface SummaryInput {
  untilMessageId: string;
  transcript: string;
  model: string;
  route: NonNullable<ResolvedModelTarget['cacheIdentity']> | ResolvedModelTarget['adapter'];
  configuration: string;
}

interface ShadowSummary {
  leafId: string | null;
  input: SummaryInput;
}

interface PendingSummary extends ShadowSummary {
  controller: AbortController;
  completion: Promise<void>;
}

function summaryInput(plan: CompactionPlan, target: ResolvedModelTarget, options: SummaryRequestOptions): SummaryInput {
  return {
    untilMessageId: plan.untilMessageId,
    transcript: plan.transcript,
    model: target.model,
    route: target.cacheIdentity ?? target.adapter,
    configuration: JSON.stringify({
      protocol: target.adapter.protocol,
      window: target.contextWindow,
      capacity: target.maxOutputTokens,
      policy: options.policy,
      summarySystemPrompt: plan.summarySystemPrompt ?? COMPACTION_SUMMARY_SYSTEM_PROMPT,
    }),
  };
}

function matchesInput(shadow: ShadowSummary | undefined, input: SummaryInput): boolean {
  return (
    shadow?.input.untilMessageId === input.untilMessageId &&
    shadow.input.model === input.model &&
    shadow.input.route === input.route &&
    shadow.input.transcript === input.transcript &&
    shadow.input.configuration === input.configuration
  );
}

class AccountingError extends Error {}

/** 管理摘要模型请求及可失效的影子缓存。正式压缩仍由 AgentService 持锁并提交。 */
export class CompactionSummaries {
  private readonly cache = new Map<string, ShadowSummary & SummaryResult>();
  private readonly pending = new Map<string, PendingSummary>();
  // 分支失效会移除可复用索引，但仍须等待已中止的请求释放资源。
  private readonly completions = new Set<Promise<void>>();
  /** 正式请求取消后仍要等待适配器释放流，避免仓储先关闭而账目晚到。 */
  private readonly activeRequests = new Set<Promise<SummaryResult>>();
  private readonly accountingErrors = new Map<string, Error>();
  readonly timeouts: Readonly<Required<CompactionTimeouts>>;

  constructor(timeoutMs?: number, overrides?: CompactionTimeouts) {
    this.timeouts = resolveCompactionTimeouts(timeoutMs, overrides);
  }

  invalidate(sessionId: string): void {
    this.cache.delete(sessionId);
    const task = this.pending.get(sessionId);
    this.pending.delete(sessionId);
    task?.controller.abort();
  }

  schedule(
    sessionId: string,
    leafId: string | null,
    plan: CompactionPlan,
    target: ResolvedModelTarget,
    onReady: () => void | Promise<void>,
    options: SummaryRequestOptions = {}
  ): void {
    validateContextPolicy(options.policy);
    if (this.accountingErrors.has(sessionId)) {
      throw this.accountingErrors.get(sessionId)!;
    }
    const input = summaryInput(plan, target, options);
    const existing = this.pending.get(sessionId) ?? this.cache.get(sessionId);
    if (existing?.leafId === leafId && matchesInput(existing, input)) {
      return;
    }
    this.invalidate(sessionId);
    const controller = new AbortController();
    const completion = this.request(sessionId, plan, target, controller.signal, options, true)
      .then((result) => {
        controller.signal.throwIfAborted();
        this.cache.set(sessionId, { leafId, input, ...result });
        return onReady();
      })
      .catch((error) => {
        if (error instanceof AccountingError) {
          this.accountingErrors.set(sessionId, error);
          console.error('[CompactionSummaries] Shadow accounting failed:', error);
          return;
        }
        if (!controller.signal.aborted) {
          console.error('[CompactionSummaries] Shadow precompute failed:', error);
        }
      })
      .finally(() => {
        if (this.pending.get(sessionId)?.controller === controller) {
          this.pending.delete(sessionId);
        }
        this.completions.delete(completion);
      });
    this.pending.set(sessionId, { leafId, input, controller, completion });
    this.completions.add(completion);
  }

  async resolve(
    sessionId: string,
    plan: CompactionPlan,
    target: ResolvedModelTarget,
    signal: AbortSignal,
    options: SummaryRequestOptions = {}
  ): Promise<SummaryResult & { usedShadowCache: boolean }> {
    validateContextPolicy(options.policy);
    if (this.accountingErrors.has(sessionId)) {
      throw this.accountingErrors.get(sessionId)!;
    }
    const input = summaryInput(plan, target, options);
    const inFlight = this.pending.get(sessionId);
    signal.throwIfAborted();
    if (inFlight && matchesInput(inFlight, input)) {
      await options.onProgress?.({ phase: 'waiting_shadow', attempt: 0, summaryChars: 0 });
      await waitWithAbort(inFlight.completion, signal);
    }
    signal.throwIfAborted();
    if (this.accountingErrors.has(sessionId)) {
      throw this.accountingErrors.get(sessionId)!;
    }
    const cached = this.cache.get(sessionId);
    if (cached && matchesInput(cached, input)) {
      return {
        summary: cached.summary,
        usage: cached.usage,
        transcriptLevel: cached.transcriptLevel,
        droppedTurnsCount: cached.droppedTurnsCount,
        usedShadowCache: true,
      };
    }
    // 正式压缩会替代这次影子计划，停止不匹配的预计算。
    this.invalidate(sessionId);
    return { ...(await this.request(sessionId, plan, target, signal, options)), usedShadowCache: false };
  }

  async close(): Promise<void> {
    for (const sessionId of this.pending.keys()) {
      this.invalidate(sessionId);
    }
    this.cache.clear();
    await Promise.all(this.completions);
    // 普通请求失败已向调用方传播；这里等待资源释放，账目故障仍在下方抛出。
    await Promise.allSettled(this.activeRequests);
    if (this.accountingErrors.size) {
      throw this.accountingErrors.values().next().value!;
    }
  }

  private request(
    sessionId: string,
    plan: CompactionPlan,
    target: ResolvedModelTarget,
    operationSignal: AbortSignal,
    options: SummaryRequestOptions,
    shadow = false
  ): Promise<SummaryResult> {
    const watchdog = createCompactionStreamWatchdog(this.timeouts);
    const shadowTimeout = createTimeoutSignal(shadow ? this.timeouts.shadowMs : 0);
    const combined = combineAbortSignals([operationSignal, shadowTimeout.signal, watchdog.signal]);
    const completion = this.runRequest(
      sessionId,
      plan,
      target,
      operationSignal,
      combined.signal,
      watchdog,
      options,
      shadow
    )
      .catch((error) => {
        if (error instanceof AccountingError) {
          this.accountingErrors.set(sessionId, error);
        }
        throw error;
      })
      .finally(() => {
        watchdog.clear();
        combined.cleanup();
        shadowTimeout.cleanup();
        this.activeRequests.delete(completion);
      });
    this.activeRequests.add(completion);
    return waitWithAbort(completion, combined.signal);
  }

  private async runRequest(
    sessionId: string,
    plan: CompactionPlan,
    target: ResolvedModelTarget,
    operationSignal: AbortSignal,
    signal: AbortSignal,
    watchdog: ReturnType<typeof createCompactionStreamWatchdog>,
    options: SummaryRequestOptions,
    shadow = false
  ): Promise<SummaryResult> {
    try {
      signal.throwIfAborted();
      const totalUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, accounting: 'inclusive' };
      let budgetSpent = 0;
      let overflowRetried = false;
      let truncatedAt = 0;
      for (let attempt = 0; attempt <= 2; attempt++) {
        const prepared = this.buildSummaryRequest(sessionId, plan, target, signal, options, {
          budgetSpent,
          truncatedAt,
        });
        const { request } = prepared;
        if (truncatedAt && request.maxTokens! <= truncatedAt) {
          throw new SummaryLimitError(truncatedAt);
        }
        if (truncatedAt) {
          await options.onProgress?.({ phase: 'retrying', attempt: attempt + 1, summaryChars: 0 });
        }
        await options.onProgress?.({ phase: 'waiting_first_output', attempt: attempt + 1, summaryChars: 0 });
        const outcome = await this.attemptSummary(
          sessionId,
          prepared,
          target,
          operationSignal,
          signal,
          watchdog,
          options,
          shadow,
          totalUsage,
          budgetSpent,
          attempt + 1
        );
        budgetSpent = outcome.budgetSpent;
        if ('summary' in outcome) {
          return {
            summary: outcome.summary,
            usage: totalUsage,
            transcriptLevel: plan.transcriptLevel,
            droppedTurnsCount: plan.droppedTurnsCount,
          };
        }
        signal.throwIfAborted();
        const retry = summaryRetry(outcome, attempt, truncatedAt, overflowRetried);
        if (retry === 'expand') {
          truncatedAt = request.maxTokens!;
          continue;
        }
        await options.onProgress?.({ phase: 'retrying', attempt: attempt + 1, summaryChars: 0 });
        if (retry === 'shrink') {
          overflowRetried = true;
          plan = shrinkCompactionPlan(plan, Math.max(1, Math.floor(plan.estimatedTranscriptTokens * 0.7)));
        } else {
          await sleepWithAbort(600 * 2 ** attempt, signal);
        }
      }
      throw new Error('摘要请求已耗尽重试');
    } finally {
      watchdog.clear();
    }
  }

  /** 一次摘要尝试：收流、记账。失败时返回错误而不抛出，由调用方决定是否重试。 */
  private async attemptSummary(
    sessionId: string,
    { request, estimatedInputTokens }: { request: ModelRequest; estimatedInputTokens: number },
    target: ResolvedModelTarget,
    operationSignal: AbortSignal,
    signal: AbortSignal,
    watchdog: ReturnType<typeof createCompactionStreamWatchdog>,
    options: SummaryRequestOptions,
    shadow: boolean,
    totalUsage: TokenUsage,
    budgetSpent: number,
    attempt: number
  ): Promise<SummaryAttempt> {
    const startedAt = Date.now();
    const state: SummaryStream = { summary: '', completed: false, usage: null, usageComplete: false };
    let failure: Error | undefined;
    try {
      watchdog.arm('first');
      for await (const event of target.adapter.stream(request)) {
        if (collectSummaryEvent(state, event, target, request, signal)) {
          watchdog.arm('idle');
          if (event.type === 'text_delta') {
            state.summary += event.delta;
          }
          await options.onProgress?.({ phase: 'summarizing', attempt, summaryChars: state.summary.length });
        }
      }
      signal.throwIfAborted();
      if (!state.completed) {
        throw new Error('模型摘要流未完整结束');
      }
      state.summary = state.summary.trim();
      if (!state.summary) {
        throw new Error('模型未返回上下文摘要');
      }
    } catch (error) {
      const reason = signal.aborted ? signal.reason : error;
      failure = reason instanceof Error ? reason : new Error(String(reason));
    } finally {
      watchdog.clear();
      const { usage, usageComplete, summary } = state;
      if (usage) {
        addUsage(totalUsage, usage);
      }
      budgetSpent += await this.recordCall(sessionId, target, options, shadow, operationSignal, {
        usage: usage && usageTokens(usage) > 0 ? usage : null,
        usageComplete,
        estimatedInputTokens,
        summary,
        maxOutputTokens: request.maxTokens!,
        startedAt,
        failure,
      });
    }
    return failure
      ? { failure, upstream: state.upstream, producedOutput: state.summary.length > 0, budgetSpent }
      : { summary: state.summary, budgetSpent };
  }

  /** 组装摘要请求并收紧输出上限。预算不足时直接抛出，不进入流式调用。 */
  private buildSummaryRequest(
    sessionId: string,
    plan: CompactionPlan,
    target: ResolvedModelTarget,
    signal: AbortSignal,
    options: SummaryRequestOptions,
    { budgetSpent, truncatedAt }: { budgetSpent: number; truncatedAt: number }
  ) {
    const request: ModelRequest = {
      model: target.model,
      sessionId,
      tools: [],
      reasoningEffort: 'off',
      signal,
      systemPrompts: [{ text: plan.summarySystemPrompt ?? COMPACTION_SUMMARY_SYSTEM_PROMPT }],
      messages: [
        {
          id: randomUUID(),
          parentId: null,
          sessionId,
          role: 'user',
          content: [{ type: 'text', text: plan.transcript }],
          createdAt: Date.now(),
        },
      ],
    };
    const estimatedInputTokens = estimateModelRequestTokens(request);
    if (
      target.contextWindow &&
      estimatedInputTokens > modelInputBudget(target.contextWindow, undefined, options.policy)
    ) {
      throw new Error('摘要请求超过预留上下文预算，无法继续压缩');
    }
    const summaryCap = Math.min(
      options.policy?.summaryMaxTokens ?? DEFAULT_SUMMARY_MAX_TOKENS,
      Math.max(4096, Math.ceil(plan.estimatedTranscriptTokens / 2), truncatedAt * 2)
    );
    request.maxTokens = fitOutputTokens(
      Math.min(summaryCap, target.maxOutputTokens ?? Infinity),
      target.contextWindow,
      {
        tokens: estimatedInputTokens,
        measuredTokens: 0,
        estimatedTokens: estimatedInputTokens,
      }
    );
    if (request.maxTokens < 1) {
      throw new Error('摘要请求没有剩余输出空间');
    }
    if (options.remainingTokens !== undefined) {
      const room = options.remainingTokens - budgetSpent - estimatedInputTokens;
      if (room < 1) {
        throw new Error('运行累计预算不足以生成摘要');
      }
      request.maxTokens = Math.min(request.maxTokens, room);
    }
    return { request, estimatedInputTokens };
  }

  /** 记录一次摘要调用的账目。记账回调抛出时转成 AccountingError，调用方据此停止重试。 */
  private async recordCall(
    sessionId: string,
    target: ResolvedModelTarget,
    options: SummaryRequestOptions,
    shadow: boolean,
    operationSignal: AbortSignal,
    call: {
      usage: TokenUsage | null;
      usageComplete: boolean;
      estimatedInputTokens: number;
      summary: string;
      maxOutputTokens: number;
      startedAt: number;
      failure?: Error;
    }
  ): Promise<number> {
    const record: ModelCallRecord = {
      id: randomUUID(),
      sessionId,
      runId: options.runId ?? null,
      rootRunId: options.rootRunId ?? options.runId ?? null,
      kind: shadow ? 'shadow_compaction' : 'compaction',
      model: target.model,
      protocol: target.adapter.protocol,
      status:
        operationSignal.aborted && operationSignal.reason?.code !== 'COMPACTION_TIMEOUT'
          ? 'cancelled'
          : call.failure
            ? 'failed'
            : 'completed',
      usage: call.usage,
      usageComplete: call.usageComplete,
      estimatedInputTokens: call.estimatedInputTokens,
      estimatedOutputTokens: estimateTextTokens(call.summary),
      maxOutputTokens: call.maxOutputTokens,
      startedAt: call.startedAt,
      endedAt: Date.now(),
      error: call.failure?.message,
    };
    try {
      await options.onCall?.(record);
    } catch (error) {
      throw new AccountingError('摘要调用记账失败', { cause: error });
    }
    return callBudgetTokens(record);
  }
}
