/**
 * token 用量、上下文测量与模型调用账目，以及把各供应商口径归一成 inclusive 的逻辑。
 */
import type { ProtocolFamily } from './model-config.ts';

/** 模型调用归属分类的可枚举取值。 */
export const MODEL_CALL_KINDS = ['primary', 'compaction', 'shadow_compaction'] as const;
export type ModelCallKind = (typeof MODEL_CALL_KINDS)[number];

/** token 用量。cache* 与 reasoningTokens 为可选字段，仅在上游返回时存在。 */
export interface TokenUsage {
  /** 新记录包含所有输入（包括缓存）；旧供应商记录由 usage.ts 归一化。 */
  inputTokens: number;
  outputTokens: number;
  /** input/output 已包含缓存/思考子集，避免旧记录迁移时重复累加。 */
  accounting?: 'inclusive';
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export interface ContextMeasurement {
  prefixHash: string;
  estimatedInputTokens?: number;
  maxOutputTokens?: number;
  imageCount?: number;
  imageBytes?: number;
  /** 图片请求的上游输入量异常，后续不再回放这批图片。 */
  imageUsageSpike?: boolean;
  route: string;
  model: string;
  protocol: ProtocolFamily;
}

export interface ContextUsageEstimate {
  tokens: number;
  measuredTokens: number;
  estimatedTokens: number;
  measurementMessageId?: string;
}

export interface ContextPolicy {
  /** 压缩预留比例，默认 0.15；与单次输出上限无关。 */
  reserveRatio?: number;
  /** 固定预留量，与比例预留取较大值。 */
  reserveTokens?: number;
  keepRecentTokens?: number;
  summaryMaxTokens?: number;
  /** 每次请求的图片数量、解码后文件字节数与视觉 token 估算上限。 */
  maxImages?: number;
  maxImageBytes?: number;
  maxImageTokens?: number;
  /** 普通文本连续截断时最多续写两次；设 0 可禁用。 */
  maxOutputContinuations?: number;
}

export interface ModelCallRecord {
  id: string;
  sessionId: string;
  runId: string | null;
  rootRunId: string | null;
  /** 模型调用的归属分类：主运行、正式压缩、影子压缩预计算。 */
  kind: ModelCallKind;
  model: string;
  protocol: ProtocolFamily;
  status: 'completed' | 'failed' | 'cancelled';
  /** null 表示供应商未报告；不能用估算冒充实际消耗。 */
  usage: TokenUsage | null;
  /** false 表示只拿到流中途的测量，预算仍须估算未报告部分。 */
  usageComplete?: boolean;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  maxOutputTokens: number;
  startedAt: number;
  endedAt: number;
  error?: string;
}

export interface ModelCallQuery {
  sessionId?: string;
  includeDescendants?: boolean;
  runId?: string;
  rootRunId?: string;
  kind?: ModelCallRecord['kind'];
  after?: number;
  limit?: number;
}

export interface ModelCallPage {
  calls: Array<ModelCallRecord & { cursor: number }>;
  nextCursor: number;
  hasMore: boolean;
  /** 全部筛选结果的实际用量，不局限于当前页。 */
  totalUsage: TokenUsage;
  unreportedCalls: number;
}

/** 厂商字段的子集关系在这里转换一次；累计用量始终采用 inclusive 口径。 */
export function normalizeUsage(usage: TokenUsage, protocol?: ProtocolFamily): TokenUsage {
  for (const value of [
    usage.inputTokens,
    usage.outputTokens,
    usage.cacheReadTokens,
    usage.cacheWriteTokens,
    usage.reasoningTokens,
  ]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new Error('Invalid model token usage');
    }
  }
  if (usage.accounting === 'inclusive') {
    return { ...usage };
  }
  return {
    ...usage,
    inputTokens:
      usage.inputTokens + (protocol === 'messages' ? (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) : 0),
    outputTokens: usage.outputTokens + (protocol === 'gemini' ? (usage.reasoningTokens ?? 0) : 0),
    accounting: 'inclusive',
  };
}

export function addUsage(total: TokenUsage, usage: TokenUsage): void {
  const normalized = normalizeUsage(usage);
  total.inputTokens += normalized.inputTokens;
  total.outputTokens += normalized.outputTokens;
  total.accounting = 'inclusive';
  for (const key of ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const) {
    if (normalized[key] !== undefined) {
      total[key] = (total[key] ?? 0) + normalized[key]!;
    }
  }
}

export function usageTokens(usage: TokenUsage): number {
  return usage.inputTokens + usage.outputTokens;
}
