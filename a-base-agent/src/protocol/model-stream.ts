/**
 * 模型适配器的请求、发送给模型的工具描述，以及流式响应事件。
 */
import type { BlockOpaqueMeta, InternalMessage } from './messages.ts';
import type { TokenUsage } from './usage.ts';

/** 发送给模型的工具描述；inputJsonSchema 由 Zod 输入 schema 生成。 */
export interface ToolSpec {
  name: string;
  description: string;
  inputJsonSchema: Record<string, unknown>;
}

/** 结构化输出约束（跨协议通用 JSON Schema 声明）。 */
export interface StructuredOutputSchema {
  /** 输出格式标识（须满足 [a-zA-Z0-9_-]{1,64}）。 */
  name: string;
  /** 标准 JSON Schema 对象（顶层通常为 object）。 */
  schema: Record<string, unknown>;
  /** 可选说明，帮助模型理解输出语义。 */
  description?: string;
  /** 是否启用上游严格模式（默认 true）。 */
  strict?: boolean;
}

/** 模型适配器 stream() 的入参。 */
export interface ModelRequest {
  model: string;
  /** 会话 ID：供支持会话/缓存亲和性的协议适配器透传给上游接口（如 Anthropic metadata.user_id、OpenAI prompt_cache_key 与 x-session-id 请求头）。 */
  sessionId?: string;
  /** 分段的系统提示，cacheControl 用于标记可缓存的前缀。 */
  systemPrompts: Array<{ text: string; cacheControl?: 'ephemeral' }>;
  messages: InternalMessage[];
  tools: ToolSpec[];
  /** 可选结构化输出约束；四套协议适配器按原生参数映射，运行时在最终非工具回复处校验。 */
  outputSchema?: StructuredOutputSchema;
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: 'off' | 'low' | 'medium' | 'high';
  /** 中止信号，适配器应据此取消上游请求。 */
  signal?: AbortSignal;
  /** 供应商专有选项，原样透传给对应适配器。 */
  providerOptions?: Record<string, unknown>;
}

/**
 * 统一错误结构。code 为稳定的错误码（如 MODEL_TIMEOUT、RUN_TIMEOUT、MAX_TURNS_EXCEEDED、
 * RUN_FAILED），retryable 表示客户端是否可以重新发起操作。
 */
export interface AgentError {
  code: string;
  message: string;
  retryable: boolean;
  reason?: string;
  /** 进程中断时可能已产生外部副作用、但没有持久结果的工具名称。 */
  interruptedWriteTools?: string[];
}

/**
 * 模型适配器输出的标准化流事件，运行时据此拼装 assistant 消息。
 * 注意：只有 tool_call_done 携带完整参数，error 事件表示流内错误（区别于抛出的异常）。
 */
export type ModelStreamEvent =
  // 普通文本的增量片段。
  | { type: 'text_delta'; delta: string }
  // 思考内容的增量片段。
  | { type: 'thinking_delta'; delta: string }
  // 一段思考结束，携带完整文本与签名。
  | { type: 'thinking_done'; thinking: string; signature?: string; opaque?: BlockOpaqueMeta }
  // 工具调用开始（尚无参数）。
  | { type: 'tool_call_start'; id: string; name: string }
  // 工具参数的增量片段。
  | { type: 'tool_call_delta'; id: string; argsDelta: string }
  // 工具调用完成，携带完整解析后的参数。
  | {
      type: 'tool_call_done';
      id: string;
      name: string;
      input: Record<string, unknown>;
      /** 参数无法解析成对象时的原因，运行时须拒绝执行并返回可纠正的错误结果。 */
      inputParseError?: string;
      opaque?: BlockOpaqueMeta;
    }
  // 本次模型流结束，携带用量与停止原因。incomplete 表示上游没有正常完成响应。
  | {
      type: 'done';
      stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'aborted' | 'incomplete';
      usage: TokenUsage;
      usageReported?: boolean;
      providerMeta?: Record<string, unknown>;
    }
  | { type: 'usage'; usage: TokenUsage }
  // retryable 为 false 时禁止重发。retryRequested 表示上游明确要求重试，供独立推理判断。
  | {
      type: 'error';
      error: AgentError & { status?: number; retryAfterMs?: number; retryRequested?: boolean };
      usage?: TokenUsage;
    };
