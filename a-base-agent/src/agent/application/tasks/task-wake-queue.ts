import type { BackgroundTaskRecord, ModelSelection } from '#agent/protocol/types.ts';

export interface TaskWakeNotification {
  taskId: string;
  text: string;
}

export interface PendingTaskWake extends TaskWakeNotification {
  origin: string | null;
  selection?: ModelSelection;
  /** 被请求钩子过滤，仍可随下一次对话投递。 */
  deferred?: boolean;
}

export class TaskWakeQueue {
  private readonly origins = new Map<string, { sessionId: string; messageId: string | null }>();
  private readonly pending = new Map<string, Map<string, PendingTaskWake>>();

  track(task: BackgroundTaskRecord, messageId: string | null): void {
    if (task.wakeOnComplete !== 'never') {
      this.origins.set(task.id, { sessionId: task.sessionId, messageId });
    }
  }

  finish(task: BackgroundTaskRecord, shouldWake: boolean, selection?: ModelSelection): boolean {
    const source = this.origins.get(task.id);
    this.origins.delete(task.id);
    if (!source || !shouldWake) {
      return false;
    }
    const queue = this.pending.get(task.sessionId) ?? new Map<string, PendingTaskWake>();
    const status = task.status === 'completed' ? 'Completed' : task.status === 'cancelled' ? 'Cancelled' : 'Failed';
    queue.set(task.id, {
      taskId: task.id,
      origin: source.messageId,
      selection,
      text: [
        `[Background Task ${status}] "${task.title}" (${task.id})`,
        `kind=${task.kind}${task.toolName ? `, tool=${task.toolName}` : ''}`,
        ...(task.error ? [`error: ${task.error}`] : []),
        ...(task.resultText ? [`result:\n${task.resultText}`] : []),
      ].join('\n'),
    });
    this.pending.set(task.sessionId, queue);
    return true;
  }

  async eligible(
    sessionId: string,
    readBranchIds: () => Promise<Set<string>>,
    mode: 'turn' | 'wake'
  ): Promise<PendingTaskWake[]> {
    const queue = this.pending.get(sessionId);
    if (!queue?.size) {
      return [];
    }
    const ids = await readBranchIds();
    const active = [...queue.values()].filter((item) => item.origin === null || ids.has(item.origin));
    // 新到通知优先，避免八条被过滤的旧通知挡住下一批。
    const fresh = active.filter((item) => !item.deferred);
    return (mode === 'wake' ? fresh : fresh.concat(active.filter((item) => item.deferred))).slice(0, 8);
  }

  defer(sessionId: string, taskIds: readonly string[]): void {
    const queue = this.pending.get(sessionId);
    for (const id of taskIds) {
      const item = queue?.get(id);
      if (item) {
        item.deferred = true;
      }
    }
  }

  has(sessionId: string, taskId: string): boolean {
    return this.pending.get(sessionId)?.has(taskId) ?? false;
  }

  async isOnBranch(sessionId: string, taskId: string, readBranchIds: () => Promise<Set<string>>): Promise<boolean> {
    const wake = this.pending.get(sessionId)?.get(taskId);
    return Boolean(wake && (wake.origin === null || (await readBranchIds()).has(wake.origin)));
  }

  acknowledge(sessionId: string, taskIds: readonly string[]): void {
    const queue = this.pending.get(sessionId);
    if (!queue) {
      return;
    }
    for (const id of taskIds) {
      queue.delete(id);
    }
    if (!queue.size) {
      this.pending.delete(sessionId);
    }
  }

  deleteSession(sessionId: string): void {
    this.pending.delete(sessionId);
    for (const [id, origin] of this.origins) {
      if (origin.sessionId === sessionId) {
        this.origins.delete(id);
      }
    }
  }

  clear(): void {
    this.pending.clear();
    this.origins.clear();
  }
}
