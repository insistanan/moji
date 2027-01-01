/** 请求使用 store: false，后续回合需要客户端回传本协议的加密推理内容和对应的 itemId。 */
import type OpenAI from 'openai';
import type {
  FunctionTool,
  ResponseInput,
  ResponseInputContent,
  ResponseInputItem,
  ResponseStreamEvent,
} from 'openai/resources/responses/responses';
import type { InternalMessage, ModelRequest, ModelStreamEvent, TokenUsage } from '#agent/protocol/types.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import { readUpstreamError } from '#agent/model/upstream-error.ts';
import { normalizeUsage } from '#agent/protocol/usage.ts';
import { normalizeChatResponsesBaseURL } from '#agent/model/url-utils.ts';
import {
  adapterRequestOptions,
  abortedStreamEvent,
  contentFilterError,
  finishStreamOnError,
  InvalidModelRequest,
  joinSystemPrompts,
  joinTextBlocks,
  loadSdkModule,
  parseToolArguments,
  withPromptCacheFallback,
} from '#agent/model/adapters/shared.ts';

/** Responses 协议适配器。SDK 客户端在首次调用时惰性创建（见 getClient）。 */
export class ResponsesAdapter implements ModelAdapter {
  readonly protocol = 'responses' as const;
  private client: OpenAI | null = null;
  private apiKey?: string;
  private baseURL?: string;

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
      throw new InvalidModelRequest('Responses 协议的 API Key 未配置。');
    }
    const { default: OpenAIClient } = await loadSdkModule('OpenAI', () => import('openai'));
    this.client ??= new OpenAIClient({
      apiKey,
      baseURL: normalizeChatResponsesBaseURL(this.baseURL),
      maxRetries: 0, // 重试统一由底座分类、退避并记录调用账目。
    });
    return this.client;
  }

  /**
   * 发起流式 Responses 请求，把各类事件折叠为统一事件。
   * 以 done 结束（携带 stopReason 与 usage）；response.failed 与 error 事件直接以 error 结束。
   */
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (request.signal?.aborted) {
      yield abortedStreamEvent(this.protocol);
      return;
    }
    const instructions = joinSystemPrompts(request);

    const input = this.toResponsesInput(request.messages);

    const tools: FunctionTool[] = request.tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.inputJsonSchema,
      strict: false,
    }));

    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
    let usageReported = false;
    let stopReason: Extract<ModelStreamEvent, { type: 'done' }>['stopReason'] = 'incomplete';
    let hasToolCalls = false;
    // 推理文本的流式累积，在正文开始或推理 item 结束时输出 thinking_done。
    let thinkingBuf = '';

    // 函数调用参数是分片到达的，按 item id 暂存，done 事件时以完整参数为准。
    const pendingCalls = new Map<string, { callId: string; name: string; rawArgs: string; doneEmitted: boolean }>();

    const sessionId = request.sessionId?.trim();
    const requestOptions = adapterRequestOptions(request);

    const client = await this.getClient();
    if (request.signal?.aborted) {
      yield abortedStreamEvent(this.protocol);
      return;
    }

    try {
      const baseParams = {
        model: request.model,
        ...(instructions ? { instructions } : {}),
        input,
        ...(tools.length > 0 ? { tools } : {}),
        // store: false 表示不在服务端保存本次响应；推理状态需依靠客户端回传的 encrypted_content 延续。
        store: false,
        stream: true as const,
        ...(sessionId ? { prompt_cache_key: sessionId } : {}),
        ...(request.outputSchema
          ? {
              text: {
                format: {
                  type: 'json_schema' as const,
                  name: request.outputSchema.name,
                  schema: request.outputSchema.schema,
                  ...(request.outputSchema.description ? { description: request.outputSchema.description } : {}),
                  strict: request.outputSchema.strict ?? true,
                },
              },
            }
          : {}),
        ...(request.maxTokens ? { max_output_tokens: request.maxTokens } : {}),
        // 开启思考强度时请求推理摘要（summary: auto），并通过 include 拿到可回传的 encrypted_content；
        // 此时不传 temperature。
        ...(request.reasoningEffort && request.reasoningEffort !== 'off'
          ? {
              reasoning: {
                effort: request.reasoningEffort,
                summary: 'auto' as const,
              },
              include: ['reasoning.encrypted_content' as const],
            }
          : request.temperature !== undefined
            ? { temperature: request.temperature }
            : {}),
      };

      const stream = await withPromptCacheFallback(baseParams, sessionId, (body) =>
        client.responses.create(body, requestOptions)
      );

      for await (const event of stream as AsyncIterable<ResponseStreamEvent>) {
        if (request.signal?.aborted) {
          stopReason = 'aborted';
          break;
        }

        switch (event.type) {
          case 'response.output_item.added': {
            // 函数调用在 output_item.added 时即发出 tool_call_start，此时还没有参数。
            if (event.item.type === 'function_call') {
              const itemId = event.item.id ?? event.item.call_id;
              pendingCalls.set(itemId, {
                callId: event.item.call_id,
                name: event.item.name,
                rawArgs: '',
                doneEmitted: false,
              });
              yield {
                type: 'tool_call_start',
                id: event.item.call_id,
                name: event.item.name,
              };
            }
            break;
          }

          case 'response.reasoning_summary_text.delta':
          case 'response.reasoning_text.delta': {
            // 推理摘要与推理原文两类事件都映射为 thinking_delta。
            if (event.delta) {
              thinkingBuf += event.delta;
              yield { type: 'thinking_delta', delta: event.delta };
            }
            break;
          }

          case 'response.output_text.delta': {
            // 正文开始前先结束推理段，保证 thinking_done 先于 text_delta 输出。
            if (thinkingBuf) {
              yield { type: 'thinking_done', thinking: thinkingBuf };
              thinkingBuf = '';
            }
            if (event.delta) {
              yield { type: 'text_delta', delta: event.delta };
            }
            break;
          }

          case 'response.function_call_arguments.delta': {
            const entry = pendingCalls.get(event.item_id);
            if (entry) {
              entry.rawArgs += event.delta;
              yield {
                type: 'tool_call_delta',
                id: entry.callId,
                argsDelta: event.delta,
              };
            }
            break;
          }

          case 'response.output_item.done': {
            if (event.item.type === 'reasoning') {
              // 最终推理文本优先取流式累积的内容，否则回退到 item 中的 summary / content 文本。
              // encryptedContent 与 itemId 一并写入 opaque，供后续回合回放。
              const summaryText = event.item.summary
                .map((s) => s.text)
                .filter(Boolean)
                .join('\n');
              const contentText = (event.item.content ?? [])
                .map((c) => c.text)
                .filter(Boolean)
                .join('\n');
              const finalThinking = thinkingBuf || summaryText || contentText;
              thinkingBuf = '';
              yield {
                type: 'thinking_done',
                thinking: finalThinking,
                opaque: {
                  protocol: 'responses',
                  itemId: event.item.id,
                  encryptedContent: event.item.encrypted_content ?? undefined,
                },
              };
            } else if (event.item.type === 'function_call') {
              if (thinkingBuf) {
                yield { type: 'thinking_done', thinking: thinkingBuf };
                thinkingBuf = '';
              }
              hasToolCalls = true;
              const itemId = event.item.id ?? event.item.call_id;
              const entry = pendingCalls.get(itemId);
              if (entry) {
                entry.doneEmitted = true;
              }

              // done 事件中的 item.arguments 为完整参数，优先使用；为空时才回退到累积的分片。
              const rawArgs = event.item.arguments || entry?.rawArgs || '';

              // itemId 记录在 opaque 中，回放时用于还原 function_call 的 id。
              yield {
                type: 'tool_call_done',
                id: event.item.call_id,
                name: event.item.name,
                ...parseToolArguments(rawArgs),
                opaque: {
                  protocol: 'responses',
                  itemId: event.item.id,
                },
              };
            }
            break;
          }

          case 'response.completed':
          case 'response.incomplete': {
            // 最终用量在 completed / incomplete 事件中给出。
            const resp = event.response;
            if (resp.usage) {
              usage.inputTokens = resp.usage.input_tokens ?? usage.inputTokens;
              usage.outputTokens = resp.usage.output_tokens ?? usage.outputTokens;
              if (resp.usage.input_tokens_details?.cached_tokens !== undefined) {
                usage.cacheReadTokens = resp.usage.input_tokens_details.cached_tokens;
              }
              if (resp.usage.input_tokens_details?.cache_write_tokens !== undefined) {
                usage.cacheWriteTokens = resp.usage.input_tokens_details.cache_write_tokens;
              }
              if (resp.usage.output_tokens_details?.reasoning_tokens !== undefined) {
                usage.reasoningTokens = resp.usage.output_tokens_details.reasoning_tokens;
              }
              usageReported = true;
              yield { type: 'usage', usage: normalizeUsage(usage, this.protocol) };
            }
            // 最终 response.output 中出现函数调用时，同样视为需要执行工具。
            if (resp.output?.some((item) => item.type === 'function_call')) {
              hasToolCalls = true;
            }
            if (event.type === 'response.completed') {
              stopReason = 'end_turn';
            } else if (resp.incomplete_details?.reason === 'max_output_tokens') {
              stopReason = 'max_tokens';
            } else if (resp.incomplete_details?.reason === 'content_filter') {
              yield contentFilterError(usageReported ? usage : undefined, this.protocol);
              return;
            }
            break;
          }

          case 'response.failed': {
            // 失败事件直接以 error 结束流，不再产出 done。
            const failure = event.response.error ?? { message: 'Responses request failed.' };
            yield {
              type: 'error',
              usage: event.response.usage
                ? normalizeUsage(
                    {
                      inputTokens: event.response.usage.input_tokens,
                      outputTokens: event.response.usage.output_tokens,
                      cacheReadTokens: event.response.usage.input_tokens_details?.cached_tokens,
                      reasoningTokens: event.response.usage.output_tokens_details?.reasoning_tokens,
                    },
                    this.protocol
                  )
                : undefined,
              error: readUpstreamError(failure, 'RESPONSES_FAILED'),
            };
            return;
          }

          case 'error': {
            yield {
              type: 'error',
              usage: usageReported ? normalizeUsage(usage, this.protocol) : undefined,
              error: readUpstreamError(event, 'RESPONSES_STREAM_ERROR'),
            };
            return;
          }
        }
      }

      if (thinkingBuf) {
        yield { type: 'thinking_done', thinking: thinkingBuf };
      }

      // 兜底：若流在某个函数调用的 output_item.done 之前就结束，仍需把已收集的参数作为 tool_call_done 输出。
      // Fallback if stream ended before response.output_item.done for any function call
      for (const [itemId, entry] of pendingCalls.entries()) {
        if (!entry.doneEmitted) {
          hasToolCalls = true;
          yield {
            type: 'tool_call_done',
            id: entry.callId,
            name: entry.name,
            ...parseToolArguments(entry.rawArgs),
            opaque: { protocol: 'responses', itemId },
          };
        }
      }

      // 中止优先于工具调用判断；存在函数调用时 stopReason 为 tool_use。
      if (request.signal?.aborted) {
        stopReason = 'aborted';
      } else if (hasToolCalls && stopReason === 'end_turn') {
        stopReason = 'tool_use';
      }

      yield { type: 'done', stopReason, usage: normalizeUsage(usage, this.protocol), usageReported };
    } catch (err) {
      // 中止导致的异常视为正常结束；其他异常转为可重试的 error 事件。
      yield* finishStreamOnError(err, request.signal, usage, usageReported, this.protocol, 'RESPONSES_STREAM_ERROR');
    }
  }

  /**
   * 将内部历史转换为 Responses 输入项。
   * 推理块仅在协议为 responses 且带有 encryptedContent 时回放为 reasoning 项，否则整块跳过；
   * tool 结果映射为 function_call_output。
   */
  toResponsesInput(history: InternalMessage[]): ResponseInput {
    const out: ResponseInputItem[] = [];
    for (const msg of history) {
      if (msg.role === 'user') {
        out.push(...userInput(msg));
      } else if (msg.role === 'assistant') {
        out.push(...assistantInput(msg));
      } else if (msg.role === 'tool') {
        out.push(...toolInput(msg));
      }
    }
    return out;
  }
}

/** 用户消息：没有图片时用纯文本，含图片时用多段 content。 */
function userInput(msg: InternalMessage): ResponseInputItem[] {
  const hasImages = msg.content.some((block) => block.type === 'image');
  if (!hasImages) {
    const text = joinTextBlocks(msg.content);
    return text ? [{ role: 'user', content: text }] : [];
  }
  const parts: ResponseInputContent[] = [];
  for (const block of msg.content) {
    if (block.type === 'text' && block.text) {
      parts.push({ type: 'input_text', text: block.text });
    } else if (block.type === 'image') {
      parts.push(
        block.data
          ? { type: 'input_image', detail: 'auto', image_url: `data:${block.mimeType};base64,${block.data}` }
          : { type: 'input_text', text: `[image: ${block.mimeType}]` }
      );
    }
  }
  return parts.length > 0 ? [{ role: 'user', content: parts }] : [];
}

/**
 * 助手消息：推理块只在协议为 responses 且带 encryptedContent 时回放，否则整块跳过。
 * 没有 itemId 时使用占位 id rs_prev；函数调用只回填本协议的 itemId，避免跨协议 id 混入。
 */
function assistantInput(msg: InternalMessage): ResponseInputItem[] {
  const out: ResponseInputItem[] = [];
  for (const block of msg.content) {
    if (block.type === 'thinking' && block.opaque?.protocol === 'responses' && block.opaque.encryptedContent) {
      out.push({
        type: 'reasoning',
        id: block.opaque.itemId ?? 'rs_prev',
        summary: block.thinking ? [{ type: 'summary_text', text: block.thinking }] : [],
        encrypted_content: block.opaque.encryptedContent,
      });
    } else if (block.type === 'text' && block.text) {
      out.push({ role: 'assistant', content: block.text });
    } else if (block.type === 'tool_call') {
      out.push({
        type: 'function_call',
        ...(block.opaque?.protocol === 'responses' && block.opaque.itemId ? { id: block.opaque.itemId } : {}),
        call_id: block.id,
        name: block.name,
        arguments: JSON.stringify(block.input ?? {}),
      });
    }
  }
  return out;
}

/** 工具结果映射为 function_call_output，错误结果加 Error 前缀。 */
function toolInput(msg: InternalMessage): ResponseInputItem[] {
  const out: ResponseInputItem[] = [];
  for (const block of msg.content) {
    if (block.type !== 'tool_result') {
      continue;
    }
    const content = block.content.map((part) => {
      if (part.type === 'image' && part.data && !block.isError) {
        return {
          type: 'input_image' as const,
          detail: 'auto' as const,
          image_url: `data:${part.mimeType};base64,${part.data}`,
        };
      }
      return { type: 'input_text' as const, text: part.type === 'text' ? part.text : `[image: ${part.mimeType}]` };
    });
    const text = content.map((part) => (part.type === 'input_text' ? part.text : '')).join('\n');
    out.push({
      type: 'function_call_output',
      call_id: block.toolCallId,
      output: block.isError ? `Error: ${text}` : content.some((p) => p.type === 'input_image') ? content : text,
    });
  }
  return out;
}
