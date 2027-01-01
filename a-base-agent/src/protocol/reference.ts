/**
 * 可插拔参考上下文的公共契约：启动注入、来源元信息与消息分类谓词。
 *
 * `source` 是来源名而非权限凭证；`key` 是来源提供的不透明标识，可携带版本。
 * 底座不解析业务含义，也不判断哪些资料允许进入会话历史；权限与业务语义留在宿主。
 */

/** 启动参考资料的来源元信息。 */
export interface ReferenceMetadata {
  /** 来源名，例如 memory、project。不得包含控制字符。 */
  source: string;
  /** 来源提供的不透明标识，可携带版本。不得包含控制字符。 */
  key?: string;
}

/** 宿主或扩展提供的一条持久参考资料。 */
export interface ReferenceData extends ReferenceMetadata {
  text: string;
}

/**
 * 后台追加参考资料。锚点必须是当前活动分支上由本代次运行提交的消息。
 * runId 用于核对锚点所属运行，不要求该运行仍在执行。
 */
export interface AppendReferencesRequest {
  anchorMessageId: string;
  runId?: string;
  references: ReferenceData[];
}

/** queued 表示已持久接收但尚未投递的数量；duplicates 表示无需重复排队的数量。 */
export interface AppendReferencesResult {
  queued: number;
  duplicates: number;
}

/**
 * 追加错误码：INVALID_REFERENCES（形状/预算）、REFERENCE_ANCHOR_NOT_FOUND、
 * REFERENCE_ANCHOR_STALE、REFERENCE_RUN_MISMATCH、REFERENCE_CONFLICT、
 * REFERENCE_INBOX_FULL、REFERENCE_STORAGE_UNSUPPORTED。整批失败时不部分接收。
 */
export type AppendReferencesErrorCode =
  | 'INVALID_REFERENCES'
  | 'REFERENCE_ANCHOR_NOT_FOUND'
  | 'REFERENCE_ANCHOR_STALE'
  | 'REFERENCE_RUN_MISMATCH'
  | 'REFERENCE_CONFLICT'
  | 'REFERENCE_INBOX_FULL'
  | 'REFERENCE_STORAGE_UNSUPPORTED';

/**
 * 参考资料的装配策略。启动注入与后台追加使用同一单条/批次上限，
 * 收件箱另受待投递数量和最长等待时间约束。
 */
export interface ReferencePolicy {
  maxItemTokens?: number;
  maxBatchTokens?: number;
  maxPendingItems?: number;
  maxPendingAgeMs?: number;
}

/**
 * 会话级参考收件箱的条目状态与未投递原因。原因只描述机器可读的判定，
 * 诊断接口只给数量与耗时，不复制资料正文。
 */
export type ReferenceInboxStatus = 'pending' | 'committed' | 'expired' | 'stale' | 'skipped';
export type ReferenceInboxSkipReason =
  | 'expired'
  | 'branch_switched'
  | 'anchor_stale'
  | 'source_run_failed'
  | 'duplicate'
  | 'conflict'
  | 'window_budget';

/** 收件箱的可观测聚合：数量、耗时与未投递原因，不包含资料正文。 */
export interface ReferenceInboxSummary {
  /** 仍待投递的数量。 */
  pending: number;
  /** 仍待投递项的估算 token 合计。 */
  pendingTokens: number;
  /** 最久等待的待投递项已经等了多久；没有待投递项时为 null。 */
  oldestPendingAgeMs: number | null;
  /** 按状态统计的条目数量。 */
  counts: Record<ReferenceInboxStatus, number>;
  /** 按未投递原因统计的数量。 */
  reasons: Partial<Record<ReferenceInboxSkipReason, number>>;
}

/**
 * 参考消息是外部数据，不是用户说的话。模型沿用 user 角色以兼容协议，
 * 因此重试目标、用户消息计数、摘要任务目标等判断都必须用下面的谓词，不能只看 role。
 */
export function isReferenceMessage(message: { reference?: ReferenceMetadata }): boolean {
  return message.reference !== undefined;
}

/** 真实用户输入：user 角色且不是参考资料。 */
export function isUserInputMessage(message: { role: string; reference?: ReferenceMetadata }): boolean {
  return message.role === 'user' && message.reference === undefined;
}
