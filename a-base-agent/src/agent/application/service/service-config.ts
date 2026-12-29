import type { AgentServiceHooks, InternalMessage, ModelSelection, ReferencePolicy } from '#agent/protocol/types.ts';
import type { CompactionTimeouts } from '#agent/application/compaction/timeouts.ts';
import type { ResolvedModelTarget } from '#agent/model/adapter.ts';
import type { BlobStore } from '#agent/storage/blob-store.ts';
import type { SessionRepository } from '#agent/storage/session-repository.ts';
import type { AgentRuntimeConfig } from '#agent/runtime/loop/runtime-config.ts';
import type { BackgroundTaskManager } from '#agent/runtime/tasks/background-tasks.ts';
import type { SubagentPolicy } from '#agent/application/subagents/policy.ts';

/** AgentService 的依赖配置：存储、初始状态工厂、模型解析器、媒体存储、钩子与运行时参数。 */
export interface AgentServiceConfig<TState> {
  repo: SessionRepository<TState>;
  createInitialState: () => TState;
  onSessionCreated?: (sessionId: string) => void;
  onSessionDeleted?: (sessionId: string) => void;
  /** 本地运行释放时清理运行级缓存，包含停机挂起和终态通知失败。 */
  onRunReleased?: (runId: string) => void;
  resolveModel: (selection: ModelSelection) => ResolvedModelTarget;
  /** 可选主会话默认备用模型（优先级低于本次请求的 fallbackModel 与主模型条目的 fallbackModel）。 */
  fallbackModel?: ModelSelection;
  /** 可选外部媒体存储，启用后图片附件将落盘并仅在消息库中保留 blobId 引用。 */
  blobStore?: BlobStore;
  /** 可选应用层/运行时生命周期钩子（单个或数组）。 */
  hooks?: AgentServiceHooks<TState> | Array<AgentServiceHooks<TState>>;
  /** 持久参考资料的单条、批次、收件箱容量和有效期策略。 */
  referencePolicy?: ReferencePolicy;
  /** 模型感知自动压缩与可选双水位影子预压缩策略配置。 */
  autoCompact?: {
    enabled?: boolean;
    defaultContextWindow?: number;
    defaultThreshold?: number;
    /** 是否启用后台影子预压缩（默认 false；连续多轮对话中 keepTail 滑动会导致自动压缩高失配率，仅推荐在需要手动压缩低延迟时显式开启）。 */
    precompute?: boolean;
    /** 影子预压缩触发水位（默认 0.75，且不超过正式阈值），后台计算不占会话锁。仅在 precompute: true 时生效。 */
    precomputeRatio?: number;
    /** 触发影子预压缩的最小活动窗口 token 门槛（默认 32_000）。仅在 precompute: true 时生效。 */
    precomputeMinTokens?: number;
  };
  /** 可选：压缩摘要生成后、落库前的后处理（例如注入治理状态保护锚点）。 */
  prepareCompactionSummary?: (ctx: {
    sessionId: string;
    summary: string;
    untilMessageId: string;
    branch: InternalMessage[];
  }) => string;
  /** 每次运行开始时冻结直出工具列表。 */
  getRunTools?: () => AgentRuntimeConfig<TState>['tools'];
  /** 可选：判定工具是否允许写入会话级 autoApprovedTools 白名单。 */
  canAutoApproveTool?: (toolName: string) => boolean;
  /** 可选：外部注入或配置通用后台异步任务引擎。 */
  taskManager?: BackgroundTaskManager;
  backgroundTasks?: {
    enabled?: boolean;
    wakeOnComplete?: boolean;
    maxConcurrentPerSession?: number;
    maxRetainedPerSession?: number;
    maxOutputBufferChars?: number;
    shutdownGraceMs?: number;
  };
  // 其余运行时字段（adapter、model、repo 等）由服务为每次运行注入
  runtime: Omit<
    AgentRuntimeConfig<TState>,
    | 'adapter'
    | 'model'
    | 'repo'
    | 'approvalHandler'
    | 'questionHandler'
    | 'approvalTimeoutMs'
    | 'eventBus'
    | 'publishEvent'
    | 'consumeReferences'
  >;
  /** 审批等待的整数毫秒数，最大 2_147_483_647。默认 0 表示一直等待确认或取消。 */
  approvalTimeoutMs?: number;
  // 兼容配置：为所有压缩场景设置共同的总时限。
  compactionTimeoutMs?: number;
  /** 分场景总时限、首段等待与流式空闲限制，0 表示关闭对应限制。 */
  compactionTimeouts?: CompactionTimeouts;
  /** 宿主可提供自己的摘要模板；默认使用领域无关的会话交接模板。 */
  compactionSystemPrompt?: string;
  subagentPolicy?: SubagentPolicy<TState>;
}
