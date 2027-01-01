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

  /**
   * 发起流式 Messages 请求，并把 SSE 事件折叠为统一事件：
   * 文本输出 → text_delta；thinking → thinking_delta / thinking_done；工具调用 → tool_call_start / tool_call_delta / tool_call_done。
   * 最终以 done 结束（携带 stopReason 与 usage）；非中止的异常以 error 事件结束。
   */
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (request.signal?.aborted) {
      yield abortedStreamEvent(this.protocol);
      return;
    }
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

    // 记录流中每个 content block 的状态，按 event.index 索引（Anthropic 流事件以 index 标识块）。
    const activeBlocks = new Map<
      number,
      | { kind: 'text' }
      | { kind: 'thinking'; text: string; signature: string }
      | { kind: 'tool_use'; id: string; name: string; initialInput: unknown; rawJson: string }
    >();

    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
    let usageReported = false;
    let stopReason: Extract<ModelStreamEvent, { type: 'done' }>['stopReason'] = 'incomplete';

    // Anthropic 协议请求摘要化 thinking（display: summarized）；DeepSeek 兼容端点不传 display 字段。
    const thinkingParam = thinkingBudget
      ? ({
          type: 'enabled',
          budget_tokens: thinkingBudget,
          ...(!/deepseek/i.test(request.model) ? { display: 'summarized' as const } : {}),
        } as Anthropic.ThinkingConfigParam)
      : undefined;

    const sessionId = request.sessionId?.trim();
    const sessionUserId = sessionId ? `user_agenthost_account_default_session_${sessionId}`.slice(0, 256) : undefined;
    const requestOptions = adapterRequestOptions(request);

    const client = await this.getClient();
    if (request.signal?.aborted) {
      yield abortedStreamEvent(this.protocol);
      return;
    }

    try {
      const baseCreateParams: Anthropic.MessageCreateParamsStreaming = {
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
        ...(thinkingParam ? { thinking: thinkingParam } : {}),
        ...(!thinkingParam && request.reasoningEffort === 'off' && this.inferModelFamily(request.model) === 'deepseek'
          ? { thinking: { type: 'disabled' as const } }
          : {}),
        ...(!thinkingParam && request.temperature !== undefined ? { temperature: request.temperature } : {}),
        stream: true,
      };

      // 每次只移除上游明确拒绝的可选字段，保留思考预算和结构化输出约束。
      let stream: AsyncIterable<Anthropic.MessageStreamEvent>;
      let currentParams: Anthropic.MessageCreateParamsStreaming = baseCreateParams;
      while (true) {
        try {
          stream = await client.messages.create(currentParams, requestOptions);
          break;
        } catch (err) {
          const hasDisplay =
            Boolean(thinkingBudget) && Boolean(currentParams.thinking && 'display' in currentParams.thinking);
          const hasMetadata = Boolean(currentParams.metadata);

          if (hasDisplay && isUnsupportedFieldError(err, ['thinking.display', 'display'])) {
            currentParams = {
              ...currentParams,
              thinking: { type: 'enabled', budget_tokens: thinkingBudget! },
            };
            continue;
          }
          if (hasMetadata && isUnsupportedFieldError(err, ['metadata', 'metadata.user_id', 'user_id'])) {
            const { metadata: _omitted, ...withoutMetadata } = currentParams;
            currentParams = withoutMetadata;
            continue;
          }
          throw err;
        }
      }

      for await (const event of stream) {
        // 中止时停止消费上游流；随后 done 事件的 stopReason 为 aborted。
        if (request.signal?.aborted) {
          stopReason = 'aborted';
          break;
        }

        switch (event.type) {
          case 'message_start': {
            const u = event.message.usage;
            usage.inputTokens = u.input_tokens ?? 0;
            usage.outputTokens = u.output_tokens ?? 0;
            usage.cacheReadTokens = u.cache_read_input_tokens ?? 0;
            usage.cacheWriteTokens = u.cache_creation_input_tokens ?? 0;
            usageReported = true;
            yield { type: 'usage', usage: normalizeUsage(usage, this.protocol) };
            break;
          }

          case 'content_block_start': {
            const block = event.content_block;
            if (block.type === 'text') {
              activeBlocks.set(event.index, { kind: 'text' });
            } else if (block.type === 'thinking') {
              const thinkingBlock = block as { thinking?: unknown; signature?: unknown };
              const initialThinking = typeof thinkingBlock.thinking === 'string' ? thinkingBlock.thinking : '';
              const initialSignature = typeof thinkingBlock.signature === 'string' ? thinkingBlock.signature : '';
              activeBlocks.set(event.index, {
                kind: 'thinking',
                text: initialThinking,
                signature: initialSignature,
              });
              if (initialThinking.length > 0) {
                yield { type: 'thinking_delta', delta: initialThinking };
              }
            } else if (block.type === 'tool_use') {
              activeBlocks.set(event.index, {
                kind: 'tool_use',
                id: block.id,
                name: block.name,
                initialInput: block.input,
                rawJson: '',
              });
              yield { type: 'tool_call_start', id: block.id, name: block.name };
            }
            break;
          }

          case 'content_block_delta': {
            const active = activeBlocks.get(event.index);
            if (!active) {
              break;
            }

            if (event.delta.type === 'text_delta' && active.kind === 'text') {
              yield { type: 'text_delta', delta: event.delta.text };
            } else if (event.delta.type === 'thinking_delta' && active.kind === 'thinking') {
              // 思考文本在此累积到 active.text，并实时透传给 thinking_delta。
              if (event.delta.thinking.length > 0) {
                active.text += event.delta.thinking;
                yield { type: 'thinking_delta', delta: event.delta.thinking };
              }
            } else if (event.delta.type === 'signature_delta' && active.kind === 'thinking') {
              // signature 分片到达，累积后在 content_block_stop 时随 thinking_done 一起输出。
              active.signature += event.delta.signature;
            } else if (event.delta.type === 'input_json_delta' && active.kind === 'tool_use') {
              // 工具参数以 JSON 分片形式到达：这里只累积原文并实时透传，完整解析放在 content_block_stop。
              active.rawJson += event.delta.partial_json;
              yield { type: 'tool_call_delta', id: active.id, argsDelta: event.delta.partial_json };
            }
            break;
          }

          case 'content_block_stop': {
            const active = activeBlocks.get(event.index);
            if (!active) {
              break;
            }
            if (active.kind === 'thinking') {
              yield {
                type: 'thinking_done',
                thinking: active.text,
                signature: active.signature || undefined,
              };
            } else if (active.kind === 'tool_use') {
              const args = active.rawJson.trim()
                ? parseToolArguments(active.rawJson)
                : toolArgumentObject(active.initialInput);
              yield { type: 'tool_call_done', id: active.id, name: active.name, ...args };
            }
            activeBlocks.delete(event.index);
            break;
          }

          case 'message_delta': {
            // stopReason 由 message_delta 给出；message_start 只携带输入侧用量，输出 token 数在这里更新。
            if (event.delta.stop_reason === 'tool_use') {
              stopReason = 'tool_use';
            } else if (event.delta.stop_reason === 'max_tokens') {
              stopReason = 'max_tokens';
            } else if (event.delta.stop_reason) {
              stopReason = 'end_turn';
            }

            if (event.usage) {
              usage.outputTokens = event.usage.output_tokens ?? usage.outputTokens;
              usageReported = true;
              yield { type: 'usage', usage: normalizeUsage(usage, this.protocol) };
            }
            break;
          }
        }
      }

      yield {
        type: 'done',
        stopReason: request.signal?.aborted ? 'aborted' : stopReason,
        usage: normalizeUsage(usage, this.protocol),
        usageReported,
      };
    } catch (err) {
      // 中止导致的异常视为正常结束；其他异常转为可重试的 error 事件。
      yield* finishStreamOnError(err, request.signal, usage, usageReported, this.protocol, 'MESSAGES_STREAM_ERROR');
    }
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
