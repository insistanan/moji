/**
 * 模型适配器契约（ModelAdapter）与模型调用目标类型（ResolvedModelTarget）。
 *
 * 职责：把各协议（Messages、Chat、Responses、Gemini）的流式调用
 * 统一为 ModelStreamEvent 序列，供 AgentRuntime 的工具循环消费。
 * 具体实现位于 ./adapters/，由 ./registry.ts 按协议创建，
 * 再由 ./resolve-target.ts 结合模型目录与凭证组装为 ResolvedModelTarget。
 *
 * 约定：事件流以 done（正常结束、中止或响应不完整）或 error（失败）作为终止事件。
 * 跨协议历史的消息转换与 thinking 签名隔离由各适配器自行实现，此契约不统一处理。
 */
import type {
  ModelRequest,
  ModelSelection,
  ModelStreamEvent,
  ProtocolFamily,
  ThinkingLevelOption,
} from '#agent/protocol/types.ts';

/**
 * 模型适配器统一接口，每个协议族提供一个实现。
 */
export interface ModelAdapter {
  /** 本适配器对应的协议族，与模型目录条目的 protocol 字段一致。 */
  readonly protocol: ProtocolFamily;
  /** 未显式设置输出上限时的协议默认值；运行时仍会按窗口和剩余总预算收紧。 */
  defaultMaxTokens?(request: ModelRequest): number;
  /**
   * 发起一次流式模型调用，逐步产出统一事件。
   * - 将 systemPrompts、messages、tools 转换为厂商请求格式（消息历史转换由各实现负责）。
   * - request.signal 中止后，以 stopReason 为 aborted 的 done 事件结束。
   * - 上游请求失败以 error 事件返回，retryable 由 AgentRuntime 判断是否重试；
   *   客户端初始化失败（如缺少密钥）则在生成器内直接抛出异常。
   */
  stream(request: ModelRequest): AsyncIterable<ModelStreamEvent>;
}

/**
 * 模型调用目标，由 resolveModelTarget() 生成，可直接用于发起调用。
 */
export interface ResolvedModelTarget {
  /** 已按协议与凭证创建好的适配器实例。 */
  adapter: ModelAdapter;
  /** 发送给上游的模型 ID（如 claude-sonnet-4-5），不是模型目录中的 key。 */
  model: string;
  /** 本次调用的思考强度，已合并请求选择与条目默认值。 */
  reasoningEffort: ThinkingLevelOption;
  /** 稳定的模型路由标识，用于复用跨解析生成的摘要。自定义适配器缺省时按实例区分。 */
  cacheIdentity?: string;
  /** 模型上下文窗口容量（token），来自模型目录配置。 */
  contextWindow?: number;
  maxOutputTokens?: number;
  imageInput?: boolean;
  firstTokenTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  /** 自动压缩触发阈值比例（0.1 - 0.99），来自模型目录配置。 */
  autoCompactThreshold?: number;
  /** 可选：该模型条目配置的默认备用模型选择。 */
  fallbackModel?: ModelSelection;
}
