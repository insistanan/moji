import type { TypedEventBus } from '#agent/core/event-bus.ts';
import type { ModelAdapter, ResolvedModelTarget } from '#agent/model/adapter.ts';
import type {
  AgentEvent,
  AgentEventEnvelope,
  AgentRuntimeHooks,
  SessionRecord,
  ImageAttachment,
  InternalMessage,
  ModelSelection,
  ToolDefinition,
  ContextPolicy,
  ContextUsageEstimate,
  ModelCallRecord,
} from '#agent/protocol/types.ts';
import type { BlobStore } from '#agent/storage/blob-store.ts';
import type { CommittedMessageBatch, NewMessage, SessionRepository } from '#agent/storage/session-repository.ts';
import type { LoopGuardConfig } from '#agent/runtime/guards/loop-detector.ts';
import type { BackgroundTaskManager } from '#agent/runtime/tasks/background-tasks.ts';
import type {
  ApprovalHandler,
  ToolAuthorizer,
  ToolExecutionResolver,
  ToolExecutorDeps,
} from '#agent/runtime/tools/tool-executor.ts';
import type { ContextWindowResult } from '#agent/runtime/context/context-window.ts';

type TurnModel = Pick<ResolvedModelTarget, 'adapter' | 'model'> & Partial<ResolvedModelTarget>;

export interface ConsumeReferenceInboxRequest<TState> {
  sessionId: string;
  runId: string;
  trailingMessages: Array<NewMessage & { runId: string }>;
  signal: AbortSignal;
  /** 仅有待投递项时才提前解析本轮模型，计算留给可选资料的额度。 */
  availableTokens(session: SessionRecord<TState>, history: ContextWindowResult): Promise<number>;
}

/** 运行中从队列消费的插话条目。 */
export interface RuntimeSteeringMessage {
  id: string;
  text: string;
  attachments?: ImageAttachment[];
  createdAt: number;
}

/** AgentRuntime 的依赖与可选调参。未设置的数值参数回退到 resilience.ts 中的 DEFAULT_* 常量。 */
export interface AgentRuntimeConfig<TState> {
  /** 模型协议适配器，负责流式请求与跨协议转换。 */
  adapter: ModelAdapter;
  /** 上游模型 id。 */
  model: string;
  /** 稳定路由标识，供摘要缓存区分上游接口。 */
  cacheIdentity?: string;
  /** 消息树与领域状态的持久化实现。 */
  repo: Pick<
    SessionRepository<TState>,
    | 'getSession'
    | 'getDomainState'
    | 'setDomainState'
    | 'getActiveBranchMessages'
    | 'createRun'
    | 'finishRun'
    | 'appendRunEventWithSessionEvent'
    | 'commitMessageWithEvent'
    | 'commitMessageBatchWithEvents'
    | 'recordToolExecutionIntent'
  >;
  /** 可用工具列表；运行时内部按名称建立索引。 */
  tools: ToolDefinition<any, TState>[];
  /** 静态系统提示。不应包含会变化的内容（那部分由 buildDynamicContext 注入），以保持 Prompt Cache 前缀稳定。 */
  buildSystemPrompts: (
    state: Readonly<TState>,
    sessionSystemPrompt?: string | null,
    meta?: { sessionId: string; runId: string; summary?: string | null }
  ) => Array<{ text: string; cacheControl?: 'ephemeral' }>;
  /**
   * Optional dynamic context (such as mutable DomainState or active governance tail context).
   * Non-empty text is appended to the tail of `messages` (ephemeral, never persisted)
   * so the [Tools + SystemPrompts + HistoryPrefix] KV cache stays intact.
   */
  buildDynamicContext?: (
    state: Readonly<TState>,
    meta?: { sessionId: string; runId: string; turnIndex: number; summary?: string | null }
  ) => string | null | undefined | Promise<string | null | undefined>;
  /** 可选每轮模型解析覆盖（例如运行时动态切换 Mode 后的 modelOverride）。 */
  resolveTurnModel?: (ctx: {
    sessionId: string;
    runId: string;
    turnIndex: number;
  }) => TurnModel | undefined | Promise<TurnModel | undefined>;
  /** 同一运行内，在未产生输出的瞬态错误耗尽重试后切换。 */
  resolveFallbackModel?: () => ResolvedModelTarget;
  /** 可选工具执行前解析器（如解包 call_loaded_tool 权限/并发或做静态安全预拦截）。 */
  resolveToolExecution?: ToolExecutionResolver<TState>;
  /** 在排队或审批期间卸载/替换的工具，不得再开始执行。 */
  checkToolAvailability?: ToolExecutorDeps<TState>['checkToolAvailability'];
  /** 代理目标解析完成后，对实际要执行的工具裁决权限。 */
  authorizeTool?: ToolAuthorizer<TState>;
  metaToolNames?: ReadonlySet<string>;
  /** 可选生命周期钩子（单个或数组），用于拦截或扩展模型调用与工具执行。 */
  hooks?: AgentRuntimeHooks<TState> | Array<AgentRuntimeHooks<TState>>;
  /** 可选 BlobStore，启用时自动外部化图片附件并在模型请求前按需回填。 */
  blobStore?: BlobStore;
  /** 判断工具是否已获本会话自动放行。 */
  isToolAutoApproved?: (toolName: string) => boolean;
  /** null 表示本次没有资料，调用方沿用普通消息提交路径。空数组表示收件箱已消费，资料均被跳过。 */
  consumeReferences?: (request: ConsumeReferenceInboxRequest<TState>) => Promise<CommittedMessageBatch<TState> | null>;
  /** 从运行中插话队列取出待注入的用户消息（并清空已取出的条目）。 */
  consumeSteering?: () => RuntimeSteeringMessage[];
  /** 查询当前是否还有待注入的插话。 */
  hasPendingSteering?: () => boolean;
  /** turn 读取可附带的临时通知，wake 只查询能单独触发续轮的通知。 */
  readTaskNotifications?: (
    mode: 'turn' | 'wake'
  ) => Array<{ taskId: string; text: string }> | Promise<Array<{ taskId: string; text: string }>>;
  acknowledgeTaskNotifications?: (taskIds: string[]) => void | Promise<void>;
  /** 宿主过滤的通知留待自然续轮，避免仅凭同一批通知再次自动唤醒。 */
  deferTaskNotifications?: (taskIds: readonly string[]) => void;
  waitBeforeNextTurn?: (signal: AbortSignal, onWaitingForUser: (waiting: boolean) => void) => Promise<void>;
  /** 可选轮次护栏；默认不设轮次上限，由累计 token 与运行超时控制。 */
  maxTurns?: number;
  /** 重复工具调用与连续全错止损；不改变正常对话的轮次上限。 */
  loopGuard?: LoopGuardConfig;
  /** 半截工具调用最多尝试重新规划的次数，默认 1。 */
  maxTruncatedToolRecoveries?: number;
  /** 单次模型输出上限，与整场累计 maxTotalTokens 分开。 */
  maxTokens?: number;
  maxOutputTokens?: number;
  imageInput?: boolean;
  contextPolicy?: ContextPolicy;
  /** 子运行用自己的预算，调用账目通过根运行标识汇总整棵委派树。 */
  rootRunId?: string;
  onContextEstimate?: (estimate: ContextUsageEstimate, target: ResolvedModelTarget) => void;
  /** 在完整工具回合之间压缩；返回 true 后运行时重新从仓库组装请求。 */
  compactContext?: (ctx: {
    sessionId: string;
    runId: string;
    target: ResolvedModelTarget;
    estimatedTokens: number;
    inputBudget: number;
    signal: AbortSignal;
    reason: 'threshold' | 'overflow';
    remainingTokens?: number;
    recordCall: (call: ModelCallRecord) => void | Promise<void>;
  }) => Promise<boolean>;
  /** 历史上下文的 token 预算，交给 applyContextWindow 裁剪。 */
  maxHistoryTokens?: number;
  /** 默认模型的上下文窗口。切换模型时按目标窗口重新计算历史预算。 */
  contextWindow?: number;
  /** 模型目录指定的自动压缩水位；不会晚于 85% 输入预算。 */
  autoCompactThreshold?: number;
  /** 宿主为未声明窗口的模型提供的容量；切换模型时不沿用前一个模型的窗口。 */
  defaultContextWindow?: number;
  /** 单次运行累计 input + output token 的上限；0 或负数表示不限制。 */
  maxTotalTokens?: number;
  /** 单次运行的最长工作时长（毫秒），不计人工审批与回答问题的等待。0 或负数表示不限制。 */
  maxRunDurationMs?: number;
  /** 单次模型请求的超时（毫秒），每次重试重新计时；0 或负数表示不限制。 */
  modelTimeoutMs?: number;
  /** 等待首段有效输出，默认 5 分钟，DeepSeek 和 Gemini 默认 10 分钟。0 关闭。 */
  modelFirstTokenTimeoutMs?: number;
  /** 相邻有效输出间的空闲上限，默认 15 分钟。0 关闭。 */
  modelStreamIdleTimeoutMs?: number;
  /** 模型目录独立于运行时默认值的超时覆写。 */
  firstTokenTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  /** 默认最多重试 10 次，其中本地超时最多 3 次。网络不可达独立等待 1 小时。显式设置后统一按次数限制，不含首次请求。 */
  maxModelRetries?: number;
  /** 指数退避的基准延迟（毫秒）。 */
  retryBaseDelayMs?: number;
  maxRetryDelayMs?: number;
  /** 工具未单独配置 timeoutMs 时使用的默认超时（毫秒）。 */
  defaultToolTimeoutMs?: number;
  /** 工具未单独配置 maxOutputChars 时使用的默认输出上限。 */
  defaultMaxToolOutputChars?: number;
  /** 同一批并发安全工具的最大并发数。 */
  maxConcurrentTools?: number;
  /** 退避等待函数，默认 sleepWithAbort；测试中可注入以避免真实等待。 */
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 工具审批回调；未提供时，需要审批的工具一律视为被拒绝。 */
  approvalHandler?: ApprovalHandler;
  questionHandler?: ToolExecutorDeps<TState>['questionHandler'];
  persistApproval?: (request: Parameters<ApprovalHandler>[0]) => Promise<void>;
  approvalTimeoutMs?: number;
  /** 后台异步任务管理器与默认唤醒模型选择（由 AgentService 注入）。 */
  taskManager?: BackgroundTaskManager;
  defaultWakeSelection?: ModelSelection;
  toolContextPolicy?: ToolExecutorDeps<TState>['contextPolicy'];
  /** 运行时使用的事件总线；未提供时自动创建。 */
  eventBus?: TypedEventBus<AgentEvent<TState>>;
  /** 同一服务的并发运行可共享 I/O 让行点。 */
  /** 返回等待信号时须在 await 后重新检查，避免并发等待者同时恢复占满事件循环。 */
  ioCheckpoint?: () => Promise<void> | undefined;
  /** 非终态事件发布失败会中止运行。终态已经提交时只记录发布故障。 */
  publishEvent?: (event: AgentEvent<TState>, committed?: AgentEventEnvelope<TState>) => void | Promise<void>;
  /** 治理记录成功写入消息树后的窄回调，供应用层发布治理事实（如 mode_switched）。 */
  onGovernanceCommitted?: (ctx: { sessionId: string; runId: string; message: InternalMessage }) => void | Promise<void>;
}
