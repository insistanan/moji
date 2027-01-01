/** 工具输出截断，防止超长输出撑爆上下文窗口。 */
import { isHighSurrogate, isLowSurrogate } from '#agent/core/utf16.ts';
import type { ToolExecutionOutput, ToolResultPart } from '#agent/protocol/types.ts';

/** 单个工具输出的默认字符上限，超出部分由 truncateToolOutput 截断。 */
export const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 24_000;

/** 截断前缀时若恰好切在高低代理之间，回退 1 个码元以保留完整 UTF-8 字符。 */
function sliceHeadSafe(text: string, end: number): string {
  if (end <= 0) {
    return '';
  }
  if (end >= text.length) {
    return text;
  }
  if (isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    return text.slice(0, end - 1);
  }
  return text.slice(0, end);
}

/** 截断后缀时若起点落在低代理上，前移 1 个码元避开半个代理对。 */
function sliceTailSafe(text: string, start: number): string {
  if (start <= 0) {
    return text;
  }
  if (start >= text.length) {
    return '';
  }
  if (isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) {
    return text.slice(start + 1);
  }
  return text.slice(start);
}

interface OffloadedTextArtifactRef {
  artifactId: string;
  totalChars: number;
  totalLines?: number;
}

interface TruncateToolOutputOptions {
  /** 可选超长文本外置存储钩子；传入时在截断前落盘全文，并在截断提示和 metadata 中附带引用句柄。 */
  offloadText?: (fullText: string) => OffloadedTextArtifactRef;
}

/** 截断字符串中间部分：扣除提示开销后保留头部约 65% 与尾部约 35%，始终满足返回长度 <= maxChars。 */
export function truncateTextMiddle(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length <= maxChars) {
    return text;
  }
  const makeNotice = (omitted: number) =>
    `\n\n...[Output truncated: omitted ${omitted} of ${text.length} chars]...\n\n`;
  const contentBudget = maxChars - makeNotice(text.length).length;
  if (contentBudget <= 0) {
    return sliceHeadSafe(text, maxChars);
  }
  const headChars = Math.floor(contentBudget * 0.65);
  const tailChars = contentBudget - headChars;
  const head = sliceHeadSafe(text, headChars);
  const tail = sliceTailSafe(text, text.length - tailChars);
  const omitted = text.length - head.length - tail.length;
  const notice = makeNotice(omitted);
  return `${head}${notice}${tail}`;
}

/**
 * 截断工具输出的文本部分，使文本总字符数不超过 maxChars（maxChars <= 0 表示不截断）。
 * 配置 offloadText 时同步外置完整文本并在截断提示及 metadata 中附带 artifactId。
 */
export function truncateToolOutput(
  output: ToolExecutionOutput,
  maxChars = DEFAULT_MAX_TOOL_OUTPUT_CHARS,
  options?: TruncateToolOutputOptions
): ToolExecutionOutput {
  if (maxChars <= 0) {
    return output;
  }

  let totalTextChars = 0;
  for (const part of output.content) {
    if (part.type === 'text') {
      totalTextChars += part.text.length;
    }
  }
  if (totalTextChars <= maxChars) {
    return output;
  }

  const textParts = output.content.filter((p): p is Extract<ToolResultPart, { type: 'text' }> => p.type === 'text');
  const offloadRef = options?.offloadText?.(textParts.map((part) => part.text).join('\n\n'));
  const prefix = formatArtifactPrefix(offloadRef, maxChars);
  let remainingChars = Math.floor(maxChars) - prefix.length;
  let remainingParts = textParts.length;

  const nextContent: ToolResultPart[] = output.content.map((part) => {
    if (part.type !== 'text') {
      return part;
    }
    const budget = Math.floor(remainingChars / remainingParts--);
    const text = budget === 0 ? '' : truncateTextMiddle(part.text, budget);
    remainingChars -= text.length;
    return {
      type: 'text',
      text: remainingParts === textParts.length - 1 ? prefix + text : text,
    };
  });

  return {
    ...output,
    content: nextContent,
    metadata: {
      ...(output.metadata ?? {}),
      truncated: true,
      originalTextChars: totalTextChars,
      ...(offloadRef
        ? {
            offloadedArtifactId: offloadRef.artifactId,
            offloadedChars: offloadRef.totalChars,
            ...(offloadRef.totalLines !== undefined ? { offloadedLines: offloadRef.totalLines } : {}),
          }
        : {}),
    },
  };
}

function formatArtifactPrefix(offloadRef: OffloadedTextArtifactRef | undefined, maxChars: number): string {
  if (!offloadRef) {
    return '';
  }
  // 引用占用全局预算，避免多段短文本均分后没有任何一段容得下句柄。
  const reference = `[Output truncated: artifact=${offloadRef.artifactId} range=0..${offloadRef.totalChars}]\n`;
  if (reference.length <= maxChars) {
    return reference;
  }
  return offloadRef.artifactId.length <= maxChars ? offloadRef.artifactId : '';
}
