/**
 * 后台任务记录、执行上下文、任务句柄，以及注入到工具上下文的任务操作。
 */
import type { ModelSelection } from './model-config.ts';

/** 后台异步任务状态。 */
export type BackgroundTaskStatus = 'running' | 'completed' | 'failed' | 'cancelled';

/** 任务状态取值列表，供 zod 枚举与运行时校验复用，避免字面量在多处重复。 */
export const BACKGROUND_TASK_STATUSES = ['running', 'completed', 'failed', 'cancelled'] as const;

/** 后台异步任务记录，供快照、列表查询与 SSE 事件广播使用。 */
export interface BackgroundTaskRecord {
  id: string;
  sessionId: string;
  originMessageId?: string | null;
  runId?: string;
  toolCallId?: string;
  toolName?: string;
  kind: string;
  title: string;
  status: BackgroundTaskStatus;
  wakeOnComplete: 'always' | 'error_only' | 'never';
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
  progressMessage?: string;
  resultText?: string;
  error?: string;
  outputLength: number;
  truncatedOutputHead?: boolean;
}

/** 仅按需读取的有界数据，不进入任务列表、快照和持久事件。 */
export interface BackgroundTaskDetails extends BackgroundTaskRecord {
  progressData?: Record<string, unknown>;
  progressDataTruncated?: boolean;
  resultData?: unknown;
  resultDataTruncated?: boolean;
}

/** 后台任务执行完毕的返回值。 */
export interface BackgroundTaskCompletion {
  summary?: string;
  data?: unknown;
}

/** 后台任务 runner 拿到的执行上下文。 */
export interface BackgroundTaskExecutionContext {
  readonly taskId: string;
  readonly sessionId: string;
  readonly signal: AbortSignal;
  appendOutput: (chunk: string) => void;
  emitProgress: (message: string, data?: Record<string, unknown>) => void;
}

/** 分片读取后台任务输出的结果。 */
export interface BackgroundTaskOutputSlice {
  task: BackgroundTaskDetails;
  content: string;
  offset: number;
  nextOffset: number;
  totalBufferedChars: number;
  hasMore: boolean;
  truncatedHead: boolean;
}

/** 创建后台异步任务的选项。 */
export interface SpawnBackgroundTaskOptions {
  title: string;
  kind?: string;
  /** 完成后唤醒主会话策略：always（默认）/ error_only / never。 */
  wakeOnComplete?: 'always' | 'error_only' | 'never';
  /** 后台任务自身最大执行时长（毫秒；未设置或 <=0 时不自动超时）。 */
  timeoutMs?: number;
  /** 覆盖唤醒主会话时使用的模型选择。 */
  wakeModelSelection?: ModelSelection;
}

/** spawn 返回的轻量任务句柄。 */
export interface BackgroundTaskHandle {
  readonly taskId: string;
  readonly sessionId: string;
  readonly status: BackgroundTaskStatus;
  readonly completion: Promise<BackgroundTaskDetails>;
}

/** 注入在 ToolContext.tasks 上的宿主无关后台异步任务接口。 */
export interface ToolTasksContext {
  spawn: (
    options: SpawnBackgroundTaskOptions,
    runner: (
      taskCtx: BackgroundTaskExecutionContext
    ) => Promise<BackgroundTaskCompletion | string | Record<string, unknown> | void>
  ) => BackgroundTaskHandle;
  list: (filter?: { status?: BackgroundTaskStatus }) => BackgroundTaskRecord[];
  get: (taskId: string) => BackgroundTaskRecord | undefined;
  getOutput: (
    taskId: string,
    options?: { offset?: number; limit?: number; tailChars?: number }
  ) => BackgroundTaskOutputSlice | undefined;
  cancel: (taskId: string, reason?: string) => boolean;
  wait: (taskId: string, timeoutMs?: number, signal?: AbortSignal) => Promise<BackgroundTaskRecord | undefined>;
}
