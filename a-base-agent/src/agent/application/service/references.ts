/**
 * 参考资料的入参校验与装配上限。进程内 SDK 与 HTTP 共用这一份逻辑，
 * 避免两条入口对同一种输入给出不同结果。
 *
 * 只做形状与预算校验，不做业务判断：哪些资料允许进入会话历史由宿主决定。
 */
import type { ReferenceData, ReferencePolicy } from '#agent/protocol/reference.ts';
import { estimateReferenceTokens } from '#agent/runtime/context/reference-projection.ts';
import { AgentServiceError } from './service-error.ts';

/** 单条（含参考包装）的默认 token 上限。 */
const DEFAULT_REFERENCE_MAX_ITEM_TOKENS = 4_000;
/** 单次启动请求中全部参考资料的默认 token 上限。 */
const DEFAULT_REFERENCE_MAX_BATCH_TOKENS = 12_000;
/** 来源名长度上限，只约束形状，不解释其含义。 */
const MAX_REFERENCE_SOURCE_CHARS = 64;
/** 来源标识长度上限，允许携带版本。 */
const MAX_REFERENCE_KEY_CHARS = 128;
/** 单条正文长度上限，防止把整个数据集塞进一条资料。 */
const MAX_REFERENCE_TEXT_CHARS = 120_000;
/** 单批条数上限。 */
const MAX_REFERENCE_BATCH_ITEMS = 64;

/** 会话待投递资料的默认容量。 */
const DEFAULT_REFERENCE_MAX_PENDING_ITEMS = 128;
/** 待投递资料的默认最长等待时间：30 分钟。 */
const DEFAULT_REFERENCE_MAX_PENDING_AGE_MS = 30 * 60 * 1_000;

export interface ResolvedReferenceLimits {
  maxItemTokens: number;
  maxBatchTokens: number;
  maxPendingItems: number;
  maxPendingAgeMs: number;
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new Error(`Invalid reference policy ${name}`);
  }
  return resolved;
}

export function resolveReferenceLimits(policy: ReferencePolicy = {}): ResolvedReferenceLimits {
  const resolved = {
    maxItemTokens: positiveInteger(policy.maxItemTokens, DEFAULT_REFERENCE_MAX_ITEM_TOKENS, 'maxItemTokens'),
    maxBatchTokens: positiveInteger(policy.maxBatchTokens, DEFAULT_REFERENCE_MAX_BATCH_TOKENS, 'maxBatchTokens'),
    maxPendingItems: positiveInteger(policy.maxPendingItems, DEFAULT_REFERENCE_MAX_PENDING_ITEMS, 'maxPendingItems'),
    maxPendingAgeMs: positiveInteger(policy.maxPendingAgeMs, DEFAULT_REFERENCE_MAX_PENDING_AGE_MS, 'maxPendingAgeMs'),
  };
  if (resolved.maxBatchTokens < resolved.maxItemTokens) {
    throw new Error('Invalid reference policy: maxBatchTokens must be at least maxItemTokens');
  }
  return resolved;
}

function invalid(message: string): AgentServiceError {
  return new AgentServiceError('INVALID_REFERENCES', message, 400);
}

/** 单条资料的形状校验：来源、标识与正文都必须是有限长度的非空文本。 */
function readReferenceEntry(value: unknown, index: number): ReferenceData {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid(`第 ${index + 1} 条参考资料不是对象`);
  }
  const entry = value as Record<string, unknown>;
  if (typeof entry.source !== 'string' || !entry.source.trim()) {
    throw invalid(`第 ${index + 1} 条参考资料缺少来源 source`);
  }
  const source = entry.source.trim();
  if (source.length > MAX_REFERENCE_SOURCE_CHARS) {
    throw invalid(`第 ${index + 1} 条参考资料的来源名超过 ${MAX_REFERENCE_SOURCE_CHARS} 字符`);
  }
  if (/[\p{Cc}\p{Cs}]/u.test(source)) {
    throw invalid(`第 ${index + 1} 条参考资料的来源名包含控制字符或无效 Unicode`);
  }
  const key = readReferenceKey(entry.key, index);
  if (typeof entry.text !== 'string' || !entry.text.trim()) {
    throw invalid(`第 ${index + 1} 条参考资料缺少正文 text`);
  }
  if (entry.text.length > MAX_REFERENCE_TEXT_CHARS) {
    throw invalid(`第 ${index + 1} 条参考资料的正文超过 ${MAX_REFERENCE_TEXT_CHARS} 字符`);
  }
  // PostgreSQL 的 text 和 jsonb 不能无损保存 NUL 或孤立代理项，两种仓储在入参处统一拒绝。
  if (entry.text.includes('\0') || /\p{Cs}/u.test(entry.text)) {
    throw invalid(`第 ${index + 1} 条参考资料的正文包含空字符或无效 Unicode`);
  }
  return { source, ...(key !== undefined ? { key } : {}), text: entry.text };
}

function readReferenceKey(value: unknown, index: number): string | undefined {
  if (value === undefined) {
    return;
  }
  if (typeof value !== 'string' || !value.trim()) {
    throw invalid(`第 ${index + 1} 条参考资料的 key 必须是非空字符串`);
  }
  const key = value.trim();
  if (key.length > MAX_REFERENCE_KEY_CHARS) {
    throw invalid(`第 ${index + 1} 条参考资料的 key 超过 ${MAX_REFERENCE_KEY_CHARS} 字符`);
  }
  if (/[\p{Cc}\p{Cs}]/u.test(key)) {
    throw invalid(`第 ${index + 1} 条参考资料的 key 包含控制字符或无效 Unicode`);
  }
  return key;
}

/** 一条资料的批次标识键：同一来源的同名标识视为同一条资料。 */
export function referenceIdentity(reference: Pick<ReferenceData, 'source' | 'key'>): string | null {
  return reference.key === undefined ? null : `${reference.source}\u0000${reference.key}`;
}

/** 启动数组禁止重复键，追加允许同键同正文的幂等重试。两者共用形状和预算校验。 */
export function prepareReferenceBatch(input: unknown, limits: ResolvedReferenceLimits, mode: 'start' | 'append') {
  if (!Array.isArray(input) || (mode === 'append' && !input.length)) {
    throw invalid(mode === 'append' ? 'references 必须是非空数组' : 'references 必须是数组');
  }
  if (input.length > MAX_REFERENCE_BATCH_ITEMS) {
    throw invalid(`单批参考资料不能超过 ${MAX_REFERENCE_BATCH_ITEMS} 条`);
  }
  const seen = new Map<string, string>();
  const references: Array<ReferenceData & { tokenCount: number }> = [];
  let duplicates = 0;
  let batchTokens = 0;
  for (const [index, raw] of input.entries()) {
    const reference = readReferenceEntry(raw, index);
    const identity = referenceIdentity(reference);
    if (identity !== null) {
      const prior = seen.get(identity);
      if (prior !== undefined) {
        if (mode === 'start') {
          throw invalid(`第 ${index + 1} 条参考资料与同批前一条的来源和 key 重复`);
        }
        if (prior !== reference.text) {
          throw new AgentServiceError(
            'REFERENCE_CONFLICT',
            `第 ${index + 1} 条参考资料与同批前一条 key 相同但正文不同`,
            409
          );
        }
        duplicates++;
        continue;
      }
      seen.set(identity, reference.text);
    }
    const tokens = estimateReferenceTokens(reference.text);
    if (tokens > limits.maxItemTokens) {
      throw invalid(`第 ${index + 1} 条参考资料约 ${tokens} tokens，超过单条上限 ${limits.maxItemTokens}`);
    }
    batchTokens += tokens;
    if (batchTokens > limits.maxBatchTokens) {
      throw invalid(`本批参考资料超过单批上限 ${limits.maxBatchTokens} tokens`);
    }
    references.push({ ...reference, tokenCount: tokens });
  }
  return { references, duplicates };
}
