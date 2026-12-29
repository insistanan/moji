import type { SessionRepository } from '#agent/storage/session-repository.ts';

/**
 * 可恢复审批需要完整的保存、按运行/会话读取与原子领取能力。
 * 只有部分方法时退回内存审批，避免挂起成功却在提交决定时才报告找不到审批。
 */
export function supportsDurableApprovals<TState>(
  repo: SessionRepository<TState>
): repo is SessionRepository<TState> & Required<Pick<SessionRepository<TState>, (typeof approvalMethods)[number]>> {
  return approvalMethods.every((method) => typeof repo[method] === 'function');
}

const approvalMethods = [
  'savePendingApproval',
  'getPendingApproval',
  'getSessionPendingApproval',
  'claimPendingApproval',
] as const;
