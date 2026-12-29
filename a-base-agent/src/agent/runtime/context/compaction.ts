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

/**
 * 按指定抽脂降级等级格式化单条消息；返回 null 表示该等级下整条消息被剥离。
 * 参考消息不是用户指令：USER_ONLY 会跳过它，其余等级也标明来源并用参考包装，避免摘要把资料当作用户要求。
 */
function formatMessageAtLevel(message: InternalMessage, level: 0 | 1 | 2 | 3): string | null {
  if (level === 3 && !isUserInputMessage(message)) {
    return null;
  }

  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === 'text') {
      if (block.text.trim()) {
        parts.push(block.text);
      }
      continue;
    }
    if (block.type === 'image') {
      parts.push('[图片]');
      continue;
    }
    if (block.type === 'thinking') {
      continue;
    }
    if (level === 3) {
      continue;
    }
    if (block.type === 'tool_call') {
      const argsJson = JSON.stringify(block.input ?? {});
      parts.push(`[调用 ${block.name}: ${argsJson}]`);
      continue;
    }
    if (block.type === 'tool_result') {
      if (level === 2) {
        parts.push(`[${block.toolName}: 输出已省略${block.isError ? ' (错误)' : ''}]`);
        continue;
      }
      const rawText = block.content.map((part) => (part.type === 'text' ? part.text : '[图片]')).join(' ');
      const rendered = level === 1 ? clipMiddleText(rawText) : rawText;
      parts.push(`[${block.toolName}: ${rendered}]`);
    }
  }

  if (parts.length === 0) {
    return null;
  }
  if (message.reference) {
    return `reference: ${wrapReferenceData(`来源: ${describeReference(message)}\n${parts.join('\n')}`)}`;
  }
  return `${message.role}: ${parts.join('\n')}`;
}

/** 按完整回合把待压缩部分与 Keep Tail（黄金尾巴）切分开。 */
function selectCompactAndTailTurns(
  turns: InternalMessage[][],
  options: PrepareCompactionOptions
): { compactTurns: InternalMessage[][]; tailTurns: InternalMessage[][] } | null {
  if (options.mode === 'overflow' && options.keepTailTokens === 0 && turns.flat().length > 1) {
    const pending = new Set<string>();
    for (const message of turns.flat()) {
      trackPendingToolCalls(message, pending);
    }
    if (!pending.size) {
      return { compactTurns: turns, tailTurns: [] };
    }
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

/** 将一批完整回合格式化为指定等级的文本块数组（每个回合一段，便于 Level 4 按回合丢弃）。 */
function formatTurnsAtLevel(turns: InternalMessage[][], level: 0 | 1 | 2 | 3): string[] {
  const blocks: string[] = [];
  for (const turn of turns) {
    const msgTexts = turn.map((msg) => formatMessageAtLevel(msg, level)).filter((txt): txt is string => Boolean(txt));
    if (msgTexts.length > 0) {
      blocks.push(msgTexts.join('\n\n'));
    }
  }
  return blocks;
}

/** 从 Level 0 到 Level 4 逐级缩减；摘要服务仍须核对完整请求的输入容量。 */
function buildDegradedTranscript(
  compactTurns: InternalMessage[][],
  priorSummary: string | null,
  maxTranscriptTokens: number
): { transcript: string; transcriptLevel: TranscriptLevel; droppedTurnsCount: number } {
  const prefix = priorSummary ? `[既有摘要]\n${priorSummary}` : '';
  const assemble = (turnBlocks: string[]) => {
    const body = turnBlocks.join('\n\n');
    if (!prefix) {
      return body;
    }
    return body ? `${prefix}\n\n${body}` : prefix;
  };

  const levels: Array<0 | 1 | 2> = compactTurns.map(() => 0);
  const render = () => assemble(compactTurns.flatMap((turn, index) => formatTurnsAtLevel([turn], levels[index]!)));
  let candidate = render();
  if (candidate && estimateTextTokens(candidate) <= maxTranscriptTokens) {
    return { transcript: candidate, transcriptLevel: 0, droppedTurnsCount: 0 };
  }
  // 同一等级先缩最旧步骤，较新的工具证据尽量保持原文。
  for (const level of [1, 2] as const) {
    for (let index = 0; index < compactTurns.length; index++) {
      levels[index] = level;
      candidate = render();
      if (candidate && estimateTextTokens(candidate) <= maxTranscriptTokens) {
        return { transcript: candidate, transcriptLevel: level, droppedTurnsCount: 0 };
      }
    }
  }

  // USER_ONLY 约束整段转录，不能在较新的步骤中保留助手回答或参考资料。
  let remainingBlocks = formatTurnsAtLevel(compactTurns, 3);
  candidate = assemble(remainingBlocks);
  if (candidate && estimateTextTokens(candidate) <= maxTranscriptTokens) {
    return { transcript: candidate, transcriptLevel: 3, droppedTurnsCount: 0 };
  }

  // Level 4 (OMITTED)：从最早完整回合开始淘汰，直到装入预算。
  if (remainingBlocks.length === 0) {
    remainingBlocks = formatTurnsAtLevel(compactTurns, 2);
  }
  let droppedTurnsCount = 0;

  while (remainingBlocks.length > 1 && estimateTextTokens(assemble(remainingBlocks)) > maxTranscriptTokens) {
    remainingBlocks.shift();
    droppedTurnsCount += 1;
  }

  let transcript = assemble(remainingBlocks);

  // 单条指令或既有摘要本身超预算时明确标记省略，并严格计入省略标记的长度。
  if (estimateTextTokens(transcript) > maxTranscriptTokens) {
    const fitText = (text: string, budget: number) => {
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
    };
    const maxChars = maxTranscriptTokens * 3;
    const effectivePrefix = prefix ? fitText(prefix, Math.min(prefix.length, Math.floor(maxChars * 0.45))) : '';
    const separator = effectivePrefix ? '\n\n' : '';
    const bodyBudgetChars = Math.max(0, maxChars - effectivePrefix.length - separator.length);
    const rawBody = remainingBlocks.join('\n\n');
    transcript = (effectivePrefix + separator + fitText(rawBody, bodyBudgetChars)).slice(0, maxChars);
  }

  return { transcript, transcriptLevel: 4, droppedTurnsCount };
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
  if (options.summarySystemPrompt !== undefined && !options.summarySystemPrompt.trim()) {
    throw new Error('压缩摘要提示词不能为空');
  }
  for (const key of ['maxTranscriptTokens', 'keepTailTokens'] as const) {
    const value = options[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < (key === 'maxTranscriptTokens' ? 1 : 0))) {
      throw new Error(`Invalid compaction ${key}`);
    }
  }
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

  const maxTranscriptTokens =
    options.maxTranscriptTokens ??
    (options.contextWindow
      ? Math.max(
          1,
          modelInputBudget(options.contextWindow, undefined, options) -
            estimateTextTokens(options.summarySystemPrompt ?? COMPACTION_SUMMARY_SYSTEM_PROMPT) -
            14
        )
      : DEFAULT_MAX_COMPACTION_INPUT_TOKENS);

  const priorSummary = summaryIndex >= 0 && summary ? summary : null;
  const firstKeptIndex = keptTailMessages.length
    ? messages.findIndex((message) => message.id === keptTailMessages[0]?.id)
    : messages.length - 1;
  const taskStart = messages
    .slice(0, firstKeptIndex + 1)
    .reverse()
    .find(isUserInputMessage);
  const splitTask = !startsWithUserInput(keptTailMessages) && taskStart !== undefined;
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
