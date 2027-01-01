import { COMPACTION_SUMMARY_SYSTEM_PROMPT, buildCompactionTaskContext } from '#agent/prompts/compaction/summary.ts';
import { wrapReferenceData } from '#agent/prompts/context/reference-data.ts';
export { COMPACTION_SUMMARY_SYSTEM_PROMPT } from '#agent/prompts/compaction/summary.ts';
/**
 * 对话压缩：安全步骤切分 + 5 级转录降级（FULL → 输出首尾截断 → 省略工具返回 → 仅用户指令 → 按步骤省略）+ Keep Tail 近期保留。
 */
import { isUserInputMessage, type InternalMessage, type TranscriptLevel } from '#agent/protocol/types.ts';
import {
  estimateBranchTokens,
  estimateTextTokens,
  TEXT_CHARS_PER_TOKEN,
  extractMessageText,
  groupIntoSteps,
  modelInputBudget,
  startsWithUserInput,
  trackPendingToolCalls,
} from './context-window.ts';
import { describeReference } from './reference-projection.ts';

const CLIP_HEAD_CHARS = 2_000;
const CLIP_TAIL_CHARS = 2_000;
export const MAX_KEEP_TAIL_TOKENS = 20_000;
/** 小窗口的默认近期保留上限；与压缩预留比例独立。 */
export const KEEP_TAIL_CONTEXT_RATIO = 0.25;
export const DEFAULT_PRECOMPUTE_RATIO = 0.75;
export const DEFAULT_FORMAL_COMPACT_RATIO = 0.85;
export const DEFAULT_PRECOMPUTE_MIN_TOKENS = 32_000;
export const DEFAULT_MAX_COMPACTION_INPUT_TOKENS = 60_000;

export interface PrepareCompactionOptions {
  summarySystemPrompt?: string;
  /** 摘要模型可用输入窗口，用于推导转录预算与 Keep Tail 上限。 */
  contextWindow?: number;
  /** 显式限制送入摘要模型的最大 transcript token 数。 */
  maxTranscriptTokens?: number;
  /** 显式指定 Keep Tail 保留的最近轮次 token 预算。 */
  keepTailTokens?: number;
  reserveRatio?: number;
  reserveTokens?: number;
  /**
   * 'manual'：显式触发压缩，若剩余轮次总和小于 Keep Tail 但至少有 2 轮，回退为仅保留最新 1 轮；
   * 'auto'：自动压缩或后台影子预压缩，严格尊重 Keep Tail 预算。
   */
  mode?: 'manual' | 'auto' | 'overflow';
}

export interface CompactionPlan {
  summarySystemPrompt?: string;
  messages: InternalMessage[];
  keptTailMessages: InternalMessage[];
  untilMessageId: string;
  transcript: string;
  transcriptLevel: TranscriptLevel;
  droppedTurnsCount: number;
  estimatedTranscriptTokens: number;
  priorSummary?: string | null;
  taskContext?: string;
  splitTask?: boolean;
}

/** 中间截断长文本，仅保留首尾各 CLIP_HEAD_CHARS / CLIP_TAIL_CHARS。 */
function clipMiddleText(text: string, headChars = CLIP_HEAD_CHARS, tailChars = CLIP_TAIL_CHARS): string {
  if (text.length <= headChars + tailChars + 64) {
    return text;
  }
  const omitted = text.length - headChars - tailChars;
  return `${text.slice(0, headChars)}\n...[已截断 ${omitted} 字符]...\n${text.slice(text.length - tailChars)}`;
}

function formatTranscriptBlock(block: InternalMessage['content'][number], level: 0 | 1 | 2 | 3): string | null {
  if (block.type === 'text') {
    return block.text.trim() ? block.text : null;
  }
  if (block.type === 'image') {
    return '[图片]';
  }
  if (level === 3 || block.type === 'thinking') {
    return null;
  }
  if (block.type === 'tool_call') {
    return `[调用 ${block.name}: ${JSON.stringify(block.input ?? {})}]`;
  }
  if (level === 2) {
    return `[${block.toolName}: 输出已省略${block.isError ? ' (错误)' : ''}]`;
  }
  const rawText = block.content.map((part) => (part.type === 'text' ? part.text : '[图片]')).join(' ');
  const rendered = level === 1 ? clipMiddleText(rawText) : rawText;
  return `[${block.toolName}: ${rendered}]`;
}

/**
 * 按降级等级格式化消息，跳过不需要的内容。
 * 参考消息不是用户指令：USER_ONLY 会跳过它，其余等级也标明来源并用参考包装，避免摘要把资料当作用户要求。
 */
function formatMessageAtLevel(message: InternalMessage, level: 0 | 1 | 2 | 3): string | null {
  if (level === 3 && !isUserInputMessage(message)) {
    return null;
  }

  const parts = message.content.map((block) => formatTranscriptBlock(block, level)).filter((part) => part !== null);

  if (parts.length === 0) {
    return null;
  }
  if (message.reference) {
    return `reference: ${wrapReferenceData(`来源: ${describeReference(message)}\n${parts.join('\n')}`)}`;
  }
  return `${message.role}: ${parts.join('\n')}`;
}

function canCompactEntireBranch(messages: InternalMessage[]) {
  if (messages.length < 2) {
    return false;
  }
  const pending = new Set<string>();
  for (const message of messages) {
    trackPendingToolCalls(message, pending);
  }
  return pending.size === 0;
}

/** 按完整步骤划分待压缩历史和近期保留消息。 */
function selectCompactAndTailTurns(
  turns: InternalMessage[][],
  options: PrepareCompactionOptions
): { compactTurns: InternalMessage[][]; tailTurns: InternalMessage[][] } | null {
  if (options.mode === 'overflow' && options.keepTailTokens === 0 && canCompactEntireBranch(turns.flat())) {
    return { compactTurns: turns, tailTurns: [] };
  }
  if (turns.length < 2) {
    return null;
  }

  const tailBudget =
    options.keepTailTokens ??
    Math.min(
      MAX_KEEP_TAIL_TOKENS,
      options.contextWindow ? Math.floor(options.contextWindow * KEEP_TAIL_CONTEXT_RATIO) : MAX_KEEP_TAIL_TOKENS
    );

  let keepCount = 1;
  let tailTokens = estimateBranchTokens(turns[turns.length - 1]!);

  if (tailBudget > 0) {
    for (let i = turns.length - 2; i >= 0; i--) {
      const nextTokens = estimateBranchTokens(turns[i]!);
      if (tailTokens + nextTokens > tailBudget) {
        break;
      }
      tailTokens += nextTokens;
      keepCount += 1;
    }
  }

  const splitIndex = turns.length - keepCount;
  if (splitIndex <= 0) {
    return options.mode === 'auto' || options.mode === 'overflow'
      ? null
      : { compactTurns: turns.slice(0, -1), tailTurns: turns.slice(-1) };
  }
  return {
    compactTurns: turns.slice(0, splitIndex),
    tailTurns: turns.slice(splitIndex),
  };
}

function formatTurn(turn: InternalMessage[], level: 0 | 1 | 2 | 3): string {
  return turn
    .map((message) => formatMessageAtLevel(message, level))
    .filter(Boolean)
    .join('\n\n');
}

const separator = '\n\n';

// 每段预计一个分隔符，整段文本没有首分隔符。空步骤保留原索引，但不占用长度。
function blockSize(text: string) {
  return text ? text.length + separator.length : 0;
}

function transcriptLength(prefix: string, blocks: string[]) {
  const size = blocks.reduce((total, block) => total + blockSize(block), blockSize(prefix));
  return Math.max(0, size - separator.length);
}

function joinTranscript(prefix: string, blocks: string[]) {
  return [prefix, ...blocks].filter(Boolean).join(separator);
}

function fitText(text: string, budget: number) {
  if (text.length <= budget) {
    return text;
  }
  const marker = '\n[内容省略]\n';
  if (budget <= marker.length) {
    return marker.slice(0, budget);
  }
  const head = Math.ceil((budget - marker.length) / 2);
  const tail = budget - marker.length - head;
  return text.slice(0, head) + marker + (tail ? text.slice(-tail) : '');
}

function omitOldestTurns(prefix: string, blocks: string[], maxChars: number) {
  let length = transcriptLength(prefix, blocks);
  let droppedTurnsCount = 0;
  while (droppedTurnsCount + 1 < blocks.length && length > maxChars) {
    length -= blockSize(blocks[droppedTurnsCount]!);
    droppedTurnsCount++;
  }
  const remaining = blocks.slice(droppedTurnsCount);
  if (length <= maxChars) {
    return { transcript: joinTranscript(prefix, remaining), droppedTurnsCount };
  }
  const effectivePrefix = prefix ? fitText(prefix, Math.min(prefix.length, Math.floor(maxChars * 0.45))) : '';
  const gap = effectivePrefix ? separator : '';
  const bodyBudgetChars = Math.max(0, maxChars - effectivePrefix.length - gap.length);
  const rawBody = remaining.join(separator);
  const transcript = (effectivePrefix + gap + fitText(rawBody, bodyBudgetChars)).slice(0, maxChars);
  return { transcript, droppedTurnsCount };
}

function splitTaskStart(messages: InternalMessage[], tail: InternalMessage[]) {
  if (startsWithUserInput(tail)) {
    return;
  }
  for (let i = Math.min(messages.length - 1, messages.length - tail.length); i >= 0; i--) {
    if (isUserInputMessage(messages[i]!)) {
      return messages[i]!;
    }
  }
}

/** 按最旧步骤优先降级，直到满足预算；摘要服务另行校验完整请求。 */
function buildDegradedTranscript(
  compactTurns: InternalMessage[][],
  priorSummary: string | null,
  maxTranscriptTokens: number
): { transcript: string; transcriptLevel: TranscriptLevel; droppedTurnsCount: number } {
  const prefix = priorSummary ? `[既有摘要]\n${priorSummary}` : '';
  const maxChars = Math.floor(maxTranscriptTokens) * TEXT_CHARS_PER_TOKEN;
  const blocks = compactTurns.map((turn) => formatTurn(turn, 0));
  let length = transcriptLength(prefix, blocks);
  if (length > 0 && length <= maxChars) {
    return { transcript: joinTranscript(prefix, blocks), transcriptLevel: 0, droppedTurnsCount: 0 };
  }
  for (const level of [1, 2] as const) {
    for (const [index, turn] of compactTurns.entries()) {
      const next = formatTurn(turn, level);
      length += blockSize(next) - blockSize(blocks[index]!);
      blocks[index] = next;
      if (length > 0 && length <= maxChars) {
        return { transcript: joinTranscript(prefix, blocks), transcriptLevel: level, droppedTurnsCount: 0 };
      }
    }
  }

  // USER_ONLY 约束整段转录，不能在较新的步骤中保留助手回答或参考资料。
  const userBlocks = compactTurns.map((turn) => formatTurn(turn, 3)).filter(Boolean);
  const userLength = transcriptLength(prefix, userBlocks);
  if (userLength > 0 && userLength <= maxChars) {
    return { transcript: joinTranscript(prefix, userBlocks), transcriptLevel: 3, droppedTurnsCount: 0 };
  }
  const remaining = userBlocks.length ? userBlocks : blocks.filter(Boolean);
  return { ...omitOldestTurns(prefix, remaining, maxChars), transcriptLevel: 4 };
}

function validateCompactionOptions(options: PrepareCompactionOptions) {
  if (options.summarySystemPrompt !== undefined && !options.summarySystemPrompt.trim()) {
    throw new Error('压缩摘要提示词不能为空');
  }
  for (const key of ['maxTranscriptTokens', 'keepTailTokens'] as const) {
    const value = options[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < (key === 'maxTranscriptTokens' ? 1 : 0))) {
      throw new Error(`Invalid compaction ${key}`);
    }
  }
}

function transcriptBudget(options: PrepareCompactionOptions): number {
  return (
    options.maxTranscriptTokens ??
    (options.contextWindow
      ? Math.max(
          1,
          modelInputBudget(options.contextWindow, undefined, options) -
            estimateTextTokens(options.summarySystemPrompt ?? COMPACTION_SUMMARY_SYSTEM_PROMPT) -
            14
        )
      : DEFAULT_MAX_COMPACTION_INPUT_TOKENS)
  );
}

/**
 * 选出本次压缩应处理的消息、Keep Tail 保留消息与降级后的 transcript。
 * 返回 null 表示当前剩余完整轮次不足以压缩。
 */
export function prepareCompaction(
  messages: InternalMessage[],
  summary?: string | null,
  summaryUntilId?: string | null,
  options: PrepareCompactionOptions = {}
): CompactionPlan | null {
  validateCompactionOptions(options);
  const summaryIndex = summaryUntilId ? messages.findIndex((message) => message.id === summaryUntilId) : -1;
  const remaining = summaryIndex >= 0 ? messages.slice(summaryIndex + 1) : messages;
  const turns = groupIntoSteps(remaining);
  const sliced = selectCompactAndTailTurns(turns, options);
  if (!sliced) {
    return null;
  }

  const toCompact = sliced.compactTurns.flat();
  const keptTailMessages = sliced.tailTurns.flat();
  if (!toCompact.length) {
    return null;
  }

  const maxTranscriptTokens = transcriptBudget(options);
  const priorSummary = summaryIndex >= 0 && summary ? summary : null;
  const taskStart = splitTaskStart(messages, keptTailMessages);
  const splitTask = taskStart !== undefined;
  const taskContext = splitTask ? buildCompactionTaskContext(extractMessageText(taskStart)) : undefined;
  const effectivePrior = [priorSummary, taskContext].filter(Boolean).join('\n\n') || null;
  const degraded = buildDegradedTranscript(sliced.compactTurns, effectivePrior, maxTranscriptTokens);

  return {
    summarySystemPrompt: options.summarySystemPrompt ?? COMPACTION_SUMMARY_SYSTEM_PROMPT,
    messages: toCompact,
    keptTailMessages,
    untilMessageId: toCompact.at(-1)!.id,
    transcript: degraded.transcript,
    transcriptLevel: degraded.transcriptLevel,
    droppedTurnsCount: degraded.droppedTurnsCount,
    estimatedTranscriptTokens: estimateTextTokens(degraded.transcript),
    priorSummary,
    taskContext,
    splitTask,
  };
}

export function shrinkCompactionPlan(plan: CompactionPlan, maxTranscriptTokens: number): CompactionPlan {
  const prefix = [plan.priorSummary, plan.taskContext].filter(Boolean).join('\n\n') || null;
  const degraded = buildDegradedTranscript(groupIntoSteps(plan.messages), prefix, maxTranscriptTokens);
  return { ...plan, ...degraded, estimatedTranscriptTokens: estimateTextTokens(degraded.transcript) };
}

/** 将任意消息序列按预算降级格式化为摘要转录文本（供压缩与分支切换摘要复用）。 */
export function buildMessagesTranscript(
  messages: InternalMessage[],
  maxTranscriptTokens: number,
  priorSummary: string | null = null
): { transcript: string; transcriptLevel: TranscriptLevel; droppedTurnsCount: number } {
  return buildDegradedTranscript(groupIntoSteps(messages), priorSummary, maxTranscriptTokens);
}
