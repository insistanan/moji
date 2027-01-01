/** 通用后台异步任务引擎：托管长耗时任务、有界输出缓冲与分页读取、会话隔离与淘汰，并通过生命周期回调驱动广播与自唤醒。 */
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { RunClock } from '#agent/runtime/guards/run-clock.ts';
import type {
  BackgroundTaskCompletion,
  BackgroundTaskDetails,
  BackgroundTaskExecutionContext,
  BackgroundTaskHandle,
  BackgroundTaskOutputSlice,
  BackgroundTaskRecord,
  BackgroundTaskStatus,
  ModelSelection,
  SpawnBackgroundTaskOptions,
  ToolTasksContext,
} from '#agent/protocol/types.ts';

const DEFAULT_MAX_CONCURRENT_TASKS_PER_SESSION = 16;
const DEFAULT_MAX_RETAINED_TASKS_PER_SESSION = 50;
const DEFAULT_MAX_TASK_OUTPUT_BUFFER_CHARS = 200_000;
const DEFAULT_TASK_READ_LIMIT_CHARS = 8_000;
const MAX_TASK_READ_LIMIT_CHARS = 50_000;
const MAX_TASK_WAIT_MS = 30_000;
const MAX_TASK_SUMMARY_CHARS = 1_500;
const MAX_TASK_DATA_CHARS = 8_000;
const MAX_PROGRESS_DELTA_CHARS = 8_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 1_000;

export interface BackgroundTaskLifecycleListener {
  onSpawned?: (task: BackgroundTaskRecord) => void | Promise<void>;
  onProgress?: (ev: {
    sessionId: string;
    taskId: string;
    message: string;
    data?: Record<string, unknown>;
    outputDelta?: string;
  }) => void | Promise<void>;
  onFinished?: (ev: { task: BackgroundTaskRecord; wakeModelSelection?: ModelSelection }) => void | Promise<void>;
  onEvicted?: (task: BackgroundTaskRecord) => void | Promise<void>;
}

export interface BackgroundTaskManagerConfig {
  maxConcurrentPerSession?: number;
  maxRetainedPerSession?: number;
  maxOutputBufferChars?: number;
  shutdownGraceMs?: number;
  listener?: BackgroundTaskLifecycleListener;
}

interface InternalTaskEntry {
  record: BackgroundTaskDetails;
  controller: AbortController;
  wakeModelSelection?: ModelSelection;
  output: string;
  droppedHeadChars: number;
  finalized: boolean;
  clock?: RunClock;
  waiters: Set<(record: BackgroundTaskRecord) => void>;
  resolveCompletion: (record: BackgroundTaskDetails) => void;
}

// 仅持有任务原始信号的子运行能暂停自己的任务时限，普通工具不暴露暂停接口。
const taskClocks = new WeakMap<AbortSignal, RunClock>();

export function taskWaitHandler(signal: AbortSignal) {
  const clock = taskClocks.get(signal);
  return clock?.setWaiting.bind(clock);
}

interface ActiveRunner {
  waitingForUser: boolean;
  waitListeners: Set<() => void>;
  sessionId: string;
  groupId?: string;
  runId?: string;
  kind: string;
  settled: Promise<BackgroundTaskDetails>;
  exited: Promise<void>;
}

type CompletionFields = Pick<BackgroundTaskDetails, 'resultText' | 'resultData' | 'resultDataTruncated' | 'error'>;

function boundText(text: string, limit = MAX_TASK_SUMMARY_CHARS): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function toCard(record: BackgroundTaskDetails): BackgroundTaskRecord {
  const { progressData, progressDataTruncated, resultData, resultDataTruncated, ...card } = record;
  return card;
}

type TaskSpawnParams = SpawnBackgroundTaskOptions & {
  sessionId: string;
  groupId?: string;
  originMessageId?: string | null;
  runId?: string;
  toolCallId?: string;
  toolName?: string;
};

function createTaskRecord(params: TaskSpawnParams, taskId: string): BackgroundTaskDetails {
  const now = Date.now();
  return {
    id: taskId,
    sessionId: params.sessionId,
    ...(params.originMessageId !== undefined ? { originMessageId: params.originMessageId } : {}),
    ...(params.runId ? { runId: params.runId } : {}),
    ...(params.toolCallId ? { toolCallId: params.toolCallId } : {}),
    ...(params.toolName ? { toolName: params.toolName } : {}),
    kind: boundText(params.kind?.trim() || 'tool', 100),
    title: boundText(params.title.trim() || taskId, 300),
    status: 'running',
    wakeOnComplete: params.wakeOnComplete ?? 'always',
    createdAt: now,
    updatedAt: now,
    outputLength: 0,
  };
}

function completionData(json: string | undefined): CompletionFields {
  if (json === undefined) {
    return {};
  }
  return json.length > MAX_TASK_DATA_CHARS ? { resultDataTruncated: true } : { resultData: JSON.parse(json) };
}

function normalizeCompletionPayload(
  raw: BackgroundTaskCompletion | string | Record<string, unknown> | void,
  bufferedOutput: string
): CompletionFields {
  if (typeof raw === 'string') {
    return { resultText: boundText(raw) };
  }
  if (raw && typeof raw === 'object') {
    const completion = raw as BackgroundTaskCompletion;
    const isCompletion = 'summary' in raw || 'data' in raw;
    const data = isCompletion ? completion.data : raw;
    const json = data === undefined ? undefined : JSON.stringify(data);
    if (data !== undefined && json === undefined) {
      throw new Error('Background task result data must be JSON serializable');
    }
    const summary = isCompletion ? completion.summary : json;
    return {
      ...(summary !== undefined ? { resultText: boundText(String(summary)) } : {}),
      ...completionData(json),
    };
  }
  const trimmed = bufferedOutput.trim();
  if (!trimmed) {
    return {};
  }
  const tail = trimmed.length > MAX_TASK_SUMMARY_CHARS ? `…${trimmed.slice(-(MAX_TASK_SUMMARY_CHARS - 1))}` : trimmed;
  return { resultText: tail };
}

export class BackgroundTaskManager {
  private readonly tasks = new Map<string, InternalTaskEntry>();
  private readonly sessionTaskOrder = new Map<string, string[]>();
  private readonly runners = new Map<string, ActiveRunner>();
  private readonly maxConcurrentPerSession: number;
  private readonly maxRetainedPerSession: number;
  private readonly maxOutputBufferChars: number;
  private readonly shutdownGraceMs: number;
  private readonly notifications = new Map<string, Promise<void>>();
  private readonly listeners = new Set<BackgroundTaskLifecycleListener>();
  private closed = false;
  private closing?: Promise<void>;

  constructor(config: BackgroundTaskManagerConfig = {}) {
    this.maxConcurrentPerSession = Math.max(
      1,
      config.maxConcurrentPerSession ?? DEFAULT_MAX_CONCURRENT_TASKS_PER_SESSION
    );
    this.maxRetainedPerSession = Math.max(1, config.maxRetainedPerSession ?? DEFAULT_MAX_RETAINED_TASKS_PER_SESSION);
    this.maxOutputBufferChars = Math.max(1_024, config.maxOutputBufferChars ?? DEFAULT_MAX_TASK_OUTPUT_BUFFER_CHARS);
    this.shutdownGraceMs = config.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    if (
      !Number.isSafeInteger(this.shutdownGraceMs) ||
      this.shutdownGraceMs < 0 ||
      this.shutdownGraceMs > 2_147_483_647
    ) {
      throw new Error('Invalid background task shutdown grace period');
    }
    if (config.listener) {
      this.listeners.add(config.listener);
    }
  }

  addListener(listener: BackgroundTaskLifecycleListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 为某次工具执行构造绑定到 sessionId / runId / tool 的 ToolContext.tasks 接口。 */
  createToolContext(meta: {
    sessionId: string;
    groupId?: string;
    originMessageId?: string | null;
    runId?: string;
    toolCallId?: string;
    toolName?: string;
    defaultWakeSelection?: ModelSelection;
    signal?: AbortSignal;
  }): ToolTasksContext {
    return {
      spawn: (options, runner) => {
        meta.signal?.throwIfAborted();
        return this.spawn(
          {
            ...options,
            sessionId: meta.sessionId,
            groupId: meta.groupId,
            originMessageId: meta.originMessageId,
            runId: meta.runId,
            toolCallId: meta.toolCallId,
            toolName: meta.toolName,
            wakeModelSelection: options.wakeModelSelection ?? meta.defaultWakeSelection,
          },
          runner
        );
      },
      list: (filter) => this.listForSession(meta.sessionId, filter),
      get: (taskId) => this.getForSession(meta.sessionId, taskId),
      getOutput: (taskId, options) => this.getOutput(meta.sessionId, taskId, options),
      cancel: (taskId, reason) => this.cancelTask(meta.sessionId, taskId, reason),
      wait: (taskId, timeoutMs, signal) => this.waitForTask(meta.sessionId, taskId, timeoutMs, signal),
    };
  }

  countActiveRunners(sessionId: string, kind?: string): number {
    let count = 0;
    for (const runner of this.runners.values()) {
      if (runner.sessionId === sessionId && (kind === undefined || runner.kind === kind)) {
        count++;
      }
    }
    return count;
  }

  countActiveRunnersInGroup(groupId: string, kind: string): number {
    let count = 0;
    for (const runner of this.runners.values()) {
      if (runner.groupId === groupId && runner.kind === kind) {
        count++;
      }
    }
    return count;
  }

  /** 等待当前轮派生任务结算。超时及取消同样会生成终态，执行者退场前仍占用额度。 */
  async waitForRunTasks(
    runId: string,
    kind: string,
    signal: AbortSignal,
    onWaitingForUser?: (waiting: boolean) => void
  ): Promise<void> {
    const tasks = [...this.runners.values()].filter((runner) => runner.runId === runId && runner.kind === kind);
    if (!tasks.length || signal.aborted) {
      return;
    }
    const cancelled = deferred<void>();
    const subscription = addAbortListener(signal, () => cancelled.resolve());
    // 只在所有未完成的子任务都等待人工输入时，暂停正在等待它们的上级运行。
    const pending = new Set(tasks);
    const update = () => onWaitingForUser?.(pending.size > 0 && [...pending].every((task) => task.waitingForUser));
    const settled = tasks.map(async (task) => {
      task.waitListeners.add(update);
      await task.settled;
      if (pending.delete(task)) {
        update();
      }
    });
    try {
      update();
      await Promise.race([Promise.all(settled), cancelled.promise]);
    } finally {
      subscription[Symbol.dispose]();
      for (const task of tasks) {
        task.waitListeners.delete(update);
      }
      pending.clear();
      onWaitingForUser?.(false);
    }
  }

  spawn(
    params: TaskSpawnParams,
    runner: (
      taskCtx: BackgroundTaskExecutionContext
    ) => Promise<BackgroundTaskCompletion | string | Record<string, unknown> | void>
  ): BackgroundTaskHandle {
    if (this.closed) {
      throw new Error('BackgroundTaskManager is closed');
    }
    const sessionIds = this.sessionTaskOrder.get(params.sessionId) ?? [];
    if (this.countActiveRunners(params.sessionId) >= this.maxConcurrentPerSession) {
      throw new Error(
        `Session "${params.sessionId}" reached max concurrent background tasks (${this.maxConcurrentPerSession})`
      );
    }

    const timeoutMs = params.timeoutMs ?? 0;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs > 2_147_483_647) {
      throw new Error('Invalid background task timeout');
    }
    const taskId = `task-${randomUUID()}`;
    const record = createTaskRecord(params, taskId);

    const controller = new AbortController();
    const completion = deferred<BackgroundTaskDetails>();
    const runnerExit = deferred<void>();

    const entry: InternalTaskEntry = {
      record,
      controller,
      wakeModelSelection: params.wakeModelSelection,
      output: '',
      droppedHeadChars: 0,
      finalized: false,
      waiters: new Set(),
      resolveCompletion: completion.resolve,
    };
    const active: ActiveRunner = {
      sessionId: params.sessionId,
      groupId: params.groupId,
      runId: params.runId,
      kind: record.kind,
      settled: completion.promise,
      exited: runnerExit.promise,
      waitingForUser: false,
      waitListeners: new Set(),
    };
    if (timeoutMs > 0) {
      const clock = new RunClock(timeoutMs, 0, (waiting) => {
        active.waitingForUser = waiting;
        for (const notify of active.waitListeners) {
          notify();
        }
      });
      entry.clock = clock;
      taskClocks.set(controller.signal, clock);
      clock.signal!.addEventListener('abort', () => {
        this.finish(entry, 'failed', { error: `Background task timed out after ${timeoutMs}ms` }, true);
      });
    }

    this.tasks.set(taskId, entry);
    this.runners.set(taskId, active);
    sessionIds.push(taskId);
    this.sessionTaskOrder.set(params.sessionId, sessionIds);
    this.pruneSessionTasks(params.sessionId);

    this.notify(entry.record.id, 'onSpawned', (listener) => listener.onSpawned?.(toCard(entry.record)));
    const taskCtx = this.createTaskContext(entry);

    void (async () => {
      try {
        if (entry.finalized) {
          return;
        }
        const result = await runner(taskCtx);
        if (!entry.finalized) {
          this.finish(entry, 'completed', normalizeCompletionPayload(result, entry.output));
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.finish(entry, 'failed', { error: boundText(message) });
      } finally {
        this.runners.delete(taskId);
        runnerExit.resolve();
      }
    })();

    return {
      taskId,
      sessionId: params.sessionId,
      get status() {
        return entry.record.status;
      },
      completion: completion.promise,
    };
  }

  private createTaskContext(entry: InternalTaskEntry): BackgroundTaskExecutionContext {
    const { controller, record } = entry;
    return {
      taskId: record.id,
      sessionId: record.sessionId,
      signal: controller.signal,
      appendOutput: (chunk: string) => {
        if (!chunk || entry.finalized) {
          return;
        }
        this.appendChunk(entry, chunk);
      },
      emitProgress: (message: string, data?: Record<string, unknown>) => {
        if (entry.finalized) {
          return;
        }
        const preview = boundText(message);
        let boundedData: Record<string, unknown> | undefined;
        if (data !== undefined) {
          const json = JSON.stringify(data);
          if (json === undefined) {
            throw new Error('Background task progress data must be JSON serializable');
          }
          delete entry.record.progressData;
          entry.record.progressDataTruncated = json.length > MAX_TASK_DATA_CHARS;
          if (!entry.record.progressDataTruncated) {
            boundedData = JSON.parse(json);
          }
          if (boundedData) {
            entry.record.progressData = boundedData;
          }
        }
        entry.record.progressMessage = preview;
        entry.record.updatedAt = Date.now();
        this.emitProgress(entry, preview, boundedData);
      },
    };
  }

  listForSession(sessionId: string, filter?: { status?: BackgroundTaskStatus }): BackgroundTaskRecord[] {
    const ids = this.sessionTaskOrder.get(sessionId) ?? [];
    const out: BackgroundTaskRecord[] = [];
    for (const id of ids) {
      const entry = this.tasks.get(id);
      if (!entry) {
        continue;
      }
      if (filter?.status && entry.record.status !== filter.status) {
        continue;
      }
      out.push(toCard(entry.record));
    }
    return out;
  }

  getForSession(sessionId: string, taskId: string): BackgroundTaskRecord | undefined {
    const entry = this.tasks.get(taskId);
    if (!entry || entry.record.sessionId !== sessionId) {
      return undefined;
    }
    return toCard(entry.record);
  }

  getOutput(
    sessionId: string,
    taskId: string,
    options: { offset?: number; limit?: number; tailChars?: number } = {}
  ): BackgroundTaskOutputSlice | undefined {
    const entry = this.tasks.get(taskId);
    if (!entry || entry.record.sessionId !== sessionId) {
      return undefined;
    }

    const totalLogical = entry.droppedHeadChars + entry.output.length;
    const requestedLimit = Math.min(
      MAX_TASK_READ_LIMIT_CHARS,
      Math.max(1, options.limit ?? options.tailChars ?? DEFAULT_TASK_READ_LIMIT_CHARS)
    );

    const logicalStart =
      options.tailChars === undefined && options.offset !== undefined
        ? Math.max(entry.droppedHeadChars, Math.min(totalLogical, Math.floor(options.offset)))
        : Math.max(entry.droppedHeadChars, totalLogical - requestedLimit);

    const bufferStart = logicalStart - entry.droppedHeadChars;
    const bufferEnd = Math.min(entry.output.length, bufferStart + requestedLimit);
    const content = entry.output.slice(bufferStart, bufferEnd);
    const nextOffset = entry.droppedHeadChars + bufferEnd;

    return {
      task: structuredClone(entry.record),
      content,
      offset: logicalStart,
      nextOffset,
      totalBufferedChars: entry.output.length,
      hasMore: nextOffset < totalLogical,
      truncatedHead: Boolean(entry.record.truncatedOutputHead),
    };
  }

  cancelTask(sessionId: string, taskId: string, reason?: string): boolean {
    const entry = this.tasks.get(taskId);
    if (!entry || entry.record.sessionId !== sessionId) {
      return false;
    }
    if (entry.finalized) {
      return false;
    }

    this.finish(entry, 'cancelled', { error: boundText(reason?.trim() || 'Cancelled by request') }, true);
    return true;
  }

  private finish(
    entry: InternalTaskEntry,
    status: Exclude<BackgroundTaskStatus, 'running'>,
    fields: CompletionFields,
    abortRunner = false
  ): void {
    if (entry.finalized) {
      return;
    }
    entry.finalized = true;
    if (entry.clock) {
      entry.clock.cleanup();
      taskClocks.delete(entry.controller.signal);
      delete entry.clock;
    }
    const endedAt = Date.now();
    Object.assign(entry.record, fields, { status, updatedAt: endedAt, endedAt });
    if (abortRunner) {
      entry.controller.abort(new Error(fields.error));
    }
    for (const resolveWaiter of entry.waiters) {
      resolveWaiter(toCard(entry.record));
    }
    entry.waiters.clear();
    void this.notify(entry.record.id, 'onFinished', (listener) =>
      listener.onFinished?.({ task: toCard(entry.record), wakeModelSelection: entry.wakeModelSelection })
    ).then(() => entry.resolveCompletion(structuredClone(entry.record)));
    this.pruneSessionTasks(entry.record.sessionId);
  }

  async waitForTask(
    sessionId: string,
    taskId: string,
    timeoutMs = 5_000,
    signal?: AbortSignal
  ): Promise<BackgroundTaskRecord | undefined> {
    const entry = this.tasks.get(taskId);
    if (!entry || entry.record.sessionId !== sessionId) {
      return undefined;
    }
    if (entry.finalized) {
      return toCard(entry.record);
    }

    const boundedWait = Math.max(0, Math.min(MAX_TASK_WAIT_MS, Math.floor(timeoutMs)));
    if (boundedWait === 0 || signal?.aborted) {
      return toCard(entry.record);
    }

    return await new Promise<BackgroundTaskRecord>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (rec: BackgroundTaskRecord) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
        }
        entry.waiters.delete(onFinish);
        signal?.removeEventListener('abort', onAbort);
        resolve(rec);
      };
      const onFinish = (rec: BackgroundTaskRecord) => done(rec);
      const onAbort = () => done(toCard(entry.record));
      entry.waiters.add(onFinish);
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => done(toCard(entry.record)), boundedWait);
    });
  }

  /** 取消并清空指定会话的全部后台任务（例如 deleteSession 时）。 */
  cancelSessionTasks(sessionId: string, reason = 'Session deleted'): void {
    const ids = [...(this.sessionTaskOrder.get(sessionId) ?? [])];
    for (const id of ids) {
      const entry = this.tasks.get(id);
      if (entry && !entry.finalized) {
        this.cancelTask(sessionId, id, reason);
      }
      this.tasks.delete(id);
    }
    this.sessionTaskOrder.delete(sessionId);
  }

  /** 关闭任务管理器：中止所有仍在运行的任务并等待它们安全收尾。 */
  close(): Promise<void> {
    if (this.closing) {
      return this.closing;
    }
    this.closed = true;
    const closing = deferred<void>();
    this.closing = closing.promise;
    for (const entry of [...this.tasks.values()]) {
      this.finish(entry, 'cancelled', { error: 'Service shutting down' }, true);
    }
    void Promise.all([this.waitForRunnerExit(), ...this.notifications.values()]).then(
      () => closing.resolve(),
      closing.reject
    );
    return this.closing;
  }

  private async waitForRunnerExit(): Promise<void> {
    if (this.runners.size === 0) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([...this.runners.values()].map((runner) => runner.exited)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `${this.runners.size} background task runner(s) did not exit within ${this.shutdownGraceMs}ms`
                )
              ),
            this.shutdownGraceMs
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private appendChunk(entry: InternalTaskEntry, chunk: string): void {
    const overflow = Math.max(0, entry.output.length + chunk.length - this.maxOutputBufferChars);
    entry.output = entry.output.slice(overflow) + chunk.slice(-this.maxOutputBufferChars);
    entry.record.outputLength += chunk.length;
    entry.record.updatedAt = Date.now();
    if (overflow > 0) {
      // A sliced JavaScript string can retain the entire original chunk.
      entry.output = Buffer.from(entry.output, 'utf16le').toString('utf16le');
      entry.droppedHeadChars += overflow;
      entry.record.truncatedOutputHead = true;
    }
    this.emitProgress(
      entry,
      entry.record.progressMessage ?? 'output',
      undefined,
      chunk.slice(-MAX_PROGRESS_DELTA_CHARS)
    );
  }

  private emitProgress(
    entry: InternalTaskEntry,
    message: string,
    data?: Record<string, unknown>,
    outputDelta?: string
  ): void {
    this.notify(entry.record.id, 'onProgress', (listener) =>
      listener.onProgress?.({
        sessionId: entry.record.sessionId,
        taskId: entry.record.id,
        message,
        ...(data !== undefined ? { data: structuredClone(data) } : {}),
        ...(outputDelta !== undefined ? { outputDelta } : {}),
      })
    );
  }

  /** 同一任务的通知按产生顺序交付；不同任务无需彼此等待。 */
  private notify(
    id: string,
    hook: string,
    call: (listener: BackgroundTaskLifecycleListener) => void | Promise<void>
  ): Promise<void> {
    const listeners = [...this.listeners];
    const deliver = async () => {
      for (const listener of listeners) {
        try {
          await call(listener);
        } catch (err) {
          console.error('[BackgroundTaskManager] ' + hook + ' listener error:', err);
        }
      }
    };
    const previous = this.notifications.get(id);
    const pending = previous ? previous.then(deliver) : deliver();
    this.notifications.set(id, pending);
    return pending.finally(() => {
      if (this.notifications.get(id) === pending) {
        this.notifications.delete(id);
      }
    });
  }

  private pruneSessionTasks(sessionId: string): void {
    const ids = this.sessionTaskOrder.get(sessionId);
    if (!ids || ids.length <= this.maxRetainedPerSession) {
      return;
    }
    const nextIds: string[] = [];
    const evicted: BackgroundTaskRecord[] = [];
    let toRemove = ids.length - this.maxRetainedPerSession;
    for (const id of ids) {
      const entry = this.tasks.get(id);
      if (toRemove > 0 && entry && entry.finalized) {
        this.tasks.delete(id);
        evicted.push(toCard(entry.record));
        toRemove--;
        continue;
      }
      nextIds.push(id);
    }
    this.sessionTaskOrder.set(sessionId, nextIds);
    for (const task of evicted) {
      this.notify(task.id, 'onEvicted', (listener) => listener.onEvicted?.(task));
    }
  }
}
