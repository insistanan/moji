import type { GenerateRequest, GenerateResult } from './generate.ts';
import type { SkillLibrary } from '../skills/library.ts';
import type { EventSource } from '#agent/core/event-bus.ts';
import type { AgentEventEnvelope } from '#agent/protocol/types.ts';
import type { ResolvedModelTarget } from '#agent/model/adapter.ts';
import type { InMemoryModelEntry } from '#agent/model/resolve-target.ts';
import type {
  AgentEventPage,
  AgentEventQuery,
  AgentServiceHooks,
  AppendReferencesRequest,
  AppendReferencesResult,
  ModeDefinition,
  ModelSelection,
  QuestionPolicy,
  ReferencePolicy,
  SkillDefinition,
  ToolDefinition,
  ToolSourceManager,
} from '#agent/protocol/types.ts';
import type { AgentRuntimeConfig } from '#agent/runtime/loop/runtime-config.ts';
import type { BlobStore } from '#agent/storage/blob-store.ts';
import type { SessionRepository } from '#agent/storage/session-repository.ts';
import type { BranchGovernanceState } from '#agent/governance/index.ts';
import type { AgentService } from '#agent/application/service/agent-service.ts';
import type { AgentServiceConfig } from '#agent/application/service/service-config.ts';
import type { RemoteToolChannel } from '#agent/application/remote-tools/remote-tool-broker.ts';
import type { ModeStore } from '#agent/governance/modes/mode-store.ts';
import type { ModeManager } from '#agent/application/modes/mode-manager.ts';
import type { SubagentConfig } from '#agent/application/subagents/policy.ts';
import type { PublicSubagentDefinition } from '#agent/protocol/types.ts';

export type KernelModelSource =
  | InMemoryModelEntry[]
  | { entries: InMemoryModelEntry[] }
  | ((selection: ModelSelection) => ResolvedModelTarget);

/** 内核装配预设：full 保持完整治理与后台任务默认开启；minimal 仅装配极简对话与直出工具，其余按需开启。 */
export type AgentKernelProfile = 'minimal' | 'full';

export interface AgentKernelGovernanceOptions {
  /** 是否注册 skill_import 工具，默认 true。 */
  enableSkillImport?: boolean;
  /** 是否强制技能导入持久化：启用且仓储不支持技能存储时装配失败、导入明确拒绝；默认关闭（有存储则持久化，无存储则仅内存）。 */
  requireSkillPersistence?: boolean;
  /** 是否注册编目元工具及注入编目说明（默认 true）。 */
  enableCatalogTools?: boolean;
  /** 是否注册 switch_mode 工具（当存在至少 1 个模式时默认 true）。 */
  enableModeSwitch?: boolean;
  /** 是否注册后台异步任务元工具 task_list / task_output / task_cancel（默认 true）。 */
  enableBackgroundTasks?: boolean;
  /** 是否注册受控分段读取外置超长工具输出的 tool_output_read 元工具（需配置 blobStore，默认 false）。 */
  enableToolOutputRead?: boolean;
  /** 交互式宿主可启用 question 工具，默认关闭。 */
  enableQuestions?: boolean;
  /** 启用选项提问时，由宿主指定等待期限、缺省回答和工具描述。 */
  questionPolicy?: QuestionPolicy;
  /** 模式切换是否默认征求用户同意，默认 true。 */
  confirmBeforeModeSwitch?: boolean;
  /** 单次 run 内允许自动/模型触发切换模式的最大次数，默认 2。 */
  maxModeSwitchesPerRun?: number;
  /** 第 1 层静态提示词直接内联模式清单的数量上限，超出后自动折叠由 catalog_search 发现，默认 8。 */
  maxInlineModes?: number;
  /** 是否在末尾动态上下文中始终注入已加载 Skill 的全文（默认仅在发生过压缩后自动从库中回填正文，平时省 token）。 */
  includeLoadedSkillInstructionsInTail?: boolean;
}

export interface AgentKernelExtensionContext<TState = unknown> {
  readonly tools: ToolSourceManager<TState>;
  readonly events: EventSource<AgentEventEnvelope<TState>>;
  readonly sessions: import('./extension-contracts.ts').ExtensionSessionReadView<TState>;
  /** 按游标补读持久事件；实时订阅断开后据此续读，结果不含临时增量事件。 */
  queryEvents(query: AgentEventQuery): Promise<AgentEventPage<TState>>;
  /** 受控追加参考资料：只写会话收件箱，不暴露仓库或消息树写指针。 */
  appendReferences(sessionId: string, request: AppendReferencesRequest): Promise<AppendReferencesResult>;
  registerHooks(hooks: AgentServiceHooks<TState>): void;
  registerToolAuthorizer(authorizer: import('./extension-contracts.ts').ExtensionToolAuthorizer<TState>): void;
  registerContextContributor(contributor: import('./extension-contracts.ts').ContextContributor<TState>): void;
}

export interface AgentKernelExtension<TState = unknown> {
  readonly id: string;
  /** 同步装配；需要连接外部服务时由宿主在创建内核后启动。 */
  setup(ctx: AgentKernelExtensionContext<TState>): void;
  close?(): Promise<void> | void;
}

export interface CreateAgentKernelConfig<TState = Record<string, unknown>> {
  /** 装配预设：默认 'full'；传 'minimal' 时默认关闭编目、技能导入与后台任务，按需显式覆盖。 */
  profile?: AgentKernelProfile;
  skillRoots?: string[];
  skillScanIntervalMs?: number;
  /** 模型来源：内存目录或解析契约；文件配置由装配层通过解析回调接入。 */
  models: KernelModelSource;
  /** 可选主会话默认备用模型（运行级 StartRunRequest.fallbackModel 与模型条目 fallbackModel 优先）。 */
  fallbackModel?: ModelSelection;
  /** 可选自定义仓储；缺省时按 dbPath（默认 ':memory:'）创建 SqliteSessionRepository。 */
  repo?: SessionRepository<TState>;
  dbPath?: string;
  /** 由内核创建和关闭，与 repo、dbPath 互斥。 */
  storage?: { kind: 'sqlite'; path: string } | { kind: 'postgres'; connectionString: string; schema?: string };
  /** 过渡期旧库；迁移完成后移除此项。 */
  legacyStorage?: CreateAgentKernelConfig<TState>['storage'];
  migration?: { cursorGap?: number; intervalMs?: number };
  blobStore?: BlobStore;
  createInitialState?: () => TState;
  /** 静态基础指令（冻结在第 1 层系统提示词前缀最前面）。 */
  baseSystemPrompt?: string;
  /** 宿主自定义末尾动态上下文（追加至第 3 层尾区，不破坏前置 KV Cache）。 */
  buildDynamicContext?: AgentRuntimeConfig<TState>['buildDynamicContext'];
  /** 外部宿主注册的工具列表（visibility 默认 'direct'，可设 'deferred' 或 'hidden'）。 */
  tools?: ToolDefinition<any, TState>[];
  /** 按需装配宿主主动连接的远程工具通道，默认关闭。 */
  remoteTools?: boolean;
  /** 外部宿主预置 Skill 列表（与 SQLite 中持久化的 imported_skills 合并）。 */
  skills?: SkillDefinition[];
  /** 外部宿主注册的模式清单；为空时不限制工具模式。 */
  modes?: ModeDefinition[];
  builtinModes?: ModeDefinition[];
  modeStore?: ModeStore;
  defaultModeId?: string;
  governance?: AgentKernelGovernanceOptions;
  hooks?: AgentServiceHooks<TState> | Array<AgentServiceHooks<TState>>;
  extensions?: readonly AgentKernelExtension<TState>[];
  /** 持久参考资料的单条、批次、收件箱容量与最长等待时间上限。 */
  referencePolicy?: ReferencePolicy;
  autoCompact?: AgentServiceConfig<TState>['autoCompact'];
  backgroundTasks?: AgentServiceConfig<TState>['backgroundTasks'];
  /** 宿主显式配置子代理的固定模式和只读直出工具。 */
  subagents?: SubagentConfig;
  /** 默认 0，持续等待审批或取消。仅显式指定正数时才设置审批期限。 */
  approvalTimeoutMs?: number;
  compactionTimeoutMs?: number;
  compactionTimeouts?: AgentServiceConfig<TState>['compactionTimeouts'];
  compactionSystemPrompt?: string;
  runtimeOptions?: Partial<
    Pick<
      AgentRuntimeConfig<TState>,
      | 'maxTurns'
      | 'loopGuard'
      | 'maxTruncatedToolRecoveries'
      | 'maxTokens'
      | 'contextPolicy'
      | 'maxHistoryTokens'
      | 'maxTotalTokens'
      | 'maxRunDurationMs'
      | 'modelTimeoutMs'
      | 'modelFirstTokenTimeoutMs'
      | 'modelStreamIdleTimeoutMs'
      | 'maxModelRetries'
      | 'retryBaseDelayMs'
      | 'maxRetryDelayMs'
      | 'defaultToolTimeoutMs'
      | 'defaultMaxToolOutputChars'
      | 'maxConcurrentTools'
      | 'sleepFn'
    >
  >;
}

export interface AgentKernel<TState = Record<string, unknown>> {
  readonly service: AgentService<TState>;
  /** 独立文本推理，不占用会话运行锁，不写消息。 */
  generate(request: GenerateRequest): Promise<GenerateResult>;
  readonly migration?: {
    progress(): { remaining: number; migrated: number; failed: number };
    migrateNext(): Promise<boolean>;
  };
  readonly remoteTools?: RemoteToolChannel;
  readonly skills: SkillLibrary;
  readonly modeManager: ModeManager;
  readonly tools: ToolSourceManager<TState>;
  listSubagents(): PublicSubagentDefinition[];
  getBranchGovernanceState: (sessionId: string) => Promise<BranchGovernanceState>;
  /** 受控查询：返回只读克隆，避免宿主修改内部注册表。 */
  listModes(): ReadonlyArray<Readonly<ModeDefinition>>;
  getMode(modeId: string): Readonly<ModeDefinition> | undefined;
  close: (options?: { preservePendingApprovals?: boolean }) => Promise<void>;
}
