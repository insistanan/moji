import type { AgentRuntimeConfig } from '#agent/runtime/loop/runtime-config.ts';
import { randomUUID } from 'node:crypto';
import type {
  AgentEvent,
  AgentServiceHooks,
  CompactionProgress,
  CompactionResult,
  ContextUsageEstimate,
  ModelCallRecord,
  ModelSelection,
} from '#agent/protocol/types.ts';
import type { ResolvedModelTarget } from '#agent/model/adapter.ts';
import {
  prepareCompaction,
  type CompactionPlan,
  DEFAULT_FORMAL_COMPACT_RATIO,
  DEFAULT_PRECOMPUTE_RATIO,
  DEFAULT_PRECOMPUTE_MIN_TOKENS,
} from '#agent/runtime/context/compaction.ts';
import {
  applyContextWindow,
  DEFAULT_CONTEXT_WINDOW,
  estimateBranchTokens,
  modelInputBudget,
  projectModelHistory,
} from '#agent/runtime/context/context-window.ts';
import { combineAbortSignals, createTimeoutSignal, waitWithAbort } from '#agent/runtime/guards/resilience.ts';
import type { AgentServiceConfig } from '#agent/application/service/service-config.ts';
import type { CompactionSummaries } from './compaction-summaries.ts';
import { AgentServiceError } from '#agent/application/service/service-error.ts';

interface CompactionOwner {
  runId: string;
  signal: AbortSignal;
  remainingTokens?: number;
  recordCall: (call: ModelCallRecord) => void | Promise<void>;
}

interface CompactionDependencies<TState> {
  isBusy: (sessionId: string) => boolean;
  isClosed: () => boolean;
  /** 守卫与锁归属始终由 AgentService 管理。 */
  guard: (sessionId: string, ownerRunId?: string) => Promise<void>;
  acquire: (sessionId: string, operationId: string, ownerRunId?: string) => () => void;
  rootRunId: (runId: string) => string | undefined;
  publish: (sessionId: string, event: AgentEvent<TState>) => Promise<void>;
  onIdle: (sessionId: string) => Promise<void>;
  hooks: AgentServiceHooks<TState>[];
}

function estimateActiveTokens(
  messages: ReturnType<typeof projectModelHistory>,
  summary?: string | null,
  summaryUntilId?: string | null
) {
  return applyContextWindow({ messages, summary, summaryUntilId, maxHistoryTokens: Number.MAX_SAFE_INTEGER })
    .estimatedTokens;
}

/** 压缩阶段协调、进度和取消；消息树与会话调度仍由服务持有。 */
export class CompactionCoordinator<TState> {
  private readonly active = new Map<
    string,
    { controller: AbortController; progress: CompactionProgress; ownerRunId?: string }
  >();

  constructor(
    private readonly config: AgentServiceConfig<TState>,
    private readonly summaries: CompactionSummaries,
    private readonly deps: CompactionDependencies<TState>
  ) {}

  formalRatio(target: ResolvedModelTarget): number {
    return Math.min(
      target.autoCompactThreshold ?? this.config.autoCompact?.defaultThreshold ?? DEFAULT_FORMAL_COMPACT_RATIO,
      1 - (this.config.runtime.contextPolicy?.reserveRatio ?? 0.15)
    );
  }

  private planOptions(
    contextWindow: number | undefined,
    mode: 'manual' | 'auto' | 'overflow',
    keepTailTokens?: number
  ) {
    return {
      ...this.config.runtime.contextPolicy,
      summarySystemPrompt: this.config.compactionSystemPrompt,
      contextWindow,
      mode,
      keepTailTokens,
    };
  }

  /** 按当前上下文策略生成压缩计划；keepTailTokens 仅在需要时覆盖默认近期保留预算。 */
  private planFor(
    branch: ReturnType<typeof projectModelHistory>,
    session: { contextSummary?: string | null; contextSummaryUntilId?: string | null },
    contextWindow: number | undefined,
    mode: 'manual' | 'auto' | 'overflow',
    keepTailTokens?: number
  ): CompactionPlan | null {
    return prepareCompaction(
      branch,
      session.contextSummary,
      session.contextSummaryUntilId,
      this.planOptions(contextWindow, mode, keepTailTokens)
    );
  }

  progress(sessionId: string): CompactionProgress | null {
    const current = this.active.get(sessionId)?.progress;
    return current ? { ...current, elapsedMs: Date.now() - current.startedAt } : null;
  }

  cancel(sessionId: string, operationId?: string): void {
    const current = this.active.get(sessionId);
    if (!current || (operationId !== undefined && current.progress.operationId !== operationId)) {
      throw new AgentServiceError('COMPACTION_NOT_ACTIVE', '指定压缩操作当前未运行', 404);
    }
    // 运行内压缩请取消所属运行，避免完成的工具历史与运行信号脱节。
    if (current.ownerRunId) {
      throw new AgentServiceError('COMPACTION_OWNED_BY_RUN', '请中止所属运行以取消运行内压缩', 409);
    }
    current.controller.abort(new AgentServiceError('COMPACTION_CANCELLED', '上下文压缩已取消'));
  }

  cancelAll(): void {
    for (const current of this.active.values()) {
      current.controller.abort(new AgentServiceError('COMPACTION_CANCELLED', '服务关闭，上下文压缩已取消'));
    }
  }

  private async loadPlan(
    sessionId: string,
    selection: ModelSelection,
    prepared?: { plan: CompactionPlan; target: ResolvedModelTarget }
  ) {
    const session = (await this.config.repo.getSession(sessionId))!;
    const target = prepared?.target ?? this.config.resolveModel(selection);
    const branch = projectModelHistory(await this.config.repo.getActiveBranchMessages(sessionId));
    const plan =
      prepared?.plan ??
      this.planFor(
        branch,
        session,
        target.contextWindow,
        'manual',
        this.config.runtime.contextPolicy?.keepRecentTokens
      );
    if (!plan) {
      throw new AgentServiceError('INSUFFICIENT_HISTORY', '当前对话轮次不足，暂无需压缩');
    }
    return { branch, session, target, plan };
  }

  async perform(
    sessionId: string,
    selection: ModelSelection,
    prepared?: { plan: CompactionPlan; target: ResolvedModelTarget },
    owner?: CompactionOwner,
    externalSignal?: AbortSignal
  ): Promise<CompactionResult<TState>> {
    owner?.signal.throwIfAborted();
    externalSignal?.throwIfAborted();
    const operationId = randomUUID();
    const release = this.deps.acquire(sessionId, operationId, owner?.runId);
    const controller = new AbortController();
    const timeoutMs = this.summaries.timeouts[prepared || owner ? 'automaticMs' : 'manualMs'];
    const timeout = createTimeoutSignal(
      timeoutMs,
      new AgentServiceError('COMPACTION_TIMEOUT', `上下文压缩达到总时限（${timeoutMs / 1000} 秒）`, 504)
    );
    const combined = combineAbortSignals([controller.signal, owner?.signal, externalSignal, timeout.signal]);
    const { signal } = combined;
    const { progress, report } = this.startProgress(sessionId, operationId, owner?.runId, controller);
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let finished = false;
    const finish = () => {
      if (finished) {
        return;
      }
      finished = true;
      clearInterval(heartbeat);
      if (this.active.get(sessionId)?.progress === progress) {
        this.active.delete(sessionId);
      }
      release();
    };
    let committed = false;
    let started = false;
    try {
      await this.deps.guard(sessionId, owner?.runId);
      const { branch, session, target, plan } = await this.loadPlan(sessionId, selection, prepared);
      signal.throwIfAborted();
      heartbeat = setInterval(() => {
        void report({}, true).catch((error) => controller.abort(error));
      }, 1000);
      heartbeat.unref();
      started = true;
      await this.deps.publish(sessionId, {
        type: 'compaction_started',
        sessionId,
        operationId,
        untilMessageId: plan.untilMessageId,
      });
      await report({}, true);
      await waitWithAbort(
        this.runHooks({ sessionId, operationId, phase: 'started', untilMessageId: plan.untilMessageId }),
        signal
      );
      const resolved = await waitWithAbort(
        this.summaries.resolve(sessionId, plan, target, signal, {
          policy: this.config.runtime.contextPolicy,
          runId: owner?.runId,
          rootRunId: owner ? this.deps.rootRunId(owner.runId) : undefined,
          remainingTokens: owner?.remainingTokens,
          onCall:
            owner?.recordCall ??
            (async (call) => await this.deps.publish(sessionId, { type: 'model_call_finished', sessionId, call })),
          onProgress: async (change) => await report(change),
        }),
        signal
      );
      signal.throwIfAborted();
      const result = await this.commitSummary(sessionId, branch, session, plan, resolved, progress.startedAt, signal);
      await report({ phase: 'committing', summaryChars: result.summary.length }, true);
      committed = true;
      this.summaries.invalidate(sessionId);
      finish();
      await this.deps.publish(sessionId, { type: 'compaction_finished', sessionId, operationId, result });
      try {
        await waitWithAbort(this.runHooks({ sessionId, operationId, phase: 'finished', result }), signal);
      } catch (error) {
        console.error('[CompactionCoordinator] 完成钩子失败:', error);
      }
      return result;
    } catch (error) {
      if (!started && !signal.aborted) {
        throw error;
      }
      if (!committed) {
        this.summaries.invalidate(sessionId);
      }
      finish();
      if (committed) {
        throw error;
      }
      throw await this.reportFailure(sessionId, operationId, signal, error);
    } finally {
      finish();
      combined.cleanup();
      timeout.cleanup();
      if (!this.deps.isClosed() && !this.deps.isBusy(sessionId)) {
        await this.deps.onIdle(sessionId);
      }
    }
  }

  /** 登记一次压缩的进度。report 最多每 250ms 广播一次，阶段变化时立即广播。 */
  private startProgress(
    sessionId: string,
    operationId: string,
    ownerRunId: string | undefined,
    controller: AbortController
  ) {
    const progress: CompactionProgress = {
      operationId,
      phase: 'preparing',
      startedAt: Date.now(),
      elapsedMs: 0,
      summaryChars: 0,
      attempt: 0,
    };
    this.active.set(sessionId, { controller, progress, ownerRunId });
    let lastPublishedAt = 0;
    const report = async (
      change: Partial<Pick<CompactionProgress, 'phase' | 'summaryChars' | 'attempt'>> = {},
      force = false
    ) => {
      if (this.active.get(sessionId)?.progress !== progress) {
        return;
      }
      const phaseChanged = change.phase !== undefined && change.phase !== progress.phase;
      Object.assign(progress, change, { elapsedMs: Date.now() - progress.startedAt });
      if (force || phaseChanged || Date.now() - lastPublishedAt >= 250) {
        lastPublishedAt = Date.now();
        await this.deps.publish(sessionId, { type: 'compaction_progress', sessionId, progress: { ...progress } });
      }
    };
    return { progress, report };
  }

  /** 写入摘要并计算压缩前后的 token 估算。中止信号在写入前检查，写入后视为已提交。 */
  private async commitSummary(
    sessionId: string,
    branch: ReturnType<typeof projectModelHistory>,
    session: NonNullable<Awaited<ReturnType<AgentServiceConfig<TState>['repo']['getSession']>>>,
    plan: CompactionPlan,
    resolved: Awaited<ReturnType<CompactionSummaries['resolve']>>,
    startedAt: number,
    signal: AbortSignal
  ): Promise<CompactionResult<TState>> {
    const summary =
      this.config.prepareCompactionSummary?.({
        sessionId,
        summary: resolved.summary,
        untilMessageId: plan.untilMessageId,
        branch,
      }) ?? resolved.summary;
    if (!summary.trim()) {
      throw new Error('摘要后处理返回了空内容');
    }
    // 后处理可能耗时，写入前再检查一次，避免中止后仍提交摘要。
    signal.throwIfAborted();
    return {
      session: await this.config.repo.setContextSummary(sessionId, summary, plan.untilMessageId),
      summary,
      untilMessageId: plan.untilMessageId,
      compactedCount: plan.messages.length,
      keptTailCount: plan.keptTailMessages.length,
      transcriptLevel: resolved.transcriptLevel,
      droppedTurnsCount: resolved.droppedTurnsCount,
      usedShadowCache: resolved.usedShadowCache,
      usage: resolved.usage,
      estimatedTokensBefore: estimateActiveTokens(branch, session.contextSummary, session.contextSummaryUntilId),
      estimatedTokensAfter: estimateActiveTokens(branch, summary, plan.untilMessageId),
      durationMs: Date.now() - startedAt,
    };
  }

  /** 把取消和失败统一成 AgentServiceError，发布 compaction_failed，并异步通知钩子。 */
  private async reportFailure(
    sessionId: string,
    operationId: string,
    signal: AbortSignal,
    error: unknown
  ): Promise<AgentServiceError> {
    const cancelled = signal.aborted;
    const reason = cancelled ? signal.reason : error;
    const failure =
      reason instanceof AgentServiceError
        ? reason
        : new AgentServiceError(
            cancelled ? 'COMPACTION_CANCELLED' : 'COMPACTION_FAILED',
            reason instanceof Error ? reason.message : String(reason),
            cancelled ? 400 : 500
          );
    await this.deps.publish(sessionId, {
      type: 'compaction_failed',
      sessionId,
      operationId,
      error: { code: failure.code, message: failure.message, retryable: false },
    });
    // 失败通知不阻塞 HTTP 取消/超时收尾；异步钩子错误仍明确记录。
    void this.runHooks({ sessionId, operationId, phase: 'failed', error: failure }).catch((hookError) =>
      console.error('[CompactionCoordinator] 失败钩子出错:', hookError)
    );
    return failure;
  }

  private async runHooks(ctx: Parameters<NonNullable<AgentServiceHooks<TState>['onCompaction']>>[0]): Promise<void> {
    for (const hook of this.deps.hooks) {
      try {
        await hook.onCompaction?.(ctx);
      } catch (error) {
        console.error('[CompactionCoordinator] 压缩钩子出错:', error);
      }
    }
  }
  /** 输入水位与溢出恢复统一走运行内压缩，沿用所属 run 的锁与预算。 */
  async duringRun(
    sessionId: string,
    selection: ModelSelection,
    ctx: Parameters<NonNullable<AgentRuntimeConfig<TState>['compactContext']>>[0]
  ): Promise<boolean> {
    const {
      target: turnTarget,
      estimatedTokens,
      inputBudget,
      signal,
      reason,
      remainingTokens,
      recordCall,
      runId,
    } = ctx;
    await this.deps.guard(sessionId, runId);
    if (this.config.autoCompact?.enabled === false) {
      return false;
    }
    const ratio = this.formalRatio(turnTarget);
    if (
      reason !== 'overflow' &&
      estimatedTokens < Math.min(inputBudget, Math.floor(turnTarget.contextWindow! * ratio))
    ) {
      return false;
    }
    const current = (await this.config.repo.getSession(sessionId))!;
    const branch = projectModelHistory(await this.config.repo.getActiveBranchMessages(sessionId));
    const overflowKeepTail = Math.min(
      this.config.runtime.contextPolicy?.keepRecentTokens ?? 20_000,
      Math.floor((inputBudget || 20_000) / 4)
    );
    const fallbackPlan = () => this.planFor(branch, current, turnTarget.contextWindow, 'overflow', 0);
    let plan = this.planFor(
      branch,
      current,
      turnTarget.contextWindow,
      reason === 'overflow' ? 'overflow' : 'auto',
      reason === 'overflow' ? overflowKeepTail : this.config.runtime.contextPolicy?.keepRecentTokens
    );
    // 溢出恢复与近期保留超出预算时，逐步放弃 Keep Tail 再试一次。
    if (!plan && reason === 'overflow') {
      plan = fallbackPlan();
    }
    if (plan && inputBudget > 0 && estimateBranchTokens(plan.keptTailMessages) > inputBudget) {
      plan = fallbackPlan();
    }
    if (!plan) {
      return false;
    }
    await this.perform(
      sessionId,
      selection,
      { plan, target: turnTarget },
      { runId, signal, remainingTokens, recordCall }
    );
    return true;
  }

  private autoThresholds(target: ResolvedModelTarget) {
    const contextWindow =
      target.contextWindow ??
      (this.config.autoCompact?.enabled
        ? (this.config.autoCompact.defaultContextWindow ?? DEFAULT_CONTEXT_WINDOW)
        : undefined);
    if (!contextWindow || contextWindow <= 0) {
      return;
    }
    const formalRatio = this.formalRatio(target);
    const formalTokens = Math.min(
      Math.floor(contextWindow * formalRatio),
      modelInputBudget(contextWindow, undefined, this.config.runtime.contextPolicy)
    );
    if (this.config.autoCompact?.precompute !== true) {
      return { contextWindow, formalTokens, triggerTokens: formalTokens };
    }
    const precomputeRatio = Math.min(
      this.config.autoCompact?.precomputeRatio ?? DEFAULT_PRECOMPUTE_RATIO,
      Math.max(0.1, formalRatio - 0.05)
    );
    const precomputeMinTokens = this.config.autoCompact?.precomputeMinTokens ?? DEFAULT_PRECOMPUTE_MIN_TOKENS;
    const precomputeTokens = Math.max(precomputeMinTokens, Math.floor(contextWindow * precomputeRatio));
    return { contextWindow, formalTokens, triggerTokens: Math.min(formalTokens, precomputeTokens) };
  }

  async checkAfterRun(
    sessionId: string,
    selection: ModelSelection,
    target: ResolvedModelTarget,
    estimate?: ContextUsageEstimate
  ): Promise<void> {
    if (this.deps.isClosed() || this.deps.isBusy(sessionId)) {
      return;
    }
    if (this.config.autoCompact?.enabled === false) {
      return;
    }
    const thresholds = this.autoThresholds(target);
    if (!thresholds) {
      return;
    }
    const { contextWindow, formalTokens, triggerTokens } = thresholds;
    if (estimate && estimate.tokens < triggerTokens) {
      return;
    }
    const session = await this.config.repo.getSession(sessionId);
    if (!session) {
      return;
    }
    const branch = projectModelHistory(await this.config.repo.getActiveBranchMessages(sessionId));
    const contextTokens =
      estimate?.tokens ?? estimateActiveTokens(branch, session.contextSummary, session.contextSummaryUntilId);
    if (contextTokens < triggerTokens) {
      return;
    }
    const plan = this.planFor(
      branch,
      session,
      contextWindow,
      'auto',
      this.config.runtime.contextPolicy?.keepRecentTokens
    );
    if (!plan) {
      return;
    }
    if (contextTokens >= formalTokens) {
      try {
        await this.perform(sessionId, selection, { plan, target });
      } catch (error) {
        console.error('[CompactionCoordinator] 运行后自动压缩失败:', error);
      }
      return;
    }
    this.summaries.schedule(
      sessionId,
      session.activeLeafId ?? null,
      plan,
      target,
      async () => {
        await this.deps.publish(sessionId, {
          type: 'compaction_precomputed',
          sessionId,
          untilMessageId: plan.untilMessageId,
          transcriptLevel: plan.transcriptLevel,
          compactedCount: plan.messages.length,
          keptTailCount: plan.keptTailMessages.length,
        });
      },
      {
        policy: this.config.runtime.contextPolicy,
        onCall: async (call) => await this.deps.publish(sessionId, { type: 'model_call_finished', sessionId, call }),
      }
    );
  }
}
