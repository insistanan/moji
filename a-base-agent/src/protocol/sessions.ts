/**
 * 会话与运行记录、启动和插话请求、审批、压缩进度与结果，以及会话快照。
 */
import type { BackgroundTaskRecord } from './tasks.ts';
import type { ImageAttachment, InternalMessage } from './messages.ts';
import type { ReferenceData } from './reference.ts';
import type { ModelSelection, ThinkingLevelOption, ProtocolFamily } from './model-config.ts';
import type { AgentError, StructuredOutputSchema } from './model-stream.ts';
import type { TokenUsage } from './usage.ts';

export const SESSION_APPROVAL_MODES = ['read_only', 'always_ask', 'default', 'auto_allow'] as const;
export type SessionApprovalMode = (typeof SESSION_APPROVAL_MODES)[number];

/** 审批结果：approved（单次允许）/ approved_session（本会话自动允许）/ denied（拒绝）/ timed_out / cancelled。 */
export type ApprovalDecision = 'approved' | 'approved_session' | 'denied' | 'timed_out' | 'cancelled';

/** 人工审批提交动作。 */
export const APPROVAL_ACTIONS = ['approve_once', 'approve_session', 'deny'] as const;
export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];

/** 审批提交参数（支持旧版布尔值或新版细粒度动作与纠偏反馈）。 */
export interface ApprovalResolutionInput {
  decision?: ApprovalAction;
  approved?: boolean;
  feedback?: string;
}

/** 待审批的工具调用快照。expiresAt 为超时的时间戳（毫秒）。 */
export interface PendingApproval {
  runId: string;
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  /** 为 false 时，会话级批准按单次批准处理。 */
  allowSessionAutoApprove?: boolean;
  expiresAt?: number;
}

/** 一次询问只收集意见，不改变工具权限。 */
export interface UserQuestion {
  question: string;
  options: Array<{ label: string; description?: string }>;
  multiple?: boolean;
}

export interface QuestionPolicy {
  timeoutMs: number;
  defaultAnswer: string;
  description?: string;
}

export interface PendingQuestion extends UserQuestion {
  runId: string;
  toolCallId: string;
  questionId: string;
  expiresAt: number;
}

/** selected 为从 0 开始的选项下标，自填文本计为一个独立选项。 */
export type QuestionAnswer = { selected?: number[]; text?: string } | { skip: true };

/** 运行中排队等待注入的插话摘要。 */
export interface QueuedSteeringItem {
  id: string;
  preview: string;
  createdAt: number;
  /** 仅在活动队列查询和快照中返回全文。 */
  text?: string;
  attachmentCount?: number;
}

/** 运行中实时插话请求体。 */
export interface SteerRunRequest {
  runId?: string;
  input?: string;
  attachments?: ImageAttachment[];
}

/** 启动运行的请求体。existingUserMessageId 用于原地重试，指向已有的用户消息。 */
export interface StartRunRequest extends ModelSelection {
  input?: string;
  /** 宿主提供的本次运行参考资料；每轮携带，不写入聊天历史，不跨运行或自动传给子代理。 */
  context?: string;
  /**
   * 随本次用户输入提交的持久参考资料：作为参考消息排在新用户消息之前进入当前分支，
   * 参与 Token 计算、窗口裁剪与压缩。只在新建用户输入时生效，与 existingUserMessageId 互斥。
   */
  references?: ReferenceData[];
  attachments?: ImageAttachment[];
  existingUserMessageId?: string;
  /** 本次运行主模型在未吐字前遇到可降级错误（如瞬态失败或余额耗尽）时自动切换的备用模型。 */
  fallbackModel?: ModelSelection;
  /** 可选结构化输出约束；工具调用轮正常循环，最终非工具回复须满足该 JSON Schema。 */
  outputSchema?: StructuredOutputSchema;
}

/** 运行启动成功后返回的信息，包含服务端解析后实际生效的协议、模型与思考强度。 */
export interface StartedRun {
  runId: string;
  sessionId: string;
  protocol: ProtocolFamily;
  model: string;
  reasoningEffort: ThinkingLevelOption;
}

/** 进行中运行的流式草稿，仅保存在服务进程内存中，用于 SSE 快照恢复。 */
export interface StreamingRunSnapshot {
  runId: string;
  turnIndex: number;
  /** 正在等待重试或重试后尚未收到输出时的重试序号，从 1 开始。 */
  retryAttempt?: number;
  thinking: string;
  text: string;
  activeTools: Array<{ id: string; name: string; status: 'running' | 'done'; durationMs?: number }>;
}

/**
 * 运行状态。running 为进行中；waiting_approval 为持久挂起等待人工审批（跨重启可恢复）；
 * completed、cancelled、failed 为终态；queued 为预留值。
 */
export type RunStatus = 'queued' | 'running' | 'waiting_approval' | 'completed' | 'cancelled' | 'failed';

/** 侧边对话最大嵌套深度：根会话 0 → 侧边 1 → 侧边 2（共最多三层，最多连续切两次 /side）。 */
export const MAX_SIDE_SESSION_DEPTH = 2;

/** 从父会话某一分支快照分叉出的附属侧边会话元信息（用户可直接对话，继承主会话能力）。 */
export interface SideSession {
  /** 直接父会话 id。 */
  parentSessionId: string;
  /** 顶层主会话 id，用于工作区归属与侧边家族分组。 */
  rootSessionId: string;
  /** 侧边深度：1 表示第一层侧边对话，2 表示第二层（最深）。 */
  depth: number;
  /** 分叉来源的父会话安全叶子消息 id。 */
  sourceLeafMessageId: string | null;
  /** 复制到本会话中、对应父快照末尾的边界消息 id；其后的消息为本侧边对话新增。 */
  forkBoundaryMessageId: string | null;
}

/** 分叉会话请求参数：默认创建保留在父会话下的侧边对话（kind = 'side'）。 */
export interface ForkSessionRequest {
  /** 可选自定义新会话 id。 */
  id?: string;
  /** 可选标题；缺省时由服务端基于父会话生成。 */
  title?: string;
  /** 指定从父会话哪个节点分叉；省略时取当前活动分支的安全前缀。 */
  leafMessageId?: string | null;
  /** 'side' 创建附属侧边会话（受最大三层限制）；'standalone' 创建独立顶层会话。默认 'side'。 */
  kind?: 'side' | 'standalone';
}

export interface ForkSessionResult<TState = Record<string, unknown>> {
  session: SessionRecord<TState>;
  forkedMessageCount: number;
}

/** 会话记录。 */
export interface SubagentSession {
  parentSessionId: string;
  rootSessionId: string;
  depth: number;
  role: 'subagent';
  modeId: string;
}

/** 会话元数据可改字段：仅这四项，其余字段由服务端维护。服务、仓储与 HTTP 客户端共用同一份定义。 */
export interface SessionMetaPatch {
  title?: string;
  systemPrompt?: string | null;
  autoApprovedTools?: string[];
  approvalMode?: SessionApprovalMode | null;
}

export interface SessionRecord<TState = Record<string, unknown>> {
  id: string;
  title: string | null;
  /** 当前激活分支的叶子消息 id，null 表示尚无消息。 */
  activeLeafId: string | null;
  /** 领域状态，由 buildSystemPrompts 与 buildDynamicContext 读取。 */
  domainState: TState;
  /** 会话级的系统提示（可选）。 */
  systemPrompt?: string | null;
  /** 本会话已批准自动放行的工具名称列表。 */
  autoApprovedTools?: string[];
  /** 未设置等价于 default。 */
  approvalMode?: SessionApprovalMode;
  /** 压缩摘要文本。 */
  contextSummary?: string | null;
  /** 摘要覆盖的最后一条消息 id，applyContextWindow 据此切片。 */
  contextSummaryUntilId?: string | null;
  subagent?: SubagentSession;
  side?: SideSession;
  createdAt: number;
  updatedAt: number;
}

/** 运行记录。 */
export interface RunRecord {
  id: string;
  sessionId: string;
  status: RunStatus;
  /** 触发运行的用户消息 id；旧记录可能保存运行开始前的激活叶子。 */
  triggerMessageId: string | null;
  /** 运行结束时会话的激活叶子 id。 */
  leafMessageId: string | null;
  totalUsage: TokenUsage | null;
  error: AgentError | null;
  startedAt: number;
  endedAt: number | null;
}

/** 只读取当前运行与待处理的审批或问题，无需组装会话快照。 */
export interface RunState {
  run: RunRecord;
  pendingApproval: PendingApproval | null;
  pendingQuestion?: PendingQuestion | null;
}

/** 5 级压缩转录抽脂等级（0 原样 ~ 4 截断早期轮次）。 */
export type TranscriptLevel = 0 | 1 | 2 | 3 | 4;

/** 压缩的可恢复进度计数；不公开未完成摘要正文，避免复制长文本。 */
export interface CompactionProgress {
  operationId: string;
  phase: 'preparing' | 'waiting_shadow' | 'waiting_first_output' | 'summarizing' | 'retrying' | 'committing';
  startedAt: number;
  elapsedMs: number;
  summaryChars: number;
  attempt: number;
}

/** 切换分支的可选参数：支持在离开旧分支时生成交接摘要并挂到目标节点下。 */
export interface SwitchBranchOptions extends ModelSelection {
  /** 为 true 时总结被离开的旧分支，并将摘要节点挂到目标位置成为新叶子。 */
  summarize?: boolean;
  /** 可选的附加摘要要求（仅 summarize 为 true 时生效）。 */
  customInstructions?: string;
}

/** 切换分支的结果。 */
export interface SwitchBranchResult {
  /** 切换后生效的活动叶子 id（生成摘要时为新摘要节点 id）。 */
  leafMessageId: string | null;
  /** 若生成了旧分支摘要，返回提交后的摘要消息。 */
  summaryMessage?: InternalMessage;
  /** 被总结的旧分支有效消息条数。 */
  summarizedCount?: number;
}

/** 压缩成功的结果。 */
export interface CompactionResult<TState = unknown> {
  session: SessionRecord<TState>;
  /** 生成的摘要文本。 */
  summary: string;
  /** 摘要覆盖的最后一条消息 id。 */
  untilMessageId: string;
  /** 被压缩的消息数量。 */
  compactedCount: number;
  /** 本次压缩实际使用的转录抽脂降级等级（0~4）。 */
  transcriptLevel?: TranscriptLevel;
  /** 是否命中了双水位影子预压缩缓存（无需再次请求模型）。 */
  usedShadowCache?: boolean;
  /** Keep Tail 保留的最近鲜活消息数量。 */
  keptTailCount?: number;
  /** Level 4 极端降级时按完整轮次丢弃的早期轮次数。 */
  droppedTurnsCount?: number;
  usage?: TokenUsage;
  /** 压缩前活动上下文的估算 token 数，非模型实际用量。 */
  estimatedTokensBefore?: number;
  /** 压缩后摘要与保留历史的估算 token 数。 */
  estimatedTokensAfter?: number;
  durationMs?: number;
}

/**
 * 权威会话快照。SSE 补发之后、关键操作结束之后下发，客户端据此校正本地状态。
 * eventCursor 为快照对应的事件游标。
 */
export interface SessionState<TState = unknown> {
  session: SessionRecord<TState>;
  /** 激活分支上的消息（根到叶子的顺序）。 */
  activeBranch: InternalMessage[];
  /** 最近一次助手响应触发图片回放保护时，给出对应消息 ID（含旧版用量记录）。 */
  imageReplayStoppedAt?: string;
  activeRunId: string | null;
  /** 当前会话操作的类型（运行或压缩），无操作时为 null。 */
  activeOperation: 'run' | 'compact' | 'extension' | null;
  /** 当前压缩进度；仅保留计数，不在快照中复制生成中的摘要。 */
  compactionProgress?: CompactionProgress | null;
  pendingApproval: PendingApproval | null;
  pendingQuestion?: PendingQuestion | null;
  /** 当前运行队列中尚未消费的插话条目。 */
  queuedSteering?: QueuedSteeringItem[];
  /** 当前会话托管的后台异步任务列表。 */
  backgroundTasks?: BackgroundTaskRecord[];
  streamingDraft: StreamingRunSnapshot | null;
  /** 激活分支全部消息的 token 估算值（未经上下文窗口裁剪）。 */
  estimatedTokens: number;
  eventCursor: number;
}

/** 全局会话目录及其恢复游标。 */
export interface SessionDirectory<TState = unknown> {
  sessions: SessionRecord<TState>[];
  eventCursor: number;
}

/** 按需查询的完整历史，不随会话恢复快照反复传输。 */
export interface SessionHistory {
  allMessages: InternalMessage[];
  runs: RunRecord[];
}

/** 旧版聚合查询的兼容返回面；新宿主分别读取状态、目录与历史。 */
export interface SessionSnapshot<TState = unknown> extends SessionState<TState>, SessionHistory {
  sessions: SessionRecord<TState>[];
}
