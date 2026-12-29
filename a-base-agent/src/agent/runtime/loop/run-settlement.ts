import type { AgentError, AgentEvent, AgentEventEnvelope, TokenUsage } from '#agent/protocol/types.ts';
import type { SessionRepository } from '#agent/storage/session-repository.ts';

type TerminalEvent = Extract<AgentEvent, { type: 'run_finished' | 'run_error' }>;
type RunOutcome = {
  runId: string;
  status: 'completed' | 'cancelled' | 'failed';
  totalUsage: TokenUsage;
  activeDurationMs?: number;
  error?: AgentError;
};

/** 运行记录是终态依据。写入失败交给调用方，写入后的通知独立尝试，缺失的事件由仓储重启时补齐。 */
export async function settleRun<TState>(
  repo: Pick<SessionRepository<TState>, 'finishRun' | 'appendRunEventWithSessionEvent'>,
  sessionId: string,
  outcome: RunOutcome,
  publish: (event: TerminalEvent, committed: AgentEventEnvelope<TState>) => void | Promise<void>
): Promise<void> {
  const { runId, status, totalUsage, error } = outcome;
  await repo.finishRun(runId, status, totalUsage, error);

  async function notify(event: TerminalEvent) {
    let committed: AgentEventEnvelope<TState>;
    try {
      committed = await repo.appendRunEventWithSessionEvent(sessionId, runId, event);
    } catch (cause) {
      console.error(`[AgentRuntime] 运行 ${runId} 追加 ${event.type} 失败`, cause);
      return;
    }
    try {
      await publish(event, committed);
    } catch (cause) {
      console.error(`[AgentRuntime] 运行 ${runId} 广播 ${event.type} 失败`, cause);
    }
  }

  if (error) {
    await notify({ type: 'run_error', runId, error });
  }
  const activeDurationMs = outcome.activeDurationMs;
  await notify({
    type: 'run_finished',
    runId,
    status,
    totalUsage,
    ...(activeDurationMs !== undefined && { activeDurationMs: Math.round(activeDurationMs) }),
  });
}
