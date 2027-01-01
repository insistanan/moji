/**
 * 领域与协议类型按职责拆分在 protocol/ 内的各文件中，本文件只做汇总导出。
 * 进程内 SDK 与既有引用继续从这里导入，不需要改路径。
 * 浏览器 SDK 另行显式列出可传输的类型，不导入带执行函数或 Zod schema 的契约。
 *
 * 修改事件结构或 API 负载时，需同步检查 TypedEventBus、HTTP 路由与客户端 SSE 消费逻辑。
 */
export type {
  BlockOpaqueMeta,
  BranchSummaryMetadata,
  ContentBlock,
  GovernanceDeltaPayload,
  ImageAttachment,
  InternalMessage,
  ToolCallBlock,
  ToolResultPart,
} from './messages.ts';

export {
  isReferenceMessage,
  isUserInputMessage,
  type AppendReferencesErrorCode,
  type AppendReferencesRequest,
  type AppendReferencesResult,
  type ReferenceData,
  type ReferenceMetadata,
  type ReferencePolicy,
  type ReferenceInboxSkipReason,
  type ReferenceInboxStatus,
  type ReferenceInboxSummary,
} from './reference.ts';

export {
  PROTOCOL_FAMILIES,
  THINKING_LEVEL_OPTIONS,
  type CreateModelRequest,
  type HealthInfo,
  type ModelConfigMutation,
  type ModelSelection,
  type ProtocolFamily,
  type ProtocolHealthEntry,
  type PublicModelCatalogEntry,
  type PublicModelsConfig,
  type PublicProtocolConfig,
  type ThinkingLevelOption,
  type UpdateModelRequest,
  type UpdateProtocolRequest,
} from './model-config.ts';

export type { AgentError, ModelRequest, ModelStreamEvent, StructuredOutputSchema, ToolSpec } from './model-stream.ts';

export type {
  ContextMeasurement,
  ContextPolicy,
  ContextUsageEstimate,
  ModelCallPage,
  ModelCallQuery,
  ModelCallRecord,
  TokenUsage,
} from './usage.ts';
export { MODEL_CALL_KINDS } from './usage.ts';

export type {
  ToolCatalogMeta,
  ToolContext,
  ToolDefinition,
  ToolExecutionOutput,
  ToolExecutionResolution,
  ToolSourceDelta,
  ToolSourceManager,
  ToolSourceSummary,
  UpsertToolSourceOptions,
} from './tools.ts';

export type {
  RegisteredToolHost,
  RegisterToolHostRequest,
  RemoteToolCall,
  RemoteToolCallIdentity,
  RemoteToolDefinition,
  RemoteToolHostFrame,
  RemoteToolResultSubmission,
} from './remote-tools.ts';

export type {
  BackgroundTaskCompletion,
  BackgroundTaskDetails,
  BackgroundTaskExecutionContext,
  BackgroundTaskHandle,
  BackgroundTaskOutputSlice,
  BackgroundTaskRecord,
  BackgroundTaskStatus,
  SpawnBackgroundTaskOptions,
  ToolTasksContext,
} from './tasks.ts';
export { BACKGROUND_TASK_STATUSES } from './tasks.ts';

export type {
  CatalogMetadata,
  CatalogSearchResponse,
  CatalogSearchResultItem,
  CreateModeRequest,
  ImportedSkillRecord,
  ModeApprovalPolicy,
  ModeDefinition,
  ModeSource,
  ModeToolPolicy,
  PublicModeDefinition,
  PublicModeModelSelection,
  PublicSubagentDefinition,
  SkillConflictCandidate,
  SkillDefinition,
  SkillImportAnalysis,
  SkillSecurityFinding,
  SkillSecurityReport,
  SkillSource,
  ToolVisibility,
  UpdateModeRequest,
} from './governance.ts';

export type {
  ApprovalAction,
  ApprovalDecision,
  ApprovalResolutionInput,
  CompactionProgress,
  CompactionResult,
  ForkSessionRequest,
  ForkSessionResult,
  PendingApproval,
  PendingQuestion,
  QuestionAnswer,
  QuestionPolicy,
  UserQuestion,
  QueuedSteeringItem,
  RunRecord,
  RunState,
  RunStatus,
  SessionApprovalMode,
  SessionMetaPatch,
  SessionRecord,
  SessionSnapshot,
  SessionState,
  SessionHistory,
  SessionDirectory,
  SideSession,
  StartedRun,
  StartRunRequest,
  SteerRunRequest,
  StreamingRunSnapshot,
  SubagentSession,
  SwitchBranchOptions,
  SwitchBranchResult,
  TranscriptLevel,
} from './sessions.ts';
export { APPROVAL_ACTIONS, MAX_SIDE_SESSION_DEPTH, SESSION_APPROVAL_MODES } from './sessions.ts';

export type {
  AgentEvent,
  AgentEventEnvelope,
  AgentEventFilter,
  AgentEventPage,
  AgentEventQuery,
  AgentEventSink,
  AgentTraces,
  StoredRunEvent,
} from './events.ts';

export type { AgentHookContext, AgentRuntimeHooks, AgentServiceHooks } from './hooks.ts';
