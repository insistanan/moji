/**
 * 进程内工具声明、执行上下文、执行策略与结果。
 * 带 Zod schema 与执行函数的契约仅供进程内使用，不进入浏览器 SDK。
 */
import type { z } from 'zod';
import type { ToolResultPart } from './messages.ts';
import type { CatalogMetadata, ToolVisibility } from './governance.ts';
import type { ToolTasksContext } from './tasks.ts';
import type { UserQuestion } from './sessions.ts';

export interface ToolSourceSummary {
  sourceId: string;
  toolNames: string[];
  updatedAt: number;
  metadata?: Record<string, unknown>;
}

export interface UpsertToolSourceOptions {
  metadata?: Record<string, unknown>;
}

export interface ToolSourceDelta {
  sourceId: string;
  added: string[];
  updated: string[];
  removed: string[];
  catalogVersion: number;
}

export interface ToolSourceManager<TState = unknown> {
  listSources(): ToolSourceSummary[];
  upsertSource(
    sourceId: string,
    tools: ToolDefinition<any, TState>[],
    options?: UpsertToolSourceOptions
  ): ToolSourceDelta;
  removeSource(sourceId: string): ToolSourceDelta | null;
}

/** 工具执行的返回值。 */
export interface ToolExecutionOutput {
  content: ToolResultPart[];
  /** 为 true 时，写入历史的 tool_result 会标记为失败。 */
  isError?: boolean;
  /** 附加信息；超长输出被截断时运行时会写入 truncated 与 originalTextChars。 */
  metadata?: Record<string, unknown>;
}

/** 工具 execute 时拿到的上下文。 */
export interface ToolContext<TState = unknown> {
  sessionId: string;
  runId: string;
  /** 当前模型工具调用的 ID，代理执行仍沿用原始调用 ID。 */
  toolCallId: string;
  /**
   * 本次求值对应的真实工具名；经代理工具转发时是目标工具名，而不是代理本身的名称。
   * 动态审批与参数解析据此区分“模型调用的是代理”和“实际执行的是谁”。
   */
  toolName: string;
  turnIndex: number;
  /** 本轮目标模型是否可接收工具返回的图片。 */
  imageInput?: boolean;
  /** 合并了运行取消与单工具超时的信号，工具应监听它以便及时停止。 */
  signal: AbortSignal;
  /** 仅供声明 userInput 的串行只读工具使用。宿主负责接收输入并响应 signal。 */
  waitForUserInput?: <T>(receive: (signal: AbortSignal) => Promise<T>) => Promise<T>;
  /** 可选的选项提问通道，跳过或超时返回 undefined。 */
  askUser?: (question: UserQuestion, timeoutMs: number) => Promise<string | undefined>;
  /** 读取当前领域状态（只读视图）。 */
  getState: () => Promise<Readonly<TState>>;
  /** 通过 updater 写入新的领域状态；写入仓库后才广播 state_updated。 */
  updateState: (updater: (prev: TState) => TState) => Promise<void>;
  /** 可选实时进度推流回调（产生 ephemeral tool_progress 事件）。 */
  emitProgress?: (message: string, data?: Record<string, unknown>) => void;
  /** 通用后台异步任务引擎接口，支持立即脱手（spawn）与进度/输出查询及取消。 */
  tasks: ToolTasksContext;
}

/** 工具在编目系统中的可选扩展配置。 */
export interface ToolCatalogMeta extends CatalogMetadata {
  visibility?: ToolVisibility;
  /** hidden 工具由扩展按会话提供 Schema，并在审批前校验权限。 */
  sessionGated?: boolean;
  /** 允许子代理显式选择该 hidden 工具；仍要求 readOnly 与模式权限。 */
  subagentSelectable?: boolean;
}

/** 工具预处理结果；实际执行仍交给统一执行器，不能在解析阶段执行目标工具。 */
export interface ToolExecutionResolution<TState = unknown> {
  effectiveToolName?: string;
  effectiveTool?: ToolDefinition<any, TState>;
  effectiveInput?: unknown;
  needsApproval?: boolean;
  allowSessionAutoApprove?: boolean;
  concurrencySafe?: boolean;
  timeoutMs?: number;
  maxTimeoutMs?: number;
  maxOutputChars?: number;
  earlyError?: string;
}

/** 工具定义，即运行时的工具契约。 */
export interface ToolDefinition<TInput = any, TState = unknown> {
  name: string;
  description: string;
  /** Zod 输入 schema：运行时用它校验参数，并据此生成发给模型的 JSON Schema。 */
  inputSchema: z.ZodType<TInput>;
  /** 是否需要人工审批；可为函数，依据已校验的输入动态判断。 */
  requiresApproval?: boolean | ((input: TInput, ctx: ToolContext<TState>) => boolean | Promise<boolean>);
  /** 是否允许通过 approve_session 记入本会话自动放行白名单（默认 true；敏感控制工具如 switch_mode 可设为 false）。 */
  allowSessionAutoApprove?: boolean;
  /** 显式声明不修改业务状态或外部资源；宿主负责保证实际实现遵守声明。未声明时按可写处理。 */
  readOnly?: boolean;
  /** 仅控制调度；还需 readOnly === true 且无需审批，才允许同轮并发。 */
  concurrencySafe?: boolean;
  /** 交互工具由宿主管理输入期限，串行执行，不改变审批要求。 */
  userInput?: boolean;
  /** Progress resets this idle timeout in milliseconds; zero disables it. */
  timeoutMs?: number;
  /** Hard execution deadline; progress does not extend it. */
  maxTimeoutMs?: number;
  /** Maximum characters kept per tool output before middle-truncation */
  maxOutputChars?: number;
  /** 编目元数据：控制工具暴露层级（direct/deferred/hidden）、分类、标签与互斥信息。 */
  catalog?: ToolCatalogMeta;
  /** 可选代理解析：校验目标并返回其执行属性；仅做解析，不能写状态或启动任务。 */
  resolveExecution?: (
    input: TInput,
    ctx: ToolContext<TState>
  ) => ToolExecutionResolution<TState> | Promise<ToolExecutionResolution<TState>>;
  /** 实际执行逻辑。抛出的异常会被运行时转换为 isError 结果。 */
  execute: (input: TInput, ctx: ToolContext<TState>) => Promise<ToolExecutionOutput>;
}
