/**
 * AgentEvent 联合类型、SSE 事件信封、事件查询与追踪记录。
 * 引用多个模块的类型集中在这里，避免反向依赖汇总入口。
 */
import type { SkillSecurityReport } from './governance.ts';
import type { InternalMessage } from './messages.ts';
import type { AgentError, ModelStreamEvent } from './model-stream.ts';
import type {
  ApprovalDecision,
  PendingQuestion,
  CompactionProgress,
  CompactionResult,
  RunStatus,
  SessionRecord,
  TranscriptLevel,
} from './sessions.ts';
import type { BackgroundTaskRecord } from './tasks.ts';
import type { ToolExecutionOutput } from './tools.ts';
import type { ModelCallRecord, TokenUsage } from './usage.ts';

/**
 * 运行时与服务层的统一事件联合类型，经 TypedEventBus 广播。
 * 持久化规则：非 ephemeral 事件写入 session_events 并分配全局游标（见 AgentEventEnvelope），
 * 运行内事件同时记录 run_id 与递增的 run_seq。
 */
export type AgentEvent<TState = unknown> =
  // 运行开始（运行记录已创建）。
  | { type: 'run_started'; sessionId: string; runId: string; timestamp: number }
  // 一轮模型调用开始。
  | { type: 'turn_started'; runId: string; turnIndex: number }
  // 模型流事件的转发；文本与思考的增量为 ephemeral，不落库。
  | { type: 'model_stream'; runId: string; turnIndex: number; event: ModelStreamEvent }
  // 一条消息已写入消息树。
  | { type: 'message_committed'; message: InternalMessage }
  | { type: 'question_requested'; runId: string; pendingQuestion: PendingQuestion }
  | {
      type: 'question_resolved';
      runId: string;
      questionId: string;
      outcome: 'answered' | 'skipped' | 'timed_out' | 'cancelled';
    }
  // 工具正在等待人工审批。
  | {
      type: 'tool_approval_requested';
      runId: string;
      toolCallId: string;
      toolName: string;
      input: unknown;
      allowSessionAutoApprove?: boolean;
    }
  // 工具开始执行（审批通过或无需审批之后）。
  | { type: 'tool_started'; runId: string; toolCallId: string; toolName: string; input: unknown }
  // 工具执行结束，包括被拒绝、取消、超时的情况。
  | {
      type: 'tool_finished';
      runId: string;
      toolCallId: string;
      toolName: string;
      output: ToolExecutionOutput;
      durationMs: number;
    }
  // 领域状态已写入仓库。
  | { type: 'state_updated'; sessionId: string; state: TState }
  // 一轮结束，附本轮用量。
  | { type: 'turn_finished'; runId: string; turnIndex: number; usage: TokenUsage }
  // activeDurationMs 不含等待审批和用户回答的时间。旧记录和补发的终态可能没有此值。
  | { type: 'run_finished'; runId: string; status: RunStatus; totalUsage: TokenUsage; activeDurationMs?: number }
  // 运行失败的错误详情，紧随 run_finished（failed）之前发出。
  | { type: 'run_error'; runId: string; error: AgentError }
  // 会话创建、更新、删除（状态写入完成后发布）。
  | { type: 'session_created'; sessionId: string; session: SessionRecord<TState> }
  | { type: 'session_updated'; sessionId: string; session: SessionRecord<TState> }
  | { type: 'session_deleted'; sessionId: string }
  // 激活分支切换到 leafMessageId（null 表示清空）。
  | { type: 'branch_switched'; sessionId: string; leafMessageId: string | null }
  // 压缩开始、成功、失败与后台影子预压缩；operationId 关联同一次正式压缩操作。
  // untilMessageId 取自压缩计划，表示计划范围；成功以 compaction_finished 为准。
  | { type: 'compaction_started'; sessionId: string; operationId: string; untilMessageId?: string }
  | { type: 'compaction_progress'; sessionId: string; progress: CompactionProgress }
  | { type: 'compaction_finished'; sessionId: string; operationId: string; result: CompactionResult<TState> }
  | { type: 'compaction_failed'; sessionId: string; operationId: string; error: AgentError }
  | {
      type: 'compaction_precomputed';
      sessionId: string;
      untilMessageId: string;
      transcriptLevel: TranscriptLevel;
      compactedCount: number;
      keptTailCount: number;
    }
  // 审批决定已记录（approved / approved_session / denied / timed_out / cancelled），拒绝时可附带纠偏反馈。
  | {
      type: 'tool_approval_resolved';
      runId: string;
      toolCallId: string;
      decision: ApprovalDecision;
      feedback?: string;
    }
  // 运行中实时插话入队与注入事件。
  | { type: 'steering_queued'; runId: string; steeringId: string; preview: string; queuedCount: number }
  | { type: 'steering_updated'; runId: string; steeringId: string; preview: string }
  | { type: 'steering_removed'; runId: string; steeringId: string }
  | { type: 'steering_applied'; runId: string; steeringId: string; messageId: string }
  // 模型请求将在 delayMs 后进行第 attempt 次重试。
  | { type: 'model_retry'; runId: string; turnIndex: number; attempt: number; delayMs: number; error: AgentError }
  | { type: 'model_call_finished'; sessionId: string; call: ModelCallRecord }
  | {
      type: 'model_recovery';
      runId: string;
      turnIndex: number;
      reason: 'context_overflow' | 'output_limit' | 'truncated_tool_call';
      attempt: number;
    }
  | { type: 'model_fallback'; runId: string; turnIndex: number; fromModel: string; toModel: string; error: AgentError }
  // 本轮上下文裁剪结果：被裁剪的消息数与估算 token 数。
  | { type: 'context_window_applied'; runId: string; turnIndex: number; trimmedCount: number; estimatedTokens: number }
  // 工具实时执行进度推流（ephemeral，不落库）。
  | {
      type: 'tool_progress';
      runId: string;
      toolCallId: string;
      toolName: string;
      message: string;
      data?: Record<string, unknown>;
    }
  // 会话模式切换完成事件。
  | {
      type: 'mode_switched';
      sessionId: string;
      runId?: string;
      fromModeId: string | null;
      toModeId: string;
      reason?: string;
    }
  // Skill 导入落库事件。
  | {
      type: 'skill_imported';
      sessionId?: string;
      skillName: string;
      category: string;
      riskLevel: SkillSecurityReport['riskLevel'];
      /** 候选是否成为当前生效内容；仅登记冲突时为 false。 */
      applied?: boolean;
    }
  // 编目宏大类发生更新的增量通知事件。
  | { type: 'catalog_delta'; sessionId: string; fromVersion: number; toVersion: number; summary: string }
  // 后台异步任务生命周期事件（task_progress 为 ephemeral，其余持久落库）。
  | { type: 'task_spawned'; sessionId: string; task: BackgroundTaskRecord }
  | {
      type: 'task_progress';
      sessionId: string;
      taskId: string;
      message: string;
      data?: Record<string, unknown>;
      outputDelta?: string;
    }
  | { type: 'task_completed'; sessionId: string; task: BackgroundTaskRecord }
  | { type: 'task_failed'; sessionId: string; task: BackgroundTaskRecord }
  | { type: 'task_cancelled'; sessionId: string; task: BackgroundTaskRecord }
  | { type: 'task_evicted'; sessionId: string; taskId: string }
  | { type: 'task_wake_queued'; sessionId: string; taskId: string; mode: 'steer' | 'new_run'; runId?: string }
  | { type: 'task_wake_deferred'; sessionId: string; taskId: string; reason: 'branch' | 'compaction' }
  | { type: 'task_wake_delivered'; sessionId: string; taskId: string; runId: string }
  | { type: 'task_wake_failed'; sessionId: string; taskId: string; runId?: string; error: string };

/**
 * 对外发布的事件信封（SSE 与事件查询使用）。
 * eventId 与 timestamp 由存储层生成；持久事件的 cursor 为自增游标，ephemeral 事件的 cursor 为 null。
 */
/** Durable events have a cursor; streaming deltas are intentionally memory-only. */
export type AgentEventEnvelope<TState = unknown> = AgentEvent<TState> & {
  eventId: string;
  sessionId: string;
  timestamp: number;
  cursor: number | null;
};

/** 公共持久事件的筛选；增量内容不进入此查询。 */
export interface AgentEventFilter {
  sessionId?: string;
  runId?: string;
  types?: string[];
}

export interface AgentEventQuery extends AgentEventFilter {
  after?: number;
  limit?: number;
}

export interface AgentEventPage<TState = unknown> {
  events: AgentEventEnvelope<TState>[];
  nextCursor: number;
  hasMore: boolean;
}

/** 宿主的观察日志输出，与运行必需的仓库提交分开。 */
export interface AgentEventSink<TState = unknown> {
  writeBatch: (events: readonly AgentEventEnvelope<TState>[]) => void | Promise<void>;
}

export interface AgentTraces {
  source: 'session_events';
  sessionId: string;
  records: Array<{
    source: 'session_events';
    sessionId: string;
    runId: string | null;
    timestamp: number;
    cursor: number;
    type: string;
    event: AgentEventEnvelope;
  }>;
  nextCursor: number;
  hasMore: boolean;
}

/** 从 session_events 读出的运行追踪事件。seq 为同一运行内的递增序号。 */
export interface StoredRunEvent {
  id: number;
  runId: string;
  sessionId: string;
  seq: number;
  type: string;
  payload: AgentEvent<unknown>;
  createdAt: number;
}
