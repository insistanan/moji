/**
 * 审批协调器：为需要人工确认的工具调用挂起 Promise，等待用户决定、超时或运行被中止后再继续。
 * 同一运行同一时间只允许一个待审批项；审批通过 runId 与 toolCallId 成对定位。
 */
import type { ApprovalAction, ApprovalDecision, PendingApproval } from '#agent/protocol/types.ts';
import { type ApprovalOutcome, RunSuspendedForApprovalError } from '#agent/runtime/tools/tool-executor.ts';
import { AgentServiceError } from '#agent/application/service/service-error.ts';
import { decideApproval } from './approval-rules.ts';

/** 待审批条目：请求快照、结算函数与静默挂起函数。 */
interface ApprovalEntry {
  request: PendingApproval;
  settle: (decision: ApprovalDecision, feedback?: string) => Promise<void>;
  suspend: () => void;
}

/** 管理待审批请求（按 runId 索引）。结果可能是用户批准（单次/会话级）或拒绝（附纠偏意见）、超时或运行中止。 */
export class ApprovalBroker {
  // runId → 待审批条目
  private entries = new Map<string, ApprovalEntry>();
  readonly timeoutMs: number;
  // 返回实际生效的决定，确保回调结果与已发布事件一致。
  private onResolved: (
    request: PendingApproval,
    decision: ApprovalDecision,
    feedback?: string
  ) => ApprovalDecision | Promise<ApprovalDecision>;

  constructor(timeoutMs: number, onResolved: ApprovalBroker['onResolved']) {
    // Node 会把超出定时器上限的等待缩短为 1 ms，导致在线审批早于持久期限结束。
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) {
      throw new Error('Invalid approval timeout: expected 0 to 2147483647 integer milliseconds');
    }
    this.timeoutMs = timeoutMs;
    this.onResolved = onResolved;
  }

  /** 挂起一次审批：批准时返回 approved: true（及 scope），拒绝/超时/中止时返回 approved: false（及可选 feedback）。 */
  request(request: PendingApproval, signal: AbortSignal): Promise<Exclude<ApprovalOutcome, boolean>> {
    if (this.entries.has(request.runId)) {
      throw new Error('A run already has a pending approval');
    }
    return new Promise<Exclude<ApprovalOutcome, boolean>>((resolve, reject) => {
      // 保证每次审批只结算一次（用户、超时、中止可能先后触发）
      let settled = false;
      const pending = { ...request };
      const { expiresAt } = pending;
      let timer: ReturnType<typeof setTimeout> | undefined;
      /** 结算：清理定时器与中止监听，移除条目，再通知 onResolved；回调抛错时以 reject 返回。 */
      const settle = async (decision: ApprovalDecision, feedback?: string) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        signal.removeEventListener('abort', onAbort);
        this.entries.delete(request.runId);
        try {
          const final = await this.onResolved(pending, decision, feedback);
          const approved = final === 'approved' || final === 'approved_session';
          resolve({
            approved,
            scope: final === 'approved_session' ? 'session' : 'once',
            ...(feedback ? { feedback } : {}),
          });
        } catch (error) {
          reject(error);
          if (decision !== 'cancelled' && decision !== 'timed_out') {
            throw error;
          }
        }
      };
      const suspend = () => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        signal.removeEventListener('abort', onAbort);
        this.entries.delete(request.runId);
        reject(new RunSuspendedForApprovalError());
      };
      // 运行被中止（用户取消或服务关闭）时结算为 cancelled
      const onAbort = () => settle('cancelled');
      // 仅当有截止时间时才设超时计时器；无截止时间表示无限等待人工确认
      if (expiresAt !== undefined) {
        timer = setTimeout(() => settle('timed_out'), Math.max(0, expiresAt - Date.now()));
      }
      this.entries.set(request.runId, { request: pending, settle, suspend });
      signal.addEventListener('abort', onAbort, { once: true });
      // 信号在注册之前已中止时立即结算
      if (signal.aborted) {
        onAbort();
      }
    });
  }

  /** 判断某运行当前是否存在内存挂起审批。 */
  hasPending(runId: string): boolean {
    return this.entries.has(runId);
  }

  /** 优雅停机保留持久审批时调用：清理内存挂起但不结算、不清除数据库待审批快照。 */
  suspendPending(canResume: (runId: string) => boolean): void {
    for (const [runId, entry] of this.entries) {
      if (canResume(runId)) {
        entry.suspend();
      }
    }
  }

  /** 返回待审批项的副本，供快照使用；没有待审批项时返回 null。 */
  getPending(runId: string): PendingApproval | null {
    const entry = this.entries.get(runId);
    return entry ? structuredClone(entry.request) : null;
  }

  /** 只接收服务入口规范化后的动作；runId 或 toolCallId 不匹配时抛出 404。 */
  async approve(
    runId: string,
    toolCallId: string,
    resolution: { decision: ApprovalAction; feedback?: string }
  ): Promise<void> {
    const entry = this.entries.get(runId);
    if (!entry || entry.request.toolCallId !== toolCallId) {
      throw new AgentServiceError('APPROVAL_NOT_FOUND', '未找到对应的待审批工具调用', 404);
    }
    const resolved = decideApproval(entry.request, resolution.decision, resolution.feedback);
    await entry.settle(resolved.decision, resolved.feedback);
  }
}
