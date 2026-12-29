/**
 * 进程内公共入口：供与服务同进程的宿主直接使用 Agent 微内核、AgentService、工具 SDK。
 * 依赖 Node 运行时（如 node:crypto），不应在浏览器端导入；浏览器端使用 src/agent/client/index.ts。
 *
 * 注意：这里只暴露宿主装配所需的受控入口与协议类型，治理引擎实现原语
 * （CatalogRegistry / ModeRegistry / ToolRouter 等）不对外暴露，统一从内部路径导入。
 */
export { AgentService } from '#agent/application/service/agent-service.ts';
export type { AgentServiceConfig, ResolvedModelTarget } from '#agent/application/service/agent-service.ts';

/** 公共入口只暴露受控的 AgentKernel 视图，不暴露内核内部引用（registry/repo/modeRegistry）。 */
export type { GenerateRequest, GenerateResult } from '#agent/application/kernel/generate.ts';
export { createAgentKernel } from '#agent/application/kernel/kernel.ts';
export type {
  AgentKernel,
  AgentKernelGovernanceOptions,
  AgentKernelProfile,
  CreateAgentKernelConfig,
  KernelModelSource,
} from '#agent/application/kernel/kernel-config.ts';

export { AgentServiceError } from '#agent/application/service/service-error.ts';
export type { CompactionTimeouts } from '#agent/application/compaction/timeouts.ts';
export { ModelSelectionError } from '#agent/model/resolve-target.ts';
export {
  createMemoryModelResolver,
  createPassthroughModelResolver,
  resolveModelTarget,
} from '#agent/model/resolve-target.ts';
export type { InMemoryModelEntry } from '#agent/model/resolve-target.ts';
export { ModelsStore, ModelConfigError } from '#agent/model/models-store.ts';
export { ModeManager } from '#agent/application/modes/mode-manager.ts';
export { createBuiltinModes } from '#agent/governance/modes/builtin-modes.ts';
export { JsonModeStore } from '#agent/storage/json/mode-store.ts';
export type { ModeStore } from '#agent/governance/modes/mode-store.ts';
// 通用工具定义 SDK；参考宿主实现位于 examples/。
export { defineTool, toolResult } from '#agent/tools/define-tool.ts';
export { createToolOutputReadTool, type ToolOutputReadOptions } from '#agent/tools/tool-output-read.ts';
export { zodOutputSchema } from '#agent/tools/output-schema.ts';
export type { RemoteToolChannel } from '#agent/application/remote-tools/remote-tool-broker.ts';
export type { AgentKernelExtension, AgentKernelExtensionContext } from '#agent/application/kernel/kernel-config.ts';
export type {
  ExtensionSessionReadView,
  ExtensionToolAuthorizer,
  ContextContribution,
  ContextContributor,
} from '#agent/application/kernel/extension-contracts.ts';
export type { DefineToolOptions, ToolResultHelpers } from '#agent/tools/define-tool.ts';
// 供宿主通过 HTTP/SSE 连接已运行的服务，与进程内的 AgentService 不共享内存状态
export { HttpAgentClient, AgentClientError } from '#agent/client/http-client.ts';
export type { AgentTransportFrame } from '#agent/client/http-client.ts';
// 只读订阅视图：宿主可以订阅事件，但不能从外部发布事件
export type { EventSource } from '#agent/core/event-bus.ts';
export { attachAgentEventSink } from '#agent/listeners/event-sink.ts';
export type { EventSinkHandle } from '#agent/listeners/event-sink.ts';
export { attachAgentTraceListener } from '#agent/listeners/jsonl-trace-listener.ts';
export type { JsonlTraceHandle, JsonlTraceOptions } from '#agent/listeners/jsonl-trace-listener.ts';
export type { ModelAdapter } from '#agent/model/adapter.ts';
export { BlobStore, type SavedTextArtifact, type TextArtifactSlice } from '#agent/storage/blob-store.ts';
export { FallbackBlobStore } from '#agent/storage/fallback-blob-store.ts';
export { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
export { ReferenceInboxRepositoryError } from '#agent/storage/session-repository.ts';
export type {
  DurableApprovalResumeContext,
  DurablePendingApproval,
  SessionRepository,
  ToolExecutionIntent,
} from '#agent/storage/session-repository.ts';
// 对话压缩（5 级转录降级、7+1 结构化摘要、Keep Tail）
export {
  COMPACTION_SUMMARY_SYSTEM_PROMPT,
  DEFAULT_FORMAL_COMPACT_RATIO,
  DEFAULT_MAX_COMPACTION_INPUT_TOKENS,
  DEFAULT_PRECOMPUTE_MIN_TOKENS,
  DEFAULT_PRECOMPUTE_RATIO,
  KEEP_TAIL_CONTEXT_RATIO,
  MAX_KEEP_TAIL_TOKENS,
  prepareCompaction,
} from '#agent/runtime/context/compaction.ts';
export type { CompactionPlan, PrepareCompactionOptions } from '#agent/runtime/context/compaction.ts';
// 通用后台异步任务引擎
export { BackgroundTaskManager } from '#agent/runtime/tasks/background-tasks.ts';
export type {
  BackgroundTaskLifecycleListener,
  BackgroundTaskManagerConfig,
} from '#agent/runtime/tasks/background-tasks.ts';
// 可选 MCP 工具源扩展（核心零强依赖，传输层由宿主按需装配）
export {
  createMcpHttpTransport,
  createMcpStdioTransport,
  createMcpToolSourceExtension,
  McpClient,
} from '#agent/extensions/mcp/index.ts';
export type {
  McpCallToolResult,
  McpClientOptions,
  McpHttpClient,
  McpHttpTransportOptions,
  McpStdioTransportOptions,
  McpToolDescriptor,
  McpToolPolicy,
  McpToolSourceExtension,
  McpToolSourceExtensionOptions,
  McpTransport,
} from '#agent/extensions/mcp/index.ts';
// 跨协议统一类型（消息、事件、模型配置等），是类型的单一事实源
export type * from '#agent/protocol/types.ts';
export {
  APPROVAL_ACTIONS,
  BACKGROUND_TASK_STATUSES,
  MAX_SIDE_SESSION_DEPTH,
  MODEL_CALL_KINDS,
  PROTOCOL_FAMILIES,
  SESSION_APPROVAL_MODES,
  THINKING_LEVEL_OPTIONS,
  isReferenceMessage,
  isUserInputMessage,
} from '#agent/protocol/types.ts';
