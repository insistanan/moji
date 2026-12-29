import type { ApprovalAction, ApprovalDecision, PendingApproval, SessionApprovalMode } from '#agent/protocol/types.ts';

export function allowsSessionGrant(mode?: SessionApprovalMode | null): boolean {
  return mode !== 'always_ask' && mode !== 'read_only';
}

/** 已挂起的请求保留单次批准能力，但不授予新档位禁止的会话授权。 */
export function effectiveApproval(decision: ApprovalDecision, mode?: SessionApprovalMode | null): ApprovalDecision {
  return decision === 'approved_session' && !allowsSessionGrant(mode) ? 'approved' : decision;
}

interface ApprovalResolution {
  decision: ApprovalDecision;
  feedback?: string;
}

/**
 * 在线审批与重启恢复共用的决定规则：先按同一次截止时间判超时，再按动作和会话授权能力裁决；
 * 只有拒绝才携带去除首尾空白后的反馈。
 */
export function decideApproval(
  request: Pick<PendingApproval, 'allowSessionAutoApprove' | 'expiresAt'>,
  action: ApprovalAction,
  rawFeedback?: string,
  now = Date.now()
): ApprovalResolution {
  if (request.expiresAt !== undefined && request.expiresAt <= now) {
    return { decision: 'timed_out' };
  }
  if (action === 'approve_session') {
    return { decision: request.allowSessionAutoApprove === false ? 'approved' : 'approved_session' };
  }
  if (action === 'approve_once') {
    return { decision: 'approved' };
  }
  const feedback = rawFeedback?.trim() || undefined;
  return { decision: 'denied', ...(feedback ? { feedback } : {}) };
}
