/** 同一接口可转发不同模型家族。只有双方家族已知且相同时，才能回放带签名的思考块。 */
import type Anthropic from '@anthropic-ai/sdk';
import type {
  ContentBlock,
  InternalMessage,
  ModelRequest,
  ModelStreamEvent,
  TokenUsage,
} from '#agent/protocol/types.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import { normalizeMessagesBaseURL } from '#agent/model/url-utils.ts';
import { normalizeUsage } from '#agent/protocol/usage.ts';
import {
  adapterRequestOptions,
  abortedStreamEvent,
  finishStreamOnError,
  InvalidModelRequest,
  isUnsupportedFieldError,
  loadSdkModule,
  parseToolArguments,
  THINKING_BUDGET_TOKENS,
  toolArgumentObject,
} from '#agent/model/adapters/shared.ts';

/** Messages 协议适配器。SDK 客户端在首次调用时惰性创建（见 getClient）。 */
export class MessagesAdapter implements ModelAdapter {
  readonly protocol = 'messages' as const;
  private client: Anthropic | null = null;
  private apiKey?: string;
  private baseURL?: string;

  constructor(options: { apiKey?: string; baseURL?: string } = {}) {
    this.apiKey = options.apiKey;
    this.baseURL = options.baseURL;
  }

  private thinkingBudget(request: ModelRequest): number | undefined {
    return (
      (request.providerOptions?.thinkingBudgetTokens as number | undefined) ??
      (request.reasoningEffort && request.reasoningEffort !== 'off'
        ? THINKING_BUDGET_TOKENS[request.reasoningEffort]
        : undefined)
    );
  }

  defaultMaxTokens(request: ModelRequest): number {
    return (this.thinkingBudget(request) ?? 0) + 8192;
  }

  /** 首次实际调用时才加载 SDK 并创建客户端；并发首调共用同一次初始化。凭证缺失或加载失败直接报错。 */
  private async getClient(): Promise<Anthropic> {
    if (this.client) {
      return this.client;
    }
    const apiKey = this.apiKey;
    if (!apiKey) {
      throw new InvalidModelRequest('Anthropic 协议的 API Key 未配置。');
    }
    const rawUrl = this.baseURL;
    const { default: AnthropicClient } = await loadSdkModule('Anthropic', () => import('@anthropic-ai/sdk'));
    this.client ??= new AnthropicClient({
      apiKey,
      baseURL: normalizeMessagesBaseURL(rawUrl),
      maxRetries: 0, // 重试统一由底座分类、退避并记录调用账目。
    });
    return this.client;
  }

  private samplingParams(
    request: ModelRequest,
    budget: number | undefined
  ): Pick<Anthropic.MessageCreateParamsStreaming, 'thinking'> & Pick<ModelRequest, 'temperature'> {
    if (budget) {
      // DeepSeek 兼容端点不接收 display；开启思考时不同时指定 temperature。
      return {
        thinking: {
          type: 'enabled',
          budget_tokens: budget,
          ...(!/deepseek/i.test(request.model) ? { display: 'summarized' as const } : {}),
        },
      };
    }
    const disableThinking = request.reasoningEffort === 'off' && this.inferModelFamily(request.model) === 'deepseek';
    return {
      ...(disableThinking ? { thinking: { type: 'disabled' as const } } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    };
  }

  private buildStreamParams(request: ModelRequest): Anthropic.MessageCreateParamsStreaming {
    // 只有标记了 cacheControl 的系统提示才加 ephemeral 缓存断点，保持 Prompt Cache 前缀稳定。
    const system: Anthropic.TextBlockParam[] = request.systemPrompts.map((s) => ({
      type: 'text',
      text: s.text,
      ...(s.cacheControl ? { cache_control: { type: 'ephemeral' } } : {}),
    }));

    const messages = this.toMessages(request.messages, request.model);

    const tools: Anthropic.Tool[] = request.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputJsonSchema as Anthropic.Tool.InputSchema,
    }));

    const thinkingBudget = this.thinkingBudget(request);

    // 显式输出上限不能因思考预算被放大；预算不兼容时明确拒绝。
    const maxTokens = request.maxTokens ?? this.defaultMaxTokens(request);
    if (thinkingBudget && maxTokens <= thinkingBudget) {
      throw new InvalidModelRequest(`maxTokens (${maxTokens}) must exceed thinking budget (${thinkingBudget})`);
    }

    const sessionId = request.sessionId?.trim();
    const sessionUserId = sessionId ? `user_agenthost_account_default_session_${sessionId}`.slice(0, 256) : undefined;
    return {
      model: request.model,
      max_tokens: maxTokens,
      system: system.length > 0 ? system : undefined,
      messages,
      tools: tools.length > 0 ? tools : undefined,
      ...(request.outputSchema
        ? {
            output_config: {
              format: {
                type: 'json_schema' as const,
                schema: request.outputSchema.schema,
              },
            },
          }
        : {}),
      ...(sessionUserId ? { metadata: { user_id: sessionUserId } } : {}),
      ...this.samplingParams(request, thinkingBudget),
      stream: true,
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (request.signal?.aborted) {
      yield abortedStreamEvent(this.protocol);
      return;
    }
    const params = this.buildStreamParams(request);
    const requestOptions = adapterRequestOptions(request);
    const client = await this.getClient();
    if (request.signal?.aborted) {
      yield abortedStreamEvent(this.protocol);
      return;
    }

    const state = new MessageStreamState();
    try {
      const stream = await openMessageStream(client, params, requestOptions);
      for await (const event of stream) {
        if (request.signal?.aborted) {
          state.stopReason = 'aborted';
          break;
        }
        const output = state.consume(event);
        if (output) {
          yield output;
        }
      }

      yield {
        type: 'done',
        stopReason: request.signal?.aborted ? 'aborted' : state.stopReason,
        usage: normalizeUsage(state.usage, this.protocol),
        usageReported: state.usageReported,
      };
    } catch (err) {
      // 中止导致的异常视为正常结束；其他异常转为可重试的 error 事件。
      yield* finishStreamOnError(
        err,
        request.signal,
        state.usage,
        state.usageReported,
        this.protocol,
        'MESSAGES_STREAM_ERROR'
      );
    }
  }

  private assistantBlocks(msg: InternalMessage, targetModelFamily: string | null): Anthropic.ContentBlockParam[] {
    const blocks: Anthropic.ContentBlockParam[] = [];
    const msgModelFamily = this.inferModelFamily(msg.model);
    // 只有双方家族都可判定且相同时才允许回放 thinking 签名；缺少 model（来源不明）或目标未知时一律剥离。
    const allowThinkingSignature =
      msgModelFamily !== null && targetModelFamily !== null && msgModelFamily === targetModelFamily;

    for (const b of msg.content) {
      if (b.type === 'thinking') {
        // thinking 块必须由本协议产生且带有 signature，否则不回放。
        if (allowThinkingSignature && b.opaque?.protocol === 'messages' && b.opaque.signature) {
          blocks.push({
            type: 'thinking',
            thinking: b.thinking,
            signature: b.opaque.signature,
          });
        }
      } else if (b.type === 'text' && b.text) {
        blocks.push({ type: 'text', text: b.text });
      } else if (b.type === 'tool_call') {
        // tool_use 的 id 经 sanitizeToolId 清洗；tool_result 的 tool_use_id 走同一函数，保证两端一致。
        blocks.push({
          type: 'tool_use',
          id: this.sanitizeToolId(b.id),
          name: b.name,
          input: b.input,
        });
      }
    }
    return blocks;
  }

  /**
   * 根据模型 ID 推断厂商家族（claude / gemini / deepseek）。
   * 无法识别的模型返回以模型 ID 为键的独立家族：不同的未知厂商互不相同，只能回放同一模型产生的签名。
   * 缺少模型 ID 时返回 null，表示归属不明。用于判断历史 thinking 签名能否回放（见 toMessages）。
   */
  private inferModelFamily(model?: string): string | null {
    if (!model) {
      return null;
    }
    if (/claude/i.test(model)) {
      return 'claude';
    }
    if (/gemini/i.test(model)) {
      return 'gemini';
    }
    if (/deepseek/i.test(model)) {
      return 'deepseek';
    }
    return `model:${model.toLowerCase()}`;
  }

  /**
   * 将内部消息历史转换为 Messages 格式。
   * user 与 tool 消息都映射为 user 角色（Messages 要求 tool_result 位于 user 消息中），相邻的 user 消息会合并。
   * assistant 消息中的 thinking 块仅在同一厂商家族、且由本协议产生并带有 signature 时保留，其余剥离。
   */
  toMessages(history: InternalMessage[], targetModel?: string): Anthropic.MessageParam[] {
    const out: Anthropic.MessageParam[] = [];
    const targetModelFamily = this.inferModelFamily(targetModel);

    for (const msg of history) {
      if (msg.role === 'user' || msg.role === 'tool') {
        const blocks = msg.content
          .map((b) => this.mapUserOrToolBlock(b))
          .filter((b): b is Anthropic.ContentBlockParam => b !== null);
        if (blocks.length === 0) {
          continue;
        }

        const prev = out[out.length - 1];
        if (prev?.role === 'user' && Array.isArray(prev.content)) {
          prev.content.push(...blocks);
        } else {
          out.push({ role: 'user', content: blocks });
        }
      } else if (msg.role === 'assistant') {
        const blocks = this.assistantBlocks(msg, targetModelFamily);
        if (blocks.length > 0) {
          out.push({ role: 'assistant', content: blocks });
        }
      }
    }

    return out;
  }

  /**
   * 把不满足 Anthropic 字符集（[a-zA-Z0-9_-]）的 tool id 替换为下划线；清洗后为空时使用兜底 id。
   */
  private sanitizeToolId(id: string): string {
    const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, '_');
    return cleaned || 'tool_call_0';
  }

  /** 收窄为 Messages API 支持的 base64 图片 MIME 类型；不支持时返回 null。 */
  private toMessagesMediaType(mimeType: string): Anthropic.Base64ImageSource['media_type'] | null {
    switch (mimeType) {
      case 'image/jpeg':
      case 'image/png':
      case 'image/gif':
      case 'image/webp':
        return mimeType;
      default:
        return null;
    }
  }

  /** 把 user / tool 消息中的内容块映射为 Messages 内容块；tool_result 的 tool_use_id 同样经过 sanitizeToolId。 */
  private mapUserOrToolBlock(b: ContentBlock): Anthropic.ContentBlockParam | null {
    if (b.type === 'text') {
      return { type: 'text', text: b.text };
    }
    if (b.type === 'tool_result') {
      return {
        type: 'tool_result',
        tool_use_id: this.sanitizeToolId(b.toolCallId),
        is_error: b.isError,
        // 工具结果中的图片直接以 base64 内嵌；发送前由运行时从 BlobStore 回填 data
        content: b.content.map((c) => {
          if (c.type === 'text' || !c.data) {
            return { type: 'text', text: c.type === 'text' ? c.text : `[image: ${c.mimeType}]` };
          }
          const mediaType = this.toMessagesMediaType(c.mimeType);
          if (!mediaType) {
            return { type: 'text', text: `[image: ${c.mimeType}]` };
          }
          return {
            type: 'image',
            source: { type: 'base64', media_type: mediaType, data: c.data },
          };
        }),
      };
    }
    if (b.type === 'image') {
      const mediaType = b.data ? this.toMessagesMediaType(b.mimeType) : null;
      if (!b.data || !mediaType) {
        return { type: 'text', text: `[image: ${b.mimeType}]` };
      }
      return {
        type: 'image',
        source: { type: 'base64', media_type: mediaType, data: b.data },
      };
    }
    return null;
  }
}

async function openMessageStream(
  client: Anthropic,
  params: Anthropic.MessageCreateParamsStreaming,
  options: ReturnType<typeof adapterRequestOptions>
): Promise<AsyncIterable<Anthropic.MessageStreamEvent>> {
  // 每次只移除上游明确拒绝的可选字段，保留思考预算和结构化输出约束。
  let current = params;
  while (true) {
    try {
      return await client.messages.create(current, options);
    } catch (err) {
      const thinking = current.thinking;
      if (
        thinking?.type === 'enabled' &&
        'display' in thinking &&
        isUnsupportedFieldError(err, ['thinking.display', 'display'])
      ) {
        const { display: _display, ...withoutDisplay } = thinking;
        current = { ...current, thinking: withoutDisplay };
        continue;
      }
      if (current.metadata && isUnsupportedFieldError(err, ['metadata', 'metadata.user_id', 'user_id'])) {
        const { metadata: _metadata, ...withoutMetadata } = current;
        current = withoutMetadata;
        continue;
      }
      throw err;
    }
  }
}

type ActiveBlock =
  | { kind: 'text' }
  | { kind: 'thinking'; text: string; signature: string }
  | { kind: 'tool_use'; id: string; name: string; initialInput: unknown; rawJson: string };

class MessageStreamState {
  readonly usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
  usageReported = false;
  stopReason: Extract<ModelStreamEvent, { type: 'done' }>['stopReason'] = 'incomplete';
  private readonly blocks = new Map<number, ActiveBlock>();

  consume(event: Anthropic.MessageStreamEvent): ModelStreamEvent | undefined {
    switch (event.type) {
      case 'message_start': {
        const usage = event.message.usage;
        this.usage.inputTokens = usage.input_tokens ?? 0;
        this.usage.outputTokens = usage.output_tokens ?? 0;
        this.usage.cacheReadTokens = usage.cache_read_input_tokens ?? 0;
        this.usage.cacheWriteTokens = usage.cache_creation_input_tokens ?? 0;
        return this.reportUsage();
      }
      case 'message_delta':
        return this.applyMessageDelta(event);
      case 'content_block_start':
        return this.startBlock(event.index, event.content_block);
      case 'content_block_delta':
        return this.appendDelta(event.index, event.delta);
      case 'content_block_stop':
        return this.finishBlock(event.index);
    }
  }

  private applyMessageDelta({ delta, usage }: Anthropic.RawMessageDeltaEvent): ModelStreamEvent | undefined {
    const reason = delta.stop_reason;
    if (reason) {
      this.stopReason = reason === 'tool_use' || reason === 'max_tokens' ? reason : 'end_turn';
    }
    if (usage) {
      this.usage.outputTokens = usage.output_tokens ?? this.usage.outputTokens;
      return this.reportUsage();
    }
  }

  private reportUsage(): ModelStreamEvent {
    this.usageReported = true;
    return { type: 'usage', usage: normalizeUsage(this.usage, 'messages') };
  }

  private startBlock(
    index: number,
    block: Anthropic.RawContentBlockStartEvent['content_block']
  ): ModelStreamEvent | undefined {
    if (block.type === 'text') {
      this.blocks.set(index, { kind: 'text' });
    } else if (block.type === 'thinking') {
      const text = typeof block.thinking === 'string' ? block.thinking : '';
      const signature = typeof block.signature === 'string' ? block.signature : '';
      this.blocks.set(index, { kind: 'thinking', text, signature });
      if (text) {
        return { type: 'thinking_delta', delta: text };
      }
    } else if (block.type === 'tool_use') {
      const { id, name, input } = block;
      this.blocks.set(index, { kind: 'tool_use', id, name, initialInput: input, rawJson: '' });
      return { type: 'tool_call_start', id, name };
    }
  }

  private appendDelta(
    index: number,
    delta: Anthropic.RawContentBlockDeltaEvent['delta']
  ): ModelStreamEvent | undefined {
    const block = this.blocks.get(index);
    if (block?.kind === 'text' && delta.type === 'text_delta') {
      return { type: 'text_delta', delta: delta.text };
    }
    if (block?.kind === 'thinking') {
      if (delta.type === 'thinking_delta' && delta.thinking.length > 0) {
        block.text += delta.thinking;
        return { type: 'thinking_delta', delta: delta.thinking };
      }
      if (delta.type === 'signature_delta') {
        block.signature += delta.signature;
      }
    }
    if (block?.kind === 'tool_use' && delta.type === 'input_json_delta') {
      block.rawJson += delta.partial_json;
      return { type: 'tool_call_delta', id: block.id, argsDelta: delta.partial_json };
    }
  }

  private finishBlock(index: number): ModelStreamEvent | undefined {
    const block = this.blocks.get(index);
    this.blocks.delete(index);
    if (block?.kind === 'thinking') {
      return { type: 'thinking_done', thinking: block.text, signature: block.signature || undefined };
    }
    if (block?.kind === 'tool_use') {
      // 有分片时以完整 JSON 为准；无分片时使用开始事件携带的参数。
      const args = block.rawJson.trim() ? parseToolArguments(block.rawJson) : toolArgumentObject(block.initialInput);
      return { type: 'tool_call_done', id: block.id, name: block.name, ...args };
    }
  }
}
