/**
 * Chat Completions 协议适配器（基于 openai SDK）。
 *
 * 适用于 DeepSeek Reasoner 及各类 OpenAI 兼容接口。
 * 职责：
 * - stream()：发起 chat.completions 流式请求，把 delta 折叠为统一事件，并兼容多种推理字段名。
 * - toChatMessages()：把内部历史转换为 Chat 消息格式。当前实现不回放 thinking 块。
 */
import type OpenAI from 'openai';
import type {
  ChatCompletionChunk,
  ChatCompletionContentPart,
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions/completions';
import type { InternalMessage, ModelRequest, ModelStreamEvent, TokenUsage } from '#agent/protocol/types.ts';
import { normalizeUsage } from '#agent/protocol/usage.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import { normalizeChatResponsesBaseURL } from '#agent/model/url-utils.ts';
import {
  adapterRequestOptions,
  abortedStreamEvent,
  contentFilterError,
  finishStreamOnError,
  InvalidModelRequest,
  joinTextBlocks,
  loadSdkModule,
  parseToolArguments,
  withPromptCacheFallback,
} from '#agent/model/adapters/shared.ts';

interface PendingChatCall {
  id: string;
  name: string;
  rawArgs: string;
  started: boolean;
}

/** Chat Completions 协议适配器。SDK 客户端在首次调用时惰性创建（见 getClient）。 */
export class ChatAdapter implements ModelAdapter {
  readonly protocol = 'chat' as const;
  private client: OpenAI | null = null;
  private readonly apiKey?: string;
  private readonly baseURL?: string;

  constructor(options: { apiKey?: string; baseURL?: string } = {}) {
    this.apiKey = options.apiKey;
    this.baseURL = options.baseURL;
  }

  /** 首次实际调用时才加载 SDK 并创建客户端；并发首调共用同一次初始化。凭证缺失或加载失败直接报错。 */
  private async getClient(): Promise<OpenAI> {
    if (this.client) {
      return this.client;
    }
    const apiKey = this.apiKey;
    if (!apiKey) {
      throw new InvalidModelRequest('OpenAI 兼容协议的 API Key 未配置。');
    }
    const { default: OpenAIClient } = await loadSdkModule('OpenAI', () => import('openai'));
    this.client ??= new OpenAIClient({
      apiKey,
      baseURL: normalizeChatResponsesBaseURL(this.baseURL),
      maxRetries: 0, // 重试统一由底座分类、退避并记录调用账目。
    });
    return this.client;
  }

  private applyUsage(usage: TokenUsage, reported: NonNullable<ChatCompletionChunk['usage']>) {
    usage.inputTokens = reported.prompt_tokens ?? usage.inputTokens;
    usage.outputTokens = reported.completion_tokens ?? usage.outputTokens;
    if (reported.prompt_tokens_details?.cached_tokens !== undefined) {
      usage.cacheReadTokens = reported.prompt_tokens_details.cached_tokens;
    }
    if (reported.completion_tokens_details?.reasoning_tokens !== undefined) {
      usage.reasoningTokens = reported.completion_tokens_details.reasoning_tokens;
    }
  }

  private *consumeDelta(
    raw: ChatCompletionChunk.Choice.Delta,
    thinkingBuf: string,
    activeToolCalls: Map<number, PendingChatCall>
  ): Generator<ModelStreamEvent, string> {
    const delta = raw as ChatCompletionChunk.Choice.Delta & {
      reasoning_content?: string | null;
      reasoning?: string | null;
    };

    // 推理字段名不统一：reasoning_content（DeepSeek 等）与 reasoning（部分兼容接口）都做兼容。
    const reasoningPiece = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoningPiece === 'string' && reasoningPiece.length > 0) {
      thinkingBuf += reasoningPiece;
      yield { type: 'thinking_delta', delta: reasoningPiece };
    }

    // 正文开始前先结束推理段，保证 thinking_done 先于 text_delta 输出。
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      thinkingBuf = yield* this.flushThinking(thinkingBuf);
      yield { type: 'text_delta', delta: delta.content };
    }

    if (delta.tool_calls && delta.tool_calls.length > 0) {
      thinkingBuf = yield* this.flushThinking(thinkingBuf);
      yield* this.collectToolCallDeltas(delta.tool_calls, activeToolCalls);
    }
    return thinkingBuf;
  }

  /**
   * 发起流式 chat.completions 请求，把 delta 折叠为统一事件。
   * 以 done 结束（携带 stopReason 与 usage）；非中止的异常以 error 事件结束。
   */
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (request.signal?.aborted) {
      yield abortedStreamEvent(this.protocol);
      return;
    }
    const messages = this.toChatMessages(request.systemPrompts, request.messages);
    const tools: ChatCompletionTool[] = request.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputJsonSchema,
      },
    }));

    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
    let usageReported = false;
    let stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'aborted' = 'end_turn';
    let receivedFinish = false;

    // 未完成的工具调用按 delta 的 index 聚合；started 记录是否已发出 tool_call_start。
    const activeToolCalls = new Map<number, PendingChatCall>();
    // 推理文本先累积在这里，遇到正文或工具调用时才输出 thinking_done，保证每段思考只结束一次。
    let thinkingBuf = '';

    const sessionId = request.sessionId?.trim();
    const requestOptions = adapterRequestOptions(request);

    // 加载期间被取消时不再发请求，按既有中止语义结束。
    const client = await this.getClient();
    if (request.signal?.aborted) {
      yield abortedStreamEvent(this.protocol);
      return;
    }

    try {
      const stream = await this.openStream(client, request, messages, tools, sessionId, requestOptions);

      for await (const chunk of stream) {
        if (request.signal?.aborted) {
          stopReason = 'aborted';
          break;
        }

        // 缓存命中与推理 token 字段为可选，存在时才覆盖。
        if (chunk.usage) {
          this.applyUsage(usage, chunk.usage);
          usageReported = true;
          yield { type: 'usage', usage: normalizeUsage(usage, this.protocol) };
        }

        const choice = chunk.choices?.[0];
        if (!choice) {
          continue;
        }

        if (choice.finish_reason === 'content_filter') {
          yield contentFilterError(usageReported ? usage : undefined, this.protocol);
          return;
        }
        thinkingBuf = yield* this.consumeDelta(choice.delta, thinkingBuf, activeToolCalls);
        if (choice.finish_reason) {
          receivedFinish = true;
          stopReason = this.chatStopReason(choice.finish_reason) ?? stopReason;
        }
      }

      // 流结束时仍有未输出的推理文本（例如只有推理没有正文），在此补发 thinking_done。
      yield* this.flushThinking(thinkingBuf);
      const hasTools = activeToolCalls.size > 0;
      if (hasTools) {
        yield* this.finishToolCalls(activeToolCalls);
      }
      yield {
        type: 'done',
        stopReason: this.finalStopReason(stopReason, {
          hasTools,
          receivedFinish,
          aborted: request.signal?.aborted === true,
        }),
        usage: normalizeUsage(usage, this.protocol),
        usageReported,
      };
    } catch (err) {
      // 中止导致的异常视为正常结束；其他异常转为可重试的 error 事件。
      yield* finishStreamOnError(err, request.signal, usage, usageReported, this.protocol, 'CHAT_STREAM_ERROR');
    }
  }

  private finalStopReason(
    reason: 'end_turn' | 'tool_use' | 'max_tokens' | 'aborted',
    { hasTools, receivedFinish, aborted }: { hasTools: boolean; receivedFinish: boolean; aborted: boolean }
  ): 'end_turn' | 'tool_use' | 'max_tokens' | 'aborted' | 'incomplete' {
    if (aborted || reason === 'aborted') {
      return 'aborted';
    }
    if (!receivedFinish) {
      return 'incomplete';
    }
    // 部分兼容接口不返回 finish_reason=tool_calls，有工具调用时兜底为 tool_use。
    return hasTools && reason === 'end_turn' ? 'tool_use' : reason;
  }

  private chatStopReason(reason: string): 'tool_use' | 'max_tokens' | 'end_turn' | undefined {
    switch (reason) {
      case 'tool_calls':
        return 'tool_use';
      case 'length':
        return 'max_tokens';
      case 'stop':
        return 'end_turn';
    }
  }

  /**
   * 发起流式请求。仅当上游明确拒绝 prompt_cache_key 时去掉该字段重试一次。
   */
  private async openStream(
    client: OpenAI,
    request: ModelRequest,
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[],
    sessionId: string | undefined,
    requestOptions: { signal?: AbortSignal; headers?: Record<string, string> }
  ): Promise<AsyncIterable<ChatCompletionChunk>> {
    const params = {
      model: request.model,
      messages,
      ...(tools.length > 0 ? { tools } : {}),
      ...(request.maxTokens ? { max_completion_tokens: request.maxTokens } : {}),
      ...(request.outputSchema
        ? {
            response_format: {
              type: 'json_schema' as const,
              json_schema: {
                name: request.outputSchema.name,
                schema: request.outputSchema.schema,
                ...(request.outputSchema.description ? { description: request.outputSchema.description } : {}),
                strict: request.outputSchema.strict ?? true,
              },
            },
          }
        : {}),
      ...(sessionId ? { prompt_cache_key: sessionId } : {}),
      ...(request.reasoningEffort === 'off' && /deepseek/i.test(request.model)
        ? { thinking: { type: 'disabled' } }
        : {}),
      // 开启思考强度时 reasoning_effort 与 temperature 二选一，此时不传 temperature。
      ...(request.reasoningEffort && request.reasoningEffort !== 'off'
        ? { reasoning_effort: request.reasoningEffort }
        : request.temperature !== undefined
          ? { temperature: request.temperature }
          : {}),
      stream: true as const,
      // include_usage 让流末尾的 chunk 带上用量信息。
      stream_options: { include_usage: true },
    };
    return withPromptCacheFallback(params, sessionId, (body) => client.chat.completions.create(body, requestOptions));
  }

  /** 有累积的推理文本时输出 thinking_done，并返回清空后的缓冲区。 */
  private *flushThinking(thinkingBuf: string): Generator<ModelStreamEvent, string> {
    if (thinkingBuf) {
      yield { type: 'thinking_done', thinking: thinkingBuf };
    }
    return '';
  }

  private collectCall(active: Map<number, PendingChatCall>, tc: ChatCompletionChunk.Choice.Delta.ToolCall) {
    const idx = tc.index ?? 0;
    let entry = active.get(idx);
    if (!entry) {
      // id 可能缺失，留空等待后续分片补全；只有流结束时仍缺失才生成本地兜底 id。
      entry = { id: tc.id || '', name: tc.function?.name || '', rawArgs: '', started: false };
      active.set(idx, entry);
    } else {
      if (tc.id && !entry.id) {
        entry.id = tc.id;
      }
      if (tc.function?.name && !entry.name) {
        entry.name = tc.function.name;
      }
    }
    return entry;
  }

  /**
   * 按 index 聚合工具调用分片。id 和名称可能晚于参数到达，
   * 所以 start 推迟到两者都齐备时才发，此前的参数先暂存，start 发出后立即补发。
   */
  private *collectToolCallDeltas(
    deltas: ChatCompletionChunk.Choice.Delta.ToolCall[],
    active: Map<number, PendingChatCall>
  ): Generator<ModelStreamEvent> {
    for (const tc of deltas) {
      const entry = this.collectCall(active, tc);

      // 名称与真实 id 都到达才发 tool_call_start，保证 start / delta / done 使用同一个 id。
      if (!entry.started && entry.name && entry.id) {
        entry.started = true;
        yield { type: 'tool_call_start', id: entry.id, name: entry.name };
        // id 到达前累积的参数也要补发，保证增量拼接与最终参数一致。
        if (entry.rawArgs) {
          yield { type: 'tool_call_delta', id: entry.id, argsDelta: entry.rawArgs };
        }
      }

      // 参数始终累积；start 发出前 id 未定，不输出 delta。
      if (tc.function?.arguments) {
        entry.rawArgs += tc.function.arguments;
        if (entry.started) {
          yield { type: 'tool_call_delta', id: entry.id, argsDelta: tc.function.arguments };
        }
      }
    }
  }

  /** 流结束时补齐未完成的工具调用：缺 id 的生成兜底 id，未发过 start 的补发，最后输出 tool_call_done。 */
  private *finishToolCalls(active: Map<number, PendingChatCall>): Generator<ModelStreamEvent> {
    // 按 index 排序，保证顺序与模型产出一致。
    const ordered = Array.from(active.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([idx, entry]) => {
        if (!entry.id) {
          entry.id = `call_${Date.now()}_${idx}`;
        }
        return entry;
      });

    for (const tc of ordered) {
      const name = tc.name || 'unknown_tool';
      if (!tc.started) {
        yield { type: 'tool_call_start', id: tc.id, name };
        if (tc.rawArgs) {
          yield { type: 'tool_call_delta', id: tc.id, argsDelta: tc.rawArgs };
        }
      }
      // opaque 仅标记协议来源；当前 toChatMessages 不读取该标记。
      yield {
        type: 'tool_call_done',
        id: tc.id,
        name,
        ...parseToolArguments(tc.rawArgs),
        opaque: { protocol: 'chat' },
      };
    }
  }

  /**
   * 将系统提示与内部历史转换为 Chat 消息数组。
   * 系统提示合并为单条 system 消息；assistant 的 thinking 块不回放；tool 结果的错误会加上 Error: 前缀。
   */
  toChatMessages(
    systemPrompts: Array<{ text: string; cacheControl?: 'ephemeral' }>,
    history: InternalMessage[]
  ): ChatCompletionMessageParam[] {
    const out: ChatCompletionMessageParam[] = [];

    const sysText = systemPrompts
      .map((s) => s.text.trim())
      .filter(Boolean)
      .join('\n\n');
    if (sysText) {
      out.push({ role: 'system', content: sysText });
    }

    for (const msg of history) {
      if (msg.role === 'user') {
        out.push(...chatUserMessage(msg));
      } else if (msg.role === 'assistant') {
        const assistant = chatAssistantMessage(msg);
        if (assistant) {
          out.push(assistant);
        }
      } else if (msg.role === 'tool') {
        out.push(...chatToolMessages(msg));
      }
    }

    return out;
  }
}

/** 用户消息：没有图片时用纯文本，含图片时用多段 content。 */
function chatUserMessage(msg: InternalMessage): ChatCompletionMessageParam[] {
  const hasImages = msg.content.some((block) => block.type === 'image');
  if (!hasImages) {
    const text = joinTextBlocks(msg.content);
    return text ? [{ role: 'user', content: text }] : [];
  }
  const parts: ChatCompletionContentPart[] = [];
  for (const block of msg.content) {
    if (block.type === 'text' && block.text) {
      parts.push({ type: 'text', text: block.text });
    } else if (block.type === 'image') {
      parts.push(
        block.data
          ? { type: 'image_url', image_url: { url: `data:${block.mimeType};base64,${block.data}` } }
          : { type: 'text', text: `[image: ${block.mimeType}]` }
      );
    }
  }
  return parts.length > 0 ? [{ role: 'user', content: parts }] : [];
}

/** 助手消息：thinking 块不回放；文本和工具调用都为空时返回 null，跳过该消息。 */
function chatAssistantMessage(msg: InternalMessage): ChatCompletionMessageParam | null {
  const textParts: string[] = [];
  const toolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> = [];
  for (const block of msg.content) {
    if (block.type === 'text' && block.text) {
      textParts.push(block.text);
    } else if (block.type === 'tool_call') {
      toolCalls.push({
        id: block.id,
        type: 'function',
        function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
      });
    }
  }
  const content = textParts.join('\n') || null;
  if (content === null && toolCalls.length === 0) {
    return null;
  }
  return { role: 'assistant', content, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) };
}

/** 工具结果逐条映射，错误结果加 Error 前缀，让模型能区分正常输出与失败。 */
function chatToolMessages(msg: InternalMessage): ChatCompletionMessageParam[] {
  const out: ChatCompletionMessageParam[] = [];
  const images: ChatCompletionContentPart[] = [];
  for (const block of msg.content) {
    if (block.type !== 'tool_result') {
      continue;
    }
    const textContent = block.content
      .map((part) => (part.type === 'text' ? part.text : `[image: ${part.mimeType}]`))
      .join('\n');
    out.push({
      role: 'tool',
      tool_call_id: block.toolCallId,
      content: block.isError ? `Error: ${textContent}` : textContent,
    });
    for (const part of block.content) {
      if (part.type === 'image' && part.data && !block.isError) {
        images.push(
          { type: 'text', text: `Tool image (${block.toolCallId})` },
          { type: 'image_url', image_url: { url: `data:${part.mimeType};base64,${part.data}` } }
        );
      }
    }
  }
  // Chat 的 tool 角色仅支持文本，所有并行调用先配齐结果再追加图片。
  if (images.length) {
    out.push({ role: 'user', content: images });
  }
  return out;
}
