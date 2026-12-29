import type {
  AgentError,
  AgentEvent,
  AgentEventEnvelope,
  AgentEventFilter,
  ContentBlock,
  ImportedSkillRecord,
  InternalMessage,
  ModelCallPage,
  ModelCallQuery,
  ModelSelection,
  ReferenceInboxSkipReason,
  ReferenceInboxStatus,
  ReferenceInboxSummary,
  RunRecord,
  RunStatus,
  SessionApprovalMode,
  SessionMetaPatch,
  SessionRecord,
  SideSession,
  StoredRunEvent,
  StructuredOutputSchema,
  SubagentSession,
  TokenUsage,
} from '#agent/protocol/types.ts';

/** 原子创建分叉会话的仓储输入（含继承的元数据、摘要与按序克隆的历史消息链）。 */
export interface CreateForkedSessionInput<TState = Record<string, unknown>> {
  sessionId: string;
  title: string;
  domainState: TState;
  systemPrompt?: string | null;
  autoApprovedTools?: string[];
  approvalMode?: SessionApprovalMode;
  contextSummary?: string | null;
  contextSummaryUntilId?: string | null;
  side?: SideSession;
  messages: InternalMessage[];
}

/** 子代理运行所需的仓储窄契约：必须支持创建子会话与查询运行结果。 */
export type SubagentSessionRepository<TState = Record<string, unknown>> = Required<
  Pick<SessionRepository<TState>, 'createSubagentSession' | 'getRuns' | 'getActiveBranchMessages'>
>;

/** 工具执行所需的会话状态读写窄契约。 */
export type ToolStateRepository<TState = Record<string, unknown>> = Pick<
  SessionRepository<TState>,
  'getSession' | 'getDomainState' | 'setDomainState'
>;

export type ApprovalResolvedEvent = Extract<AgentEvent, { type: 'tool_approval_resolved' }>;
export type NewMessage = Omit<InternalMessage, 'parentId'> & { parentId?: string | null };

export type CommittedMessageEvent<TState> = AgentEventEnvelope<TState> & { type: 'message_committed'; cursor: number };

/** 批量提交的每条消息都带持久 message_committed 事件，返回顺序与输入消息一致。 */
export type CommittedMessageBatch<TState> = CommittedMessageEvent<TState>[];

// 收件箱的状态与聚合类型定义在协议层，仓储契约在这里转出，避免两处各写一份枚举。
export type { ReferenceInboxSkipReason, ReferenceInboxStatus, ReferenceInboxSummary };

/** 会话级持久参考收件箱的一条记录；正文仅用于提交，不应写入诊断日志。 */
export interface ReferenceInboxItem {
  id: string;
  sessionId: string;
  anchorMessageId: string;
  sourceRunId?: string;
  branchVersion: number;
  source: string;
  key?: string;
  text: string;
  tokenCount: number;
  receivedOrder: number;
  createdAt: number;
  expiresAt: number;
  status: ReferenceInboxStatus;
  reason?: ReferenceInboxSkipReason;
  committedMessageId?: string;
}

export interface EnqueueReferenceInboxRequest {
  sessionId: string;
  anchorMessageId: string;
  sourceRunId?: string;
  maxPendingItems: number;
  items: Array<{
    id: string;
    source: string;
    key?: string;
    text: string;
    tokenCount: number;
    createdAt: number;
    expiresAt: number;
  }>;
  /** 当前模型有效窗口中的已提交资料，用于同键去重与冲突检测。 */
  effectiveReferences: Array<{ source: string; key: string; text: string }>;
}

export interface EnqueueReferenceInboxResult {
  queued: number;
  duplicates: number;
}

export interface CommitReferenceInboxRequest {
  sessionId: string;
  runId: string;
  now: number;
  /** 调用方观察到并计算消费决定时的活动叶子；事务内不一致则整体失败。 */
  expectedLeafId: string | null;
  decisions: Array<
    | { itemId: string; action: 'commit'; messageId: string; createdAt: number }
    | { itemId: string; action: 'skip'; reason: 'window_budget' | 'duplicate' | 'conflict' }
  >;
  /** 启动时显式 references 与真实用户输入跟在收件箱资料之后，一起原子提交。 */
  trailingMessages: Array<NewMessage & { runId: string }>;
}

export interface CommitReferenceInboxResult<TState> {
  committed: CommittedMessageBatch<TState>;
  skipped: Array<{ itemId: string; reason: ReferenceInboxSkipReason }>;
}

export type ReferenceInboxRepositoryErrorCode =
  | 'REFERENCE_ANCHOR_NOT_FOUND'
  | 'REFERENCE_ANCHOR_STALE'
  | 'REFERENCE_RUN_MISMATCH'
  | 'REFERENCE_CONFLICT'
  | 'REFERENCE_INBOX_FULL';

export class ReferenceInboxRepositoryError extends Error {
  constructor(
    readonly code: ReferenceInboxRepositoryErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'ReferenceInboxRepositoryError';
  }
}

export interface ToolExecutionIntent {
  sessionId: string;
  runId: string;
  assistantMessageId: string;
  toolCallId: string;
  toolName: string;
  readOnly: boolean;
  status: 'pending_approval' | 'in_flight';
}

/** 跨重启恢复审批运行所需的安全上下文（不含任何模型 API 凭证）。 */
export interface DurableApprovalResumeContext {
  turnIndex: number;
  /** 审批前累计的运行时间，不含人工等待。 */
  elapsedRunMs?: number;
  modelSelection: ModelSelection;
  fallbackModel?: ModelSelection;
  outputSchema?: StructuredOutputSchema;
  /** 宿主单次运行注入的参考资料（可选，按需恢复）。 */
  context?: string;
  /** 同批次中在该待审批工具之前已完成的结果，重启续跑直接复用，绝不重跑。 */
  completedToolResults?: Array<Extract<ContentBlock, { type: 'tool_result' }>>;
}

/** 持久化待审批快照，用于服务重启后恢复 waiting_approval 与审批续跑。 */
export interface DurablePendingApproval {
  runId: string;
  sessionId: string;
  assistantMessageId: string;
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  allowSessionAutoApprove: boolean;
  expiresAt?: number;
  resumeContext: DurableApprovalResumeContext;
  createdAt: number;
}

/**
 * 异步仓储契约。写方法 resolve 时提交应已完成，调用方随后才能发布对应事实。
 * 默认 SQLite 支持文件库和 ':memory:'。
 */
export interface SessionRepository<TState = Record<string, unknown>> {
  /** 已存在时原样返回，不覆盖领域状态。 */
  ensureSession(sessionId: string, initialState: TState, title?: string): Promise<SessionRecord<TState>>;
  createSubagentSession?(
    sessionId: string,
    initialState: TState,
    title: string,
    subagent: SubagentSession
  ): Promise<SessionRecord<TState>>;
  /** 原子创建分叉会话并写入继承的消息链、摘要与配置快照。 */
  createForkedSession?(input: CreateForkedSessionInput<TState>): Promise<SessionRecord<TState>>;
  /** 可选的活动模式查询；未实现的宿主仓储仍由内核按分支归约。 */
  isModeInUse?(modeId: string, defaultId: string | null, sessionIds?: readonly string[]): Promise<boolean>;
  listSessions(): Promise<SessionRecord<TState>[]>;
  getSession(sessionId: string): Promise<SessionRecord<TState> | null>;
  /** 激活分支，按根到叶子的因果顺序返回。 */
  getActiveBranchMessages(sessionId: string): Promise<InternalMessage[]>;
  /** 包括非激活分支的全部消息。 */
  getAllSessionMessages(sessionId: string): Promise<InternalMessage[]>;
  /** 意图持久提交后才可执行工具；写入失败禁止产生副作用。 */
  recordToolExecutionIntent(intent: ToolExecutionIntent): Promise<void>;
  /** parentId 缺省时追加到激活叶子；工具结果与执行记录在同一事务闭合。 */
  appendMessage(msg: NewMessage): Promise<InternalMessage>;
  /** 消息、工具登记和事件原子提交；返回后直接广播信封，不再落库。 */
  commitMessageWithEvent(msg: NewMessage & { runId: string }): Promise<CommittedMessageEvent<TState>>;
  /**
   * 一批消息按数组顺序组成连续父子链，并与活动叶子、持久事件在同一事务提交。
   * 只支持启动注入的仓储可单独实现此方法。完整收件箱也可由 commitReferenceInbox 提交启动批次。
   */
  commitMessageBatchWithEvents?(
    messages: Array<NewMessage & { runId: string }>
  ): Promise<CommittedMessageBatch<TState>>;
  /** 后台资料整批原子入箱；锚点、代次、运行归属、容量与幂等均在同一写事务内复核。 */
  enqueueReferenceInbox?(request: EnqueueReferenceInboxRequest): Promise<EnqueueReferenceInboxResult>;
  /** 按持久接收顺序读取待投递项；消费事务会再次校验，调用方不能据此直接写消息。 */
  listPendingReferenceInbox?(sessionId: string, now: number): Promise<ReferenceInboxItem[]>;
  /** 收件箱的数量、耗时与未投递原因聚合；不含资料正文，供诊断读取。 */
  summarizeReferenceInbox?(sessionId: string, now: number): Promise<ReferenceInboxSummary>;
  /** 消费决定、参考消息、尾随启动消息、活动叶子与事件原子提交。 */
  commitReferenceInbox?(request: CommitReferenceInboxRequest): Promise<CommitReferenceInboxResult<TState>>;
  /** 切换到本会话的指定叶子；null 清空激活分支。切换同时递增分支代次并失效旧待投递项。 */
  switchBranchLeaf(sessionId: string, leafMessageId: string | null): Promise<void>;
  updateSessionMeta(sessionId: string, patch: SessionMetaPatch): Promise<SessionRecord<TState>>;
  /** 摘要和覆盖边界一并更新；null 清除。 */
  setContextSummary(
    sessionId: string,
    summary: string | null,
    untilMessageId: string | null
  ): Promise<SessionRecord<TState>>;
  /** 删除会话及其消息、运行、审批和事件。 */
  deleteSession(sessionId: string): Promise<void>;
  getDomainState(sessionId: string): Promise<TState>;
  setDomainState(sessionId: string, state: TState): Promise<void>;
  /** 创建 running 记录，triggerMessageId 指向触发本次运行的用户消息。 */
  createRun(sessionId: string, runId?: string, triggerMessageId?: string): Promise<string>;
  finishRun(runId: string, status: RunStatus, totalUsage: TokenUsage, error?: AgentError): Promise<void>;
  getRuns(sessionId: string): Promise<RunRecord[]>;
  /** 按主键读取，不能通过扫描会话或历史实现。 */
  getRun(runId: string): Promise<RunRecord | null>;
  appendEvent(sessionId: string, runId: string, event: AgentEvent<TState>): Promise<void>;
  /** 运行追踪与公共订阅共享同一条原子持久事件。 */
  appendRunEventWithSessionEvent(
    sessionId: string,
    runId: string,
    event: AgentEvent<TState>
  ): Promise<AgentEventEnvelope<TState>>;
  getSessionEvents(sessionId: string, limit?: number): Promise<StoredRunEvent[]>;
  appendSessionEvent(sessionId: string, event: AgentEvent<TState>): Promise<AgentEventEnvelope<TState>>;
  /** 删除数据后仍不回退的全局游标。 */
  getEventCursor(): Promise<number>;
  getEventsAfter(cursor: number, limit?: number, filter?: AgentEventFilter): Promise<AgentEventEnvelope<TState>[]>;
  /** 合并本会话事件与全局会话生命周期事件后分页。 */
  getSubscriptionEventsAfter?(sessionId: string, cursor: number, limit: number): Promise<AgentEventEnvelope<TState>[]>;
  queryModelCalls(query: ModelCallQuery): Promise<ModelCallPage>;
  saveImportedSkills?(records: ImportedSkillRecord[]): Promise<void>;
  saveImportedSkill?(record: ImportedSkillRecord): Promise<void>;
  listImportedSkills?(): Promise<ImportedSkillRecord[]>;
  deleteImportedSkill?(name: string): Promise<void>;
  /** 原子保存快照并把运行切到 waiting_approval。 */
  savePendingApproval?(record: DurablePendingApproval): Promise<void>;
  getPendingApproval?(runId: string): Promise<DurablePendingApproval | null>;
  getSessionPendingApproval?(sessionId: string): Promise<DurablePendingApproval | null>;
  listPendingApprovals?(): Promise<DurablePendingApproval[]>;
  /** 同一事务提交审批决定、移除快照并切回 running；标识不匹配或已领取返回 null。 */
  claimPendingApproval?(event: ApprovalResolvedEvent): Promise<AgentEventEnvelope<TState> | null>;
  close(): Promise<void>;
}

/** 校验模型调用账目分页参数并返回默认值；SQLite、PostgreSQL 与迁移仓储共用。 */
export function resolveModelCallPagination(query: ModelCallQuery): { after: number; limit: number } {
  const after = query.after ?? 0;
  const limit = query.limit ?? 100;
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new Error('Invalid model call pagination');
  }
  return { after, limit };
}
