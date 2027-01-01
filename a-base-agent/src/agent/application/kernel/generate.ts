import { randomUUID } from 'node:crypto';
import { observeHook } from '#agent/core/hook-observer.ts';
import type { ResolvedModelTarget } from '#agent/model/adapter.ts';
import type {
  InternalMessage,
  ModelRequest,
  ModelSelection,
  ModelStreamEvent,
  TokenUsage,
} from '#agent/protocol/types.ts';
import { addUsage } from '#agent/protocol/usage.ts';
import { estimateModelRequestTokens } from '#agent/runtime/context/context-window.ts';
import { combineAbortSignals, createTimeoutSignal } from '#agent/runtime/guards/resilience.ts';
import { streamTurnWithRetry } from '#agent/runtime/loop/model-stream.ts';
import { RuntimeFailure } from '#agent/runtime/loop/runtime-failure.ts';

type StopReason = Extract<ModelStreamEvent, { type: 'done' }>['stopReason'];

export interface GenerateRequest extends ModelSelection {
  systemPrompt?: string;
  messages: Array<{ role: 'user' | 'assistant'; text: string }>;
  maxTokens?: number;
  /** 整次调用（包括重试）的截止时间，默认 60 秒。 */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 模型调用结束后报告实际输出上限、停止原因和用量指标，不含凭证或对话内容。 */
  onFinish?: (info: {
    model: string;
    maxTokens?: number;
    stopReason: StopReason;
    outputTokens: number;
    reasoningTokens?: number;
    textLength: number;
  }) => void;
}

export interface GenerateResult {
  text: string;
  usage: TokenUsage;
  usageComplete: boolean;
}

/** 独立文本推理的持有者：只依赖模型解析，不创建会话、仓储或服务；close 中止尚未完成的调用。 */
export function createTextGenerator(
  resolve: (selection: ModelSelection) => ResolvedModelTarget,
  closingMessage = 'Text generator is closing'
) {
  const shutdown = new AbortController();
  return {
    generate: (input: GenerateRequest) => generateText(resolve, shutdown.signal, input),
    close: () => shutdown.abort(new Error(closingMessage)),
  };
}

function validateGeneration(messages: GenerateRequest['messages'], timeoutMs: number, maxTokens?: number) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new RangeError('Invalid generation timeoutMs');
  }
  if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens <= 0)) {
    throw new RangeError('Invalid generation maxTokens');
  }
  if (!messages.length || messages.some((m) => !['user', 'assistant'].includes(m.role) || !m.text.trim())) {
    throw new TypeError('Generation requires non-empty user or assistant messages');
  }
}

function buildGenerationRequest(
  target: ResolvedModelTarget,
  id: string,
  { systemPrompt, messages, maxTokens }: Pick<GenerateRequest, 'systemPrompt' | 'messages' | 'maxTokens'>
): ModelRequest {
  const request: ModelRequest = {
    model: target.model,
    reasoningEffort: target.reasoningEffort,
    systemPrompts: systemPrompt ? [{ text: systemPrompt }] : [],
    messages: messages.map(
      ({ role, text }, i): InternalMessage => ({
        id: String(i),
        parentId: i ? String(i - 1) : null,
        sessionId: id,
        createdAt: Date.now(),
        role,
        content: [{ type: 'text', text }],
      })
    ),
    tools: [],
    maxTokens:
      maxTokens === undefined ? target.maxOutputTokens : Math.min(maxTokens, target.maxOutputTokens ?? maxTokens),
  };
  request.maxTokens ??= target.adapter.defaultMaxTokens?.(request);
  return request;
}

/** 复用单轮推理，不创建会话、触发工具循环或向运行事件流发布内容。 */
export async function generateText(
  resolve: (selection: ModelSelection) => ResolvedModelTarget,
  shutdown: AbortSignal,
  input: GenerateRequest
): Promise<GenerateResult> {
  const { systemPrompt, messages, maxTokens, timeoutMs = 60_000, signal, onFinish, ...selection } = input;
  shutdown.throwIfAborted();
  signal?.throwIfAborted();
  validateGeneration(messages, timeoutMs, maxTokens);
  const target = resolve(selection);
  const id = randomUUID();
  const request = buildGenerationRequest(target, id, { systemPrompt, messages, maxTokens });
  let stopReason: StopReason = 'incomplete';
  let textLength = 0;
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
  let usageComplete = true;
  const timer = createTimeoutSignal(timeoutMs);
  const combined = combineAbortSignals([signal, shutdown, timer.signal]);
  try {
    const result = await streamTurnWithRetry(
      { modelTimeoutMs: 0 },
      {
        sessionId: id,
        runId: id,
        turnIndex: 0,
        retryMode: 'one-shot',
        runSignal: combined.signal,
        adapter: target.adapter,
        request,
        estimatedInputTokens: estimateModelRequestTokens(request),
        remainingTokens: () => undefined,
        firstTokenTimeoutMs: target.firstTokenTimeoutMs,
        streamIdleTimeoutMs: target.streamIdleTimeoutMs,
        emit: () => {},
        recordCall(call) {
          if (call.usage) {
            addUsage(usage, call.usage);
          }
          usageComplete &&= call.usageComplete === true;
        },
      }
    );
    stopReason = result.stopReason;
    combined.signal.throwIfAborted();
    if (result.error) {
      throw result.error;
    }
    let text = '';
    let hasToolCalls = false;
    for (const block of result.assistantBlocks) {
      if (block.type === 'text') {
        text += block.text;
      } else if (block.type === 'tool_call') {
        hasToolCalls = true;
      }
    }
    textLength = text.length;
    if (stopReason !== 'end_turn' || hasToolCalls) {
      throw new RuntimeFailure('GENERATION_INCOMPLETE', `Generation did not finish normally: ${stopReason}`);
    }
    return { text, usage, usageComplete };
  } finally {
    combined.cleanup();
    timer.cleanup();
    if (onFinish) {
      observeHook('AgentKernel', 'generate.onFinish', () =>
        onFinish({
          model: target.model,
          maxTokens: request.maxTokens,
          stopReason: combined.signal.aborted ? 'aborted' : stopReason,
          outputTokens: usage.outputTokens,
          ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
          textLength,
        })
      );
    }
  }
}
