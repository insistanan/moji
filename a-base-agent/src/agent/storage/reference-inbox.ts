import type { ReferenceInboxSkipReason, ReferenceInboxStatus, ReferenceInboxSummary } from '#agent/protocol/types.ts';
import {
  ReferenceInboxRepositoryError,
  type CommitReferenceInboxRequest,
  type EnqueueReferenceInboxRequest,
  type ReferenceInboxItem,
} from './session-repository.ts';

export interface ReferenceAnchorRow {
  run_id: string | null;
  status: string | null;
  branch_version: number | string | null;
  current_version: number | string;
}

/** 即使切回原分支，消息还在活动路径上也不能证明召回任务属于当前代次。 */
export function requireAnchorRun(anchor: ReferenceAnchorRow | undefined, requestedRunId?: string) {
  if (!anchor) {
    throw new ReferenceInboxRepositoryError('REFERENCE_ANCHOR_NOT_FOUND', '参考资料锚点不存在');
  }
  if (requestedRunId !== undefined && requestedRunId !== anchor.run_id) {
    throw new ReferenceInboxRepositoryError('REFERENCE_RUN_MISMATCH', '参考资料来源运行与锚点不匹配');
  }
  if (!anchor.run_id || anchor.branch_version === null || anchor.branch_version !== anchor.current_version) {
    throw new ReferenceInboxRepositoryError('REFERENCE_ANCHOR_STALE', '请使用当前分支运行产生的消息作为锚点');
  }
  if (anchor.status === 'failed' || anchor.status === 'cancelled') {
    throw new ReferenceInboxRepositoryError('REFERENCE_ANCHOR_STALE', '参考资料来源运行已经失败或取消');
  }
  return { sourceRunId: anchor.run_id, branchVersion: Number(anchor.current_version) };
}

export function validateInboxCommit({
  sessionId,
  runId,
  trailingMessages,
  expectedLeafId,
}: CommitReferenceInboxRequest): void {
  if (trailingMessages.some((message) => message.sessionId !== sessionId || message.runId !== runId)) {
    throw new Error('Message batch must belong to one session and run');
  }
  const parentId = trailingMessages[0]?.parentId;
  if (parentId !== undefined && parentId !== expectedLeafId) {
    throw new Error('Reference batch must extend the active branch');
  }
}

/** SQLite 返回整数，PostgreSQL 的 bigint 在驱动中为字符串。 */
export interface ReferenceInboxRow {
  id: string;
  session_id: string;
  anchor_message_id: string;
  source_run_id: string | null;
  branch_version: string | number;
  source: string;
  reference_key: string | null;
  text: string;
  token_count: number;
  received_order: string | number;
  created_at: string | number;
  expires_at: string | number;
  status: ReferenceInboxItem['status'];
  reason: NonNullable<ReferenceInboxItem['reason']> | null;
  committed_message_id: string | null;
}

export function mapReferenceInbox(row: ReferenceInboxRow): ReferenceInboxItem {
  return {
    id: row.id,
    sessionId: row.session_id,
    anchorMessageId: row.anchor_message_id,
    ...(row.source_run_id !== null ? { sourceRunId: row.source_run_id } : {}),
    branchVersion: Number(row.branch_version),
    source: row.source,
    ...(row.reference_key !== null ? { key: row.reference_key } : {}),
    text: row.text,
    tokenCount: row.token_count,
    receivedOrder: Number(row.received_order),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    status: row.status,
    ...(row.reason !== null ? { reason: row.reason } : {}),
    ...(row.committed_message_id !== null ? { committedMessageId: row.committed_message_id } : {}),
  };
}

export type ReferenceIdentityRow = Pick<ReferenceInboxRow, 'source' | 'reference_key' | 'text'>;

/** 在写事务中判定整批。历史已移出有效窗口时，仍需识别同一锚点的传输重试。 */
export function selectReferencesToEnqueue(
  request: EnqueueReferenceInboxRequest,
  pending: ReferenceIdentityRow[],
  receipts: ReferenceIdentityRow[]
) {
  const known = new Map(request.effectiveReferences.map((item) => [`${item.source}\u0000${item.key}`, item.text]));
  for (const row of pending) {
    if (row.reference_key !== null) {
      known.set(`${row.source}\u0000${row.reference_key}`, row.text);
    }
  }
  const received = new Map(receipts.map((row) => [`${row.source}\u0000${row.reference_key}`, row.text]));
  const records: Array<EnqueueReferenceInboxRequest['items'][number] & { duplicate: boolean }> = [];
  let queued = 0;
  for (const item of request.items) {
    const identity = item.key === undefined ? null : `${item.source}\u0000${item.key}`;
    if (identity !== null) {
      const prior = received.get(identity) ?? known.get(identity);
      if (prior !== undefined && prior !== item.text) {
        throw new ReferenceInboxRepositoryError('REFERENCE_CONFLICT', '同一来源和 key 已存在不同正文');
      }
      if (received.has(identity)) {
        continue;
      }
      received.set(identity, item.text);
      if (prior !== undefined) {
        // 首次命中其他锚点或有效窗口，持久化去重回执，防止压缩后旧请求重新入队。
        records.push({ ...item, duplicate: true });
        continue;
      }
    }
    records.push({ ...item, duplicate: false });
    queued++;
  }
  if (pending.length + queued > request.maxPendingItems) {
    throw new ReferenceInboxRepositoryError('REFERENCE_INBOX_FULL', '参考资料收件箱容量不足');
  }
  return { records, queued, duplicates: request.items.length - queued };
}

/** 聚合输入的一行：一条收件箱记录的最小可观测字段。 */
interface ReferenceInboxSummaryRow {
  status: ReferenceInboxStatus;
  reason: ReferenceInboxSkipReason | null;
  tokenCount: number;
  createdAt: number;
}

/** 参考收件箱的可观测聚合：不读取也不复制资料正文，SQLite 与 PostgreSQL 共用同一口径。 */
export function summarizeReferenceInboxRows(
  rows: readonly ReferenceInboxSummaryRow[],
  now: number
): ReferenceInboxSummary {
  const summary: ReferenceInboxSummary = {
    pending: 0,
    pendingTokens: 0,
    oldestPendingAgeMs: null,
    counts: { pending: 0, committed: 0, expired: 0, stale: 0, skipped: 0 },
    reasons: {},
  };
  let oldestCreatedAt: number | null = null;
  for (const row of rows) {
    summary.counts[row.status] += 1;
    if (row.reason !== null) {
      summary.reasons[row.reason] = (summary.reasons[row.reason] ?? 0) + 1;
    }
    if (row.status !== 'pending') {
      continue;
    }
    summary.pending += 1;
    summary.pendingTokens += row.tokenCount;
    oldestCreatedAt = oldestCreatedAt === null ? row.createdAt : Math.min(oldestCreatedAt, row.createdAt);
  }
  // 只报告待投递项的等待时长；已结束条目的耗时没有诊断价值，也避免误读为仍在等待。
  summary.oldestPendingAgeMs = oldestCreatedAt === null ? null : Math.max(0, now - oldestCreatedAt);
  return summary;
}
