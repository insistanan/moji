/**
 * 运行时与应用服务提供给宿主的生命周期回调。
 */
import type { ContentBlock } from './messages.ts';
import type { ModelRequest } from './model-stream.ts';
import type { CompactionResult } from './sessions.ts';
import type { SkillDefinition, SkillImportAnalysis } from './governance.ts';
import type { BackgroundTaskRecord } from './tasks.ts';
import type { ToolExecutionOutput } from './tools.ts';
import type { TokenUsage } from './usage.ts';

/** 钩子执行时的基础上下文。 */
export interface AgentHookContext<TState = unknown> {
  sessionId: string;
  runId: string;
  turnIndex?: number;
  getState: () => Promise<Readonly<TState>>;
  signal: AbortSignal;
}

/** 运行时生命周期钩子：支持拦截或改写模型请求、模型响应、工具执行前后。 */
export interface AgentRuntimeHooks<TState = unknown> {
  beforeModelRequest?: (
    ctx: AgentHookContext<TState> & { request: ModelRequest }
  ) => Promise<ModelRequest | void> | ModelRequest | void;
  afterModelResponse?: (
    ctx: AgentHookContext<TState> & {
      assistantBlocks: ContentBlock[];
      turnUsage: TokenUsage;
      stopReason: string;
    }
  ) => Promise<void> | void;
  /** 整批预处理阶段执行：返回的最终输入随后用于权限、审批与执行；不得产生业务副作用。 */
  beforeToolExecute?: (
    ctx: AgentHookContext<TState> & {
      toolCallId: string;
      toolName: string;
      input: unknown;
    }
  ) =>
    | Promise<{ input?: unknown; block?: { reason: string } } | void>
    | { input?: unknown; block?: { reason: string } }
    | void;
  afterToolExecute?: (
    ctx: AgentHookContext<TState> & {
      toolCallId: string;
      toolName: string;
      input: unknown;
      output: ToolExecutionOutput;
      durationMs: number;
    }
  ) => Promise<ToolExecutionOutput | void> | ToolExecutionOutput | void;
}

/** 应用服务层扩展钩子：在运行时钩子之外额外覆盖上下文压缩、模式切换与编目演进生命周期。 */
export interface AgentServiceHooks<TState = unknown> extends AgentRuntimeHooks<TState> {
  onCompaction?: (ctx: {
    sessionId: string;
    operationId: string;
    phase: 'started' | 'finished' | 'failed';
    /** 仅 started 阶段提供：本次压缩计划的覆盖边界。成功以 finished 的 result 为准。 */
    untilMessageId?: string;
    result?: CompactionResult<TState>;
    error?: Error;
  }) => Promise<void> | void;
  onModeSwitch?: (ctx: {
    sessionId: string;
    runId?: string;
    fromModeId: string | null;
    toModeId: string;
    reason?: string;
  }) => Promise<void> | void;
  onSkillImported?: (ctx: {
    sessionId?: string;
    skill: SkillDefinition;
    analysis: SkillImportAnalysis;
    /** 候选是否成为当前生效内容；仅登记冲突时为 false。 */
    applied?: boolean;
  }) => Promise<void> | void;
  onCatalogDelta?: (ctx: {
    sessionId: string;
    fromVersion: number;
    toVersion: number;
    summary: string;
  }) => Promise<void> | void;
  onBackgroundTaskEvent?: (ctx: {
    sessionId: string;
    event: 'spawned' | 'completed' | 'failed' | 'cancelled';
    task: BackgroundTaskRecord;
  }) => Promise<void> | void;
}
