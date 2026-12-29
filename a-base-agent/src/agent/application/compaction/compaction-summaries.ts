import { randomUUID } from 'node:crypto';
import type { ResolvedModelTarget } from '#agent/model/adapter.ts';
import {
  COMPACTION_SUMMARY_SYSTEM_PROMPT,
  shrinkCompactionPlan,
  type CompactionPlan,
} from '#agent/runtime/context/compaction.ts';
import {
  estimateModelRequestTokens,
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

interface SummaryAttempt {
  summary?: string;
  failure?: Error;
  upstream?: ModelFailure;
  producedOutput: boolean;
  budgetSpent: number;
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
        const request = this.buildSummaryRequest(sessionId, plan, target, signal, options, {
          budgetSpent,
          truncatedAt,
        });
        if (truncatedAt && request.maxTokens! <= truncatedAt) {
          throw new SummaryLimitError(truncatedAt);
        }
        if (truncatedAt) {
          await options.onProgress?.({ phase: 'retrying', attempt: attempt + 1, summaryChars: 0 });
        }
        await options.onProgress?.({ phase: 'waiting_first_output', attempt: attempt + 1, summaryChars: 0 });
        const outcome = await this.attemptSummary(
          sessionId,
          request,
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
        if (outcome.summary) {
          return {
            summary: outcome.summary,
            usage: totalUsage,
            transcriptLevel: plan.transcriptLevel,
            droppedTurnsCount: plan.droppedTurnsCount,
          };
        }
        const failure = outcome.failure!;
        signal.throwIfAborted();
        // 截断后丢弃整段草稿，只在能增大输出额度时重新生成一次。
        if (failure instanceof SummaryLimitError && !truncatedAt && attempt < 2) {
          truncatedAt = request.maxTokens!;
          continue;
        }
        if (truncatedAt || failure instanceof SummaryLimitError) {
          throw failure;
        }
        if (outcome.producedOutput || attempt >= 2) {
          throw failure;
        }
        if (!overflowRetried && isContextOverflowError(failure.message, outcome.upstream?.code)) {
          await options.onProgress?.({ phase: 'retrying', attempt: attempt + 1, summaryChars: 0 });
          overflowRetried = true;
          plan = shrinkCompactionPlan(plan, Math.max(1, Math.floor(plan.estimatedTranscriptTokens * 0.7)));
          continue;
        }
        const classification = classifyModelFailure(outcome.upstream ?? failure);
        if (classification.retryable && (outcome.upstream || classification.reason !== 'unknown')) {
          await options.onProgress?.({ phase: 'retrying', attempt: attempt + 1, summaryChars: 0 });
          await sleepWithAbort(600 * 2 ** attempt, signal);
          continue;
        }
        throw failure;
      }
      throw new Error('摘要请求已耗尽重试');
    } finally {
      watchdog.clear();
    }
  }

  /** 一次摘要尝试：收流、记账。失败时返回错误而不抛出，由调用方决定是否重试。 */
  private async attemptSummary(
    sessionId: string,
    request: ModelRequest,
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
    const estimatedInputTokens = estimateModelRequestTokens(request);
    const startedAt = Date.now();
    let summary = '';
    let completed = false;
    let usage: TokenUsage | null = null;
    let usageComplete = false;
    let failure: Error | undefined;
    let upstream: ModelFailure | undefined;
    try {
      watchdog.arm('first');
      for await (const event of target.adapter.stream(request)) {
        if (
          event.type === 'usage' ||
          (event.type === 'done' && event.usageReported !== false) ||
          (event.type === 'error' && event.usage)
        ) {
          usage = normalizeUsage(event.usage!, target.adapter.protocol);
          if (event.type === 'done') {
            usageComplete = usageTokens(usage) > 0 && (!summary || usage.outputTokens > 0);
          }
        }
        signal.throwIfAborted();
        if (event.type === 'error') {
          upstream = event.error;
          throw new Error(upstream.message);
        }
        if ((event.type === 'text_delta' || event.type === 'thinking_delta') && event.delta.length > 0) {
          watchdog.arm('idle');
          if (event.type === 'text_delta') {
            summary += event.delta;
          }
          await options.onProgress?.({ phase: 'summarizing', attempt, summaryChars: summary.length });
        }
        if (event.type === 'tool_call_done') {
          throw new Error('摘要模型试图执行工具');
        }
        if (event.type === 'done') {
          if (event.stopReason === 'max_tokens') {
            throw new SummaryLimitError(request.maxTokens!);
          }
          if (event.stopReason !== 'end_turn') {
            throw new Error(`摘要流未正常结束：${event.stopReason}`);
          }
          completed = true;
        }
      }
      signal.throwIfAborted();
      if (!completed) {
        throw new Error('模型摘要流未完整结束');
      }
      summary = summary.trim();
      if (!summary) {
        throw new Error('模型未返回上下文摘要');
      }
    } catch (error) {
      const reason = signal.aborted ? signal.reason : error;
      failure = reason instanceof Error ? reason : new Error(String(reason));
    } finally {
      watchdog.clear();
      if (usage) {
        addUsage(totalUsage, usage);
      }
      if (usage && usageTokens(usage) === 0) {
        usage = null;
      }
      budgetSpent += await this.recordCall(sessionId, target, options, shadow, operationSignal, {
        usage,
        usageComplete,
        estimatedInputTokens,
        summary,
        maxOutputTokens: request.maxTokens!,
        startedAt,
        failure,
      });
    }
    return failure
      ? { failure, upstream, producedOutput: summary.length > 0, budgetSpent }
      : { summary, producedOutput: false, budgetSpent };
  }

  /** 组装摘要请求并收紧输出上限。预算不足时直接抛出，不进入流式调用。 */
  private buildSummaryRequest(
    sessionId: string,
    plan: CompactionPlan,
    target: ResolvedModelTarget,
    signal: AbortSignal,
    options: SummaryRequestOptions,
    { budgetSpent, truncatedAt }: { budgetSpent: number; truncatedAt: number }
  ): ModelRequest {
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
    return request;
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
      estimatedOutputTokens: Math.ceil(call.summary.length / 3),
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
