import { randomUUID } from 'node:crypto';
import { RECOVER_TRUNCATED_TOOLS_PROMPT } from '#agent/prompts/context/continuation.ts';
import type { ResolvedModelTarget } from '#agent/model/adapter.ts';
import type {
  ContentBlock,
  InternalMessage,
  ModelCallRecord,
  TokenUsage,
  ToolCallBlock,
} from '#agent/protocol/types.ts';
import { addUsage } from '#agent/protocol/usage.ts';
import {
  captureContextMeasurement,
  estimateModelContext,
  modelInputBudget,
} from '#agent/runtime/context/context-window.ts';
import { isEphemeralMessage } from '#agent/runtime/context/ephemeral-messages.ts';
import { callBudgetTokens } from '#agent/runtime/guards/usage.ts';
import { streamTurnWithRetry } from './model-stream.ts';
import type { AgentRuntimeConfig } from './runtime-config.ts';
import { RuntimeFailure } from './runtime-failure.ts';
import type { RunProgress, RunState, TurnContext, TurnContextManager } from './turn-context.ts';

type TurnStreamResult = Awaited<ReturnType<typeof streamTurnWithRetry>>;

/** 记录单次模型调用账目：累加真实用量与预算消耗，并发布 model_call_finished 事件。 */
export function createRunCallRecorder<TState>(params: {
  sessionId: string;
  totalUsage: TokenUsage;
  progress: RunProgress;
  emit: RunState<TState>['emit'];
}): (call: ModelCallRecord) => Promise<void> {
  return async (call: ModelCallRecord) => {
    if (call.usage) {
      addUsage(params.totalUsage, call.usage);
    }
    params.progress.budgetSpent += callBudgetTokens(call);
    await params.emit({ type: 'model_call_finished', sessionId: params.sessionId, call });
  };
}

interface ModelInvokerDeps<TState> {
  config: AgentRuntimeConfig<TState>;
  turnContext: TurnContextManager<TState>;
}

/** 单轮模型调用器：负责流式调用、溢出恢复、主/备降级、助手响应提交与输出截断恢复。 */
export function createModelInvoker<TState>(deps: ModelInvokerDeps<TState>) {
  const { config, turnContext } = deps;

  /**
   * 发起一轮流式调用：检查上下文与 token 预算、收紧输出上限，再交给带重试的流式调用。
   * 通过 ctx.modelRequest 把最终请求回传给调用方，供提交消息时记录模型与用量。
   */
  async function streamTurn(ctx: TurnContext<TState>, target: ResolvedModelTarget): Promise<TurnStreamResult> {
    const { modelRequest, estimatedTokens } = await turnContext.prepareModelRequestForTurn(ctx, target);

    return streamTurnWithRetry<TState>(config, {
      runId: ctx.run.runId,
      turnIndex: ctx.turnIndex,
      adapter: ctx.turnAdapter,
      request: modelRequest,
      retryMode: !ctx.run.progress.fallbackInUse && config.resolveFallbackModel ? 'with-fallback' : 'session',
      async commitPartialAttempt(response) {
        await commitAssistantResponse(ctx, response, target);
      },
      runSignal: ctx.run.runSignal,
      emit: ctx.run.emit,
      sessionId: ctx.run.params.sessionId,
      recordCall: ctx.run.recordCall,
      remainingTokens: ctx.run.remainingTokens,
      estimatedInputTokens: estimatedTokens,
      firstTokenTimeoutMs: target.firstTokenTimeoutMs,
      streamIdleTimeoutMs: target.streamIdleTimeoutMs,
    });
  }

  /** 上下文溢出时压缩一次再重试。每次运行最多尝试一次溢出恢复。 */
  async function streamTurnWithRecovery(
    ctx: TurnContext<TState>,
    target: ResolvedModelTarget
  ): Promise<TurnStreamResult> {
    try {
      return await streamTurn(ctx, target);
    } catch (error) {
      if (
        !(error instanceof RuntimeFailure) ||
        !error.canRecoverContext ||
        ctx.run.progress.overflowRecoveryAttempted ||
        ctx.run.runSignal.aborted
      ) {
        throw error;
      }
      ctx.run.progress.overflowRecoveryAttempted = true;
      const inputBudget = target.contextWindow
        ? modelInputBudget(target.contextWindow, undefined, config.contextPolicy)
        : 0;
      const compacted = await turnContext.compactNow(
        ctx,
        target,
        'overflow',
        estimateModelContext(ctx.modelRequest, ctx.turnAdapter, target.cacheIdentity).tokens,
        inputBudget
      );
      if (!compacted) {
        throw error;
      }
      await turnContext.reloadBranch(ctx);
      await ctx.run.emit({
        type: 'model_recovery',
        runId: ctx.run.runId,
        turnIndex: ctx.turnIndex,
        reason: 'context_overflow',
        attempt: 1,
      });
      return streamTurn(ctx, target);
    }
  }

  /**
   * 主模型在瞬态错误耗尽重试后切换备用模型，备用模型只在同一次运行内使用一次。
   * 备用模型解析失败时，错误信息同时带上主模型的失败原因。
   */
  async function streamTurnWithFallback(
    ctx: TurnContext<TState>,
    target: ResolvedModelTarget
  ): Promise<TurnStreamResult> {
    try {
      return await streamTurnWithRecovery(ctx, target);
    } catch (error) {
      const resolveFallback = config.resolveFallbackModel;
      if (
        !(error instanceof RuntimeFailure) ||
        !error.canFallback ||
        !resolveFallback ||
        ctx.run.progress.fallbackInUse ||
        ctx.run.runSignal.aborted
      ) {
        throw error;
      }
      let fallback: ResolvedModelTarget;
      try {
        fallback = resolveFallback();
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : String(cause);
        throw new RuntimeFailure(
          'FALLBACK_MODEL_UNAVAILABLE',
          `主模型失败：${error.message}。备用模型不可用：${reason}`
        );
      }
      await ctx.run.emit({
        type: 'model_fallback',
        runId: ctx.run.runId,
        turnIndex: ctx.turnIndex,
        fromModel: ctx.modelRequest.model,
        toModel: fallback.model,
        error: { code: error.code, message: error.message, retryable: error.retryable },
      });
      ctx.run.progress.fallbackInUse = {
        ...fallback,
        contextWindow: fallback.contextWindow ?? config.defaultContextWindow,
      };
      ctx.turnAdapter = fallback.adapter;
      return streamTurnWithRecovery(ctx, ctx.run.progress.fallbackInUse);
    }
  }

  /** 提交助手响应消息，登记未闭合的工具调用，并在拿到权威测量后通知上下文估算回调。 */
  async function commitAssistantResponse(
    turn: TurnContext<TState>,
    response: TurnStreamResult,
    target: ResolvedModelTarget
  ): Promise<InternalMessage | undefined> {
    const { run, modelRequest, turnAdapter } = turn;
    const { assistantBlocks, stopReason } = response;
    const incomplete = stopReason === 'incomplete' || stopReason === 'aborted';
    if (incomplete && !assistantBlocks.length) {
      return;
    }

    const toolCalls = assistantBlocks.filter((block): block is ToolCallBlock => block.type === 'tool_call');
    let modelOutcome: InternalMessage['modelOutcome'] = 'complete';
    if (response.error) {
      modelOutcome = 'failed';
    } else if (incomplete) {
      modelOutcome = run.runSignal.aborted ? 'cancelled' : 'failed';
    } else if (stopReason === 'max_tokens') {
      modelOutcome = toolCalls.length ? 'failed' : 'truncated';
    }
    const measured =
      !response.error && response.usageComplete !== false && (stopReason === 'end_turn' || stopReason === 'tool_use');
    const message = await run.commitMessage(
      {
        id: randomUUID(),
        sessionId: run.params.sessionId,
        runId: run.runId,
        role: 'assistant',
        content: assistantBlocks,
        model: modelRequest.model,
        protocol: turnAdapter.protocol,
        usage: response.turnUsage,
        modelOutcome,
        contextMeasurement: measured
          ? captureContextMeasurement(modelRequest, turnAdapter, target.cacheIdentity, {
              inputTokens: response.turnUsage.inputTokens,
              contextWindow: target.contextWindow,
            })
          : undefined,
        createdAt: Date.now(),
      },
      () => {
        // 断流草稿仅存档，不能调度工具或为失败尝试补写结果。截断恢复仍需配对。
        run.pendingToolCalls = response.error ? [] : toolCalls;
      }
    );
    if (message.contextMeasurement && config.onContextEstimate) {
      const history = modelRequest.messages.filter((item) => !isEphemeralMessage(item));
      config.onContextEstimate(
        estimateModelContext({ ...modelRequest, messages: [...history, message] }, turnAdapter, target.cacheIdentity),
        target
      );
    }
    return message;
  }

  /** 处理输出截断续写与半截工具调用恢复：补齐配对结果、更新续写状态并发布恢复事件。 */
  async function applyTruncationRecovery(
    turn: TurnContext<TState>,
    kind: 'recover-truncated-tools' | 'continue-output',
    turnUsage: TokenUsage,
    commitToolResults: (state: RunState<TState>, content: ContentBlock[]) => Promise<InternalMessage>
  ): Promise<void> {
    const { run: state, turnIndex } = turn;
    const { runId, progress } = state;
    if (kind === 'recover-truncated-tools') {
      await commitToolResults(
        state,
        state.pendingToolCalls.map((call) => ({
          type: 'tool_result',
          toolCallId: call.id,
          toolName: call.name,
          isError: true,
          content: [{ type: 'text', text: RECOVER_TRUNCATED_TOOLS_PROMPT }],
        }))
      );
      progress.nextTurnNotice = { kind: 'truncated-tools', text: RECOVER_TRUNCATED_TOOLS_PROMPT };
      await state.emit({ type: 'turn_finished', runId, turnIndex, usage: turnUsage });
      await state.emit({
        type: 'model_recovery',
        runId,
        turnIndex,
        reason: 'truncated_tool_call',
        attempt: ++progress.truncatedToolRecoveries,
      });
      return;
    }
    progress.outputContinuations++;
    await state.emit({ type: 'turn_finished', runId, turnIndex, usage: turnUsage });
    await state.emit({
      type: 'model_recovery',
      runId,
      turnIndex,
      reason: 'output_limit',
      attempt: progress.outputContinuations,
    });
  }

  return {
    streamTurnWithFallback,
    commitAssistantResponse,
    applyTruncationRecovery,
  };
}

export type ModelInvoker<TState> = ReturnType<typeof createModelInvoker<TState>>;
