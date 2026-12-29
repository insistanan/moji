/**
 * 上下文窗口裁剪与压缩辅助。
 *
 * - applyContextWindow：每轮由 AgentRuntime 调用。先按 summaryUntilId 切掉已被摘要覆盖的前缀，
 *   再按 token 预算从最新回合向前保留历史。
 * - groupIntoSteps：压缩可在同一用户任务内按已闭合工具步骤切分；裁剪仍按 user 回合进行。
 * 两种边界都必须保留完整的 tool_call / tool_result 配对。
 */
import { createHash, randomUUID } from 'node:crypto';
import { wrapReferenceData } from '#agent/prompts/context/reference-data.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import type {
  ContentBlock,
  ContextMeasurement,
  ContextPolicy,
  ContextUsageEstimate,
  InternalMessage,
  ModelRequest,
} from '#agent/protocol/types.ts';
import { isReferenceMessage, isUserInputMessage } from '#agent/protocol/types.ts';
import { normalizeUsage, usageTokens } from '#agent/protocol/usage.ts';
import { measureModelImages } from './message-media.ts';
import { estimateImageTokens, isImageUsageSpike } from './image-policy.ts';
import { isEphemeralMessage } from '#agent/runtime/context/ephemeral-messages.ts';

/** 单次响应输出上限的天花板：任何配置或模型能力都不应超过它。 */
const OUTPUT_TOKEN_MAX = 256_000;

/** 模型目录与运行时都未声明输出上限时的通用默认值。 */
export const DEFAULT_OUTPUT_TOKENS = 32_000;

/** 自动压缩在模型目录未声明上下文窗口时的回退值。 */
export const DEFAULT_CONTEXT_WINDOW = 128_000;

/** 历史上下文的默认 token 预算（估算值，不调用真实 tokenizer）。 */
const DEFAULT_MAX_HISTORY_TOKENS = 100_000;

/**
 * 粗略估算单个内容块的 token 数：约 3 个字符计 1 token，并加上少量固定开销。
 * 图片按模型副本的尺寸估算。
 */
function estimateBlockTokens(block: ContentBlock): number {
  switch (block.type) {
    case 'text':
      return Math.ceil(block.text.length / 3) + 4;
    case 'thinking':
      // Opaque signatures are mostly stripped across providers; still count text lightly
      return Math.ceil(block.thinking.length / 3) + 4;
    case 'tool_call':
      return Math.ceil((block.name.length + JSON.stringify(block.input ?? {}).length) / 3) + 12;
    case 'tool_result': {
      let total = 12;
      for (const part of block.content) {
        total += part.type === 'text' ? Math.ceil(part.text.length / 3) : estimateImageTokens(part);
      }
      return total;
    }
    case 'image':
      return estimateImageTokens(block);
  }
}
/** 提取消息中的纯文本内容块并按换行拼接。 */
export function extractMessageText(message: InternalMessage): string {
  return message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}

/** 追踪单条消息中工具调用的开闭状态，将未闭合的 tool_call id 维护在 pending 中。 */
export function trackPendingToolCalls(message: InternalMessage, pending: Set<string>): void {
  for (const block of message.content) {
    if (block.type === 'tool_call') {
      pending.add(block.id);
    } else if (block.type === 'tool_result') {
      pending.delete(block.toolCallId);
    }
  }
}

/** 单条消息的估算 token：固定 6 个 token 的消息开销，加上各内容块的估算值。参考消息按模型可见的包装后正文计费。 */
export function estimateMessageTokens(msg: InternalMessage): number {
  if (msg.reference) {
    return 6 + estimateBlockTokens({ type: 'text', text: wrapReferenceData(extractMessageText(msg)) });
  }
  let sum = 6;
  for (const block of msg.content) {
    sum += estimateBlockTokens(block);
  }
  return sum;
}

/** 按字符数粗略估算纯文本 token 数（3 字符 ≈ 1 token）。 */
export function estimateTextTokens(text: string): number {
  return text ? Math.ceil(text.length / 3) : 0;
}

/** 估算一组消息的 token 总数。 */
export function estimateBranchTokens(messages: InternalMessage[]): number {
  return messages.reduce((acc, m) => acc + estimateMessageTokens(m), 0);
}

/** 完整请求估算包含静态提示、工具 schema、摘要和临时尾消息，不计 base64 字符串。 */
export function estimateModelRequestTokens(request: ModelRequest): number {
  return (
    estimateBranchTokens(request.messages) +
    request.systemPrompts.reduce((sum, prompt) => sum + estimateTextTokens(prompt.text) + 4, 0) +
    request.tools.reduce(
      (sum, tool) =>
        sum + estimateTextTokens(`${tool.name}\n${tool.description}\n${JSON.stringify(tool.inputJsonSchema)}`) + 12,
      0
    ) +
    (request.outputSchema
      ? estimateTextTokens(
          `${request.outputSchema.name}\n${request.outputSchema.description ?? ''}\n${JSON.stringify(request.outputSchema.schema)}`
        ) + 12
      : 0)
  );
}

export function modelInputBudget(contextWindow: number, maxTokens?: number, policy: ContextPolicy = {}): number {
  if (!Number.isSafeInteger(contextWindow) || contextWindow < 1) {
    throw new Error('Invalid model context window');
  }
  validateContextPolicy(policy);
  const reserve = Math.max(Math.ceil(contextWindow * (policy.reserveRatio ?? 0.15)), policy.reserveTokens ?? 0);
  if (reserve >= contextWindow) {
    throw new Error('Context reserve must leave room for model input');
  }
  return Math.max(0, Math.min(contextWindow - reserve, contextWindow - (maxTokens ?? 0)));
}

export function validateContextPolicy(policy: ContextPolicy = {}): void {
  if (
    policy.reserveRatio !== undefined &&
    (!Number.isFinite(policy.reserveRatio) || policy.reserveRatio < 0 || policy.reserveRatio >= 1)
  ) {
    throw new Error('reserveRatio must be between 0 and 1 (exclusive)');
  }
  for (const key of [
    'reserveTokens',
    'keepRecentTokens',
    'summaryMaxTokens',
    'maxOutputContinuations',
    'maxImages',
    'maxImageBytes',
    'maxImageTokens',
  ] as const) {
    const value = policy[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < (key === 'summaryMaxTokens' ? 1 : 0))) {
      throw new Error(`Invalid context policy ${key}`);
    }
  }
}

const adapterRoutes = new WeakMap<ModelAdapter, string>();
function modelRoute(adapter: ModelAdapter, cacheIdentity?: string): string {
  if (cacheIdentity !== undefined) {
    return cacheIdentity;
  }
  let route = adapterRoutes.get(adapter);
  if (!route) {
    route = randomUUID();
    adapterRoutes.set(adapter, route);
  }
  return route;
}

/** Blob 水合不会改变投影身份；运行时临时尾消息不属于可复用的持久前缀。 */
function prefixHash(request: ModelRequest, messages: InternalMessage[]): string {
  const content = messages
    .filter((message) => !isEphemeralMessage(message))
    .map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content.map((block) => {
        if (block.type === 'image' && block.blobId) {
          return { type: block.type, mimeType: block.mimeType, blobId: block.blobId };
        }
        if (block.type === 'tool_result') {
          return {
            ...block,
            content: block.content.map((part) =>
              part.type === 'image' && part.blobId
                ? { type: part.type, mimeType: part.mimeType, blobId: part.blobId }
                : part
            ),
          };
        }
        return block;
      }),
    }));
  return createHash('sha256')
    .update(
      JSON.stringify({
        system: request.systemPrompts,
        tools: request.tools,
        reasoningEffort: request.reasoningEffort,
        outputSchema: request.outputSchema,
        providerOptions: request.providerOptions,
        messages: content,
      })
    )
    .digest('hex');
}

export function captureContextMeasurement(
  request: ModelRequest,
  adapter: ModelAdapter,
  cacheIdentity?: string,
  usage: { inputTokens?: number; contextWindow?: number } = {}
): ContextMeasurement {
  const estimatedInputTokens = estimateModelRequestTokens(request);
  const images = measureModelImages(request.messages);
  const imageUsageSpike = isImageUsageSpike({ ...usage, imageCount: images.imageCount, estimatedInputTokens });
  return {
    ...images,
    estimatedInputTokens,
    maxOutputTokens: request.maxTokens,
    ...(imageUsageSpike ? { imageUsageSpike } : {}),
    prefixHash: prefixHash(request, request.messages),
    route: modelRoute(adapter, cacheIdentity),
    model: request.model,
    protocol: adapter.protocol,
  };
}

export function estimateModelContext(
  request: ModelRequest,
  adapter: ModelAdapter,
  cacheIdentity?: string
): ContextUsageEstimate {
  const route = modelRoute(adapter, cacheIdentity);
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const message = request.messages[i]!;
    const measurement = message.contextMeasurement;
    if (
      !measurement ||
      measurement.imageUsageSpike ||
      !message.usage ||
      measurement.model !== request.model ||
      measurement.protocol !== adapter.protocol ||
      measurement.route !== route
    ) {
      continue;
    }
    if (measurement.prefixHash !== prefixHash(request, request.messages.slice(0, i))) {
      continue;
    }
    const measuredTokens = usageTokens(normalizeUsage(message.usage, message.protocol));
    if (measuredTokens === 0) {
      continue;
    }
    // 原请求的临时尾部已经包含在测量里。继续把新尾部计入增量，宁可小幅高估，避免猜测减去未知实际 token。
    const estimatedTokens = estimateBranchTokens(request.messages.slice(i + 1));
    return {
      tokens: measuredTokens + estimatedTokens,
      measuredTokens,
      estimatedTokens,
      measurementMessageId: message.id,
    };
  }
  const estimatedTokens = estimateModelRequestTokens(request);
  return { tokens: estimatedTokens, measuredTokens: 0, estimatedTokens };
}

/** 输出预算始终预留的固定误差空间，收件箱投递也必须留出这部分。 */
export function outputTokenMargin(contextWindow: number): number {
  return Math.max(1, Math.min(4096, Math.floor(contextWindow * 0.01)));
}

/** 输出上限独立于压缩水位，只按模型能力、剩余空间和未测部分误差收紧；desired 先被 256k 天花板截断。 */
export function fitOutputTokens(
  desired: number,
  contextWindow: number | undefined,
  estimate: ContextUsageEstimate
): number {
  const capped = Math.min(desired, OUTPUT_TOKEN_MAX);
  if (!contextWindow) {
    return capped;
  }
  const fixedMargin = outputTokenMargin(contextWindow);
  const room = contextWindow - estimate.tokens - fixedMargin - Math.ceil(estimate.estimatedTokens * 0.15);
  // 大比例误差余量会挤掉近满窗口的全部输出；此时保留固定余量并把输出限制到 32k。
  const available =
    room < Math.min(capped, 32768) ? Math.min(32768, contextWindow - estimate.tokens - fixedMargin) : room;
  return Math.max(0, Math.min(capped, Math.floor(available)));
}

/** 跳过资料前缀，区分新问题与压缩后保留的任务中途步骤。 */
export function startsWithUserInput(messages: InternalMessage[]): boolean {
  const first = messages.find((message) => !isReferenceMessage(message));
  return first !== undefined && isUserInputMessage(first);
}

/** 新输入或助手步骤携带的连续资料前缀随它一起保留。 */
function prefixStart(messages: InternalMessage[], index: number): number {
  while (index > 0 && isReferenceMessage(messages[index - 1]!)) {
    index--;
  }
  return index;
}

/** 安全步骤可以始于 assistant，但不能切开尚未闭合的调用/结果。历史裁剪仍使用真实用户输入回合。 */
export function groupIntoSteps(messages: InternalMessage[]): InternalMessage[][] {
  const steps: InternalMessage[][] = [];
  let start = 0;
  let hasAssistant = false;
  const pending = new Set<string>();
  for (const [index, message] of messages.entries()) {
    if (pending.size === 0 && (isUserInputMessage(message) || (message.role === 'assistant' && hasAssistant))) {
      const boundary = prefixStart(messages, index);
      if (boundary > start) {
        steps.push(messages.slice(start, boundary));
        start = boundary;
        hasAssistant = false;
      }
    }
    hasAssistant ||= message.role === 'assistant';
    trackPendingToolCalls(message, pending);
  }
  if (start < messages.length) {
    steps.push(messages.slice(start));
  }
  return steps;
}

export function projectModelHistory(messages: InternalMessage[]): InternalMessage[] {
  const omittedCalls = new Set<string>();
  const history: InternalMessage[] = [];
  for (const message of messages) {
    if (
      !message.runId &&
      message.role === 'tool' &&
      message.content.some((part) => part.type === 'tool_result' && part.governanceDelta?.modeSwitch)
    ) {
      continue;
    }
    if (message.role !== 'tool') {
      omittedCalls.clear();
    }
    if (message.modelOutcome === 'failed' || message.modelOutcome === 'cancelled') {
      for (const block of message.content) {
        if (block.type === 'tool_call') {
          omittedCalls.add(block.id);
        }
      }
      continue;
    }
    if (message.role !== 'tool') {
      history.push(message);
      continue;
    }
    if (!message.content.length) {
      continue;
    }
    if (!omittedCalls.size) {
      history.push(message);
      continue;
    }
    const content = message.content.filter(
      (block) => block.type !== 'tool_result' || !omittedCalls.has(block.toolCallId)
    );
    if (content.length) {
      history.push({ ...message, content });
    }
  }
  return history;
}

/** 只有真实输入开启新回合。工具续轮中的资料与原任务同组，启动和插话资料随紧接着的输入保留。 */
function groupIntoTurns(messages: InternalMessage[]): InternalMessage[][] {
  const turns: InternalMessage[][] = [];
  let start = 0;
  for (const [index, message] of messages.entries()) {
    if (!isUserInputMessage(message)) {
      continue;
    }
    const boundary = prefixStart(messages, index);
    if (boundary > start) {
      turns.push(messages.slice(start, boundary));
      start = boundary;
    }
  }
  if (start < messages.length) {
    turns.push(messages.slice(start));
  }
  return turns;
}

interface HistoryInput {
  messages: InternalMessage[];
  summary?: string | null;
  summaryUntilId?: string | null;
}

export interface ActiveHistory {
  messages: InternalMessage[];
  activeSummary: string | null;
  trimmedCount: number;
}

export interface ContextWindowResult extends ActiveHistory {
  estimatedTokens: number;
}

/** 只有当前分支仍含摘要边界时才隐藏对应前缀。图片准备与窗口裁剪共用同一判断。 */
export function activeHistory({ messages, summary, summaryUntilId }: HistoryInput): ActiveHistory {
  if (summary && summaryUntilId) {
    const end = messages.findIndex((message) => message.id === summaryUntilId);
    if (end >= 0) {
      return { messages: messages.slice(end + 1), activeSummary: summary, trimmedCount: end + 1 };
    }
  }
  return { messages, activeSummary: null, trimmedCount: 0 };
}

/**
 * 计算本轮发送给模型的历史。
 * 1. 若会话有摘要且 summaryUntilId 仍位于当前分支上，则跳过该节点及其之前的消息，并启用摘要；
 *    找不到该节点时摘要被忽略（例如切换到了不包含该节点的分支）。
 * 2. 从最新回合向前贪心保留，直到超出 maxHistoryTokens；至少保留最新一个回合，即使它本身超出预算。
 */
export function applyContextWindow(params: HistoryInput & { maxHistoryTokens?: number }): ContextWindowResult {
  return trimActiveHistory(activeHistory(params), params.maxHistoryTokens ?? DEFAULT_MAX_HISTORY_TOKENS);
}

export function trimActiveHistory(history: ActiveHistory, maxTokens: number): ContextWindowResult {
  const { messages: working, activeSummary } = history;

  // 从尾部按真实输入回合计费，至少保留最新任务及其完整的工具调用和结果。
  const turns = groupIntoTurns(working);
  let usedTokens = activeSummary ? estimateTextTokens(activeSummary) : 0;
  let firstKeptTurn = turns.length;
  for (let index = turns.length - 1; index >= 0; index--) {
    const turnTokens = estimateBranchTokens(turns[index]!);
    if (firstKeptTurn < turns.length && usedTokens + turnTokens > maxTokens) {
      break;
    }
    firstKeptTurn = index;
    usedTokens += turnTokens;
  }
  const kept = turns.slice(firstKeptTurn).flat();
  return {
    messages: kept,
    activeSummary,
    trimmedCount: history.trimmedCount + working.length - kept.length,
    estimatedTokens: usedTokens,
  };
}
