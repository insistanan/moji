import type { AgentEvent, BackgroundTaskRecord, ModelSelection, SessionRecord } from '#agent/protocol/types.ts';
import type { TaskWakeQueue, PendingTaskWake } from './task-wake-queue.ts';
import type { LaunchedRun } from '#agent/application/service/run-lifecycle.ts';
import type { SessionActivity } from '#agent/application/service/session-activity.ts';

/**
 * 分支感知的任务唤醒协调器：判定唤醒是否落在当前激活分支、选择交付方式（新运行 / 运行中插话），
 * 并负责唤醒失败的上报。通过窄接口查询当前操作、尝试启动运行与发布事件，不持有会话互斥守卫。
 */
interface TaskWakeCoordinatorDeps<TState> {
  taskWakes: TaskWakeQueue;
  activity: Pick<SessionActivity<TState>, 'operation' | 'run' | 'isBusy' | 'isManagedChild' | 'lastModel'>;
  isClosed: () => boolean;
  getSession: (sessionId: string) => Promise<SessionRecord<TState> | null>;
  getActiveBranchMessageIds: (sessionId: string) => Promise<Set<string>>;
  publish: (sessionId: string, event: AgentEvent<TState>) => Promise<void>;
  launchWakeRun: (sessionId: string, selection: ModelSelection) => Promise<LaunchedRun<TState>>;
}

export function createTaskWakeCoordinator<TState>(deps: TaskWakeCoordinatorDeps<TState>) {
  async function eligibleTaskWakes(sessionId: string, mode: 'turn' | 'wake'): Promise<PendingTaskWake[]> {
    return deps.taskWakes.eligible(sessionId, () => deps.getActiveBranchMessageIds(sessionId), mode);
  }

  async function routeTaskWake(task: BackgroundTaskRecord): Promise<void> {
    if (deps.isClosed()) {
      return;
    }
    const { sessionId, id: taskId } = task;
    const op = deps.activity.operation(sessionId);
    const branchContainsOrigin = await deps.taskWakes.isOnBranch(
      sessionId,
      taskId,
      async () => await deps.getActiveBranchMessageIds(sessionId)
    );
    if (!branchContainsOrigin || op?.kind === 'compact') {
      await deps.publish(sessionId, {
        type: 'task_wake_deferred',
        sessionId,
        taskId,
        reason: branchContainsOrigin ? 'compaction' : 'branch',
      });
      return;
    }
    if (op?.kind === 'run') {
      const activeRun = deps.activity.run(op.id);
      if (activeRun && !activeRun.controller.signal.aborted) {
        await deps.publish(sessionId, { type: 'task_wake_queued', sessionId, taskId, mode: 'steer', runId: op.id });
      }
      return;
    }
    await drainPendingWakes(sessionId);
  }

  async function drainPendingWakes(sessionId: string): Promise<void> {
    if (deps.isClosed() || deps.activity.isBusy(sessionId) || deps.activity.isManagedChild(sessionId)) {
      return;
    }
    const queued = await eligibleTaskWakes(sessionId, 'wake');
    if (!queued.length) {
      return;
    }
    const selection =
      [...queued].reverse().find((item) => item.selection)?.selection ?? deps.activity.lastModel(sessionId) ?? {};

    let started: LaunchedRun<TState>;
    try {
      started = await deps.launchWakeRun(sessionId, selection);
    } catch (err) {
      await reportTaskWakeFailure(
        sessionId,
        queued.map((item) => item.taskId),
        err
      );
      return;
    }
    const { runId, completion } = started;
    for (const item of queued) {
      await deps.publish(sessionId, {
        type: 'task_wake_queued',
        sessionId,
        taskId: item.taskId,
        mode: 'new_run',
        runId,
      });
    }
    void completion
      .then(
        async (result) => {
          if (result.status !== 'completed') {
            await reportTaskWakeFailure(
              sessionId,
              queued.map((item) => item.taskId),
              `Wake run ${result.status}`,
              runId
            );
          }
        },
        async (err) => {
          await reportTaskWakeFailure(
            sessionId,
            queued.map((item) => item.taskId),
            err,
            runId
          );
        }
      )
      .catch((err) => console.error('[AgentService] Failed to publish task wake status:', err));
  }

  async function reportTaskWakeFailure(
    sessionId: string,
    taskIds: string[],
    error: unknown,
    runId?: string
  ): Promise<void> {
    if (deps.isClosed() || !(await deps.getSession(sessionId))) {
      return;
    }
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    for (const taskId of taskIds) {
      if (!deps.taskWakes.has(sessionId, taskId)) {
        continue;
      }
      await deps.publish(sessionId, { type: 'task_wake_failed', sessionId, taskId, runId, error: message });
    }
  }

  return { eligibleTaskWakes, routeTaskWake, drainPendingWakes, reportTaskWakeFailure };
}
