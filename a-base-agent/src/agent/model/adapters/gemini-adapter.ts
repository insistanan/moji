/** Gemini 历史只回放本协议签名的思考块；跨协议工具调用需要单独处理签名。 */
import type { Content, FunctionDeclaration, GenerateContentResponse, GoogleGenAI, Part } from '@google/genai';
import type {
  ContentBlock,
  InternalMessage,
  ModelRequest,
  ModelStreamEvent,
  TokenUsage,
} from '#agent/protocol/types.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import { normalizeUsage } from '#agent/protocol/usage.ts';
import { normalizeGeminiBaseURL } from '#agent/model/url-utils.ts';
import {
  abortedStreamEvent,
  contentFilterError,
  finishStreamOnError,
  InvalidModelRequest,
  joinSystemPrompts,
  loadSdkModule,
  sessionHeaders,
  THINKING_BUDGET_TOKENS,
  toolArgumentObject,
} from '#agent/model/adapters/shared.ts';

const FILTERED_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
]);

async function geminiThinkingConfig(request: ModelRequest) {
  // Gemini 3 / 4 使用 thinkingLevel 枚举；其他模型使用 thinkingBudget 数值。
  const supportsThinkingLevel = /gemini[-_]?[34]/i.test(request.model);
  const effort = request.reasoningEffort && request.reasoningEffort !== 'off' ? request.reasoningEffort : undefined;
  const levels =
    supportsThinkingLevel && effort
      ? (await loadSdkModule('Gemini', () => import('@google/genai'))).ThinkingLevel
      : undefined;
  return !effort
    ? undefined
    : levels
      ? {
          includeThoughts: true,
          thinkingLevel: { low: levels.LOW, medium: levels.MEDIUM, high: levels.HIGH }[effort],
        }
      : { includeThoughts: true, thinkingBudget: THINKING_BUDGET_TOKENS[effort] };
}

class GeminiStreamState {
  readonly usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
  usageReported = false;
  private stopReason: Extract<ModelStreamEvent, { type: 'done' }>['stopReason'] = 'incomplete';
  private hasToolCalls = false;
  // thought 的文本与签名可能分片到达：这里累积文本并记录最新签名，
  // 在遇到正文、工具调用或流结束时统一输出 thinking_done。
  private thinkingBuf = '';
  private thinkingSignature: string | undefined;

  private updateUsage(metadata: NonNullable<GenerateContentResponse['usageMetadata']>): ModelStreamEvent {
    const usage = this.usage;
    usage.inputTokens = metadata.promptTokenCount ?? usage.inputTokens;
    usage.outputTokens = metadata.candidatesTokenCount ?? usage.outputTokens;
    if (metadata.cachedContentTokenCount !== undefined) {
      usage.cacheReadTokens = metadata.cachedContentTokenCount;
    }
    if (metadata.thoughtsTokenCount !== undefined) {
      usage.reasoningTokens = metadata.thoughtsTokenCount;
    }
    this.usageReported = true;
    return { type: 'usage', usage: normalizeUsage(usage, 'gemini') };
  }

  *consume(chunk: GenerateContentResponse): Generator<ModelStreamEvent> {
    if (chunk.usageMetadata) {
      yield this.updateUsage(chunk.usageMetadata);
    }

    const candidate = chunk.candidates?.[0];
    const blocked = chunk.promptFeedback?.blockReason;
    if (
      (blocked && blocked !== 'BLOCKED_REASON_UNSPECIFIED') ||
      (candidate?.finishReason && FILTERED_FINISH_REASONS.has(candidate.finishReason))
    ) {
      yield contentFilterError(this.usageReported ? this.usage : undefined, 'gemini');
      return;
    }
    const parts = candidate?.content?.parts ?? [];
    for (const part of parts) {
      yield* this.consumePart(part);
    }
    if (candidate?.finishReason === 'MAX_TOKENS') {
      this.stopReason = 'max_tokens';
    } else if (candidate?.finishReason && candidate.finishReason !== 'FINISH_REASON_UNSPECIFIED') {
      this.stopReason = 'end_turn';
    }
  }

  private *consumePart(part: Part): Generator<ModelStreamEvent> {
    // thought part：文本实时透传，签名记录下来供 thinking_done 使用。
    if (part.thought) {
      if (part.text) {
        this.thinkingBuf += part.text;
        yield { type: 'thinking_delta', delta: part.text };
      }
      if (part.thoughtSignature) {
        this.thinkingSignature = part.thoughtSignature;
      }
      return;
    }
    if (part.functionCall) {
      yield* this.flushThinking();
      this.hasToolCalls = true;
      // 上游未返回 id 时生成本地兜底 id。
      const callId = part.functionCall.id ?? `call_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const name = part.functionCall.name ?? 'unknown_tool';

      // Gemini 的 functionCall 在单个分片中完整给出，因此 start 与 done 连续输出。
      yield { type: 'tool_call_start', id: callId, name };
      // 只有带签名的工具调用才携带 opaque，签名供后续回合回放（见 toGeminiContents）。
      yield {
        type: 'tool_call_done',
        id: callId,
        name,
        ...toolArgumentObject(part.functionCall.args),
        opaque: part.thoughtSignature ? { protocol: 'gemini', signature: part.thoughtSignature } : undefined,
      };
      return;
    }
    if (part.text) {
      yield* this.flushThinking();
      yield { type: 'text_delta', delta: part.text };
    }
  }

  private *flushThinking(): Generator<ModelStreamEvent> {
    if (this.thinkingBuf || this.thinkingSignature) {
      yield { type: 'thinking_done', thinking: this.thinkingBuf, signature: this.thinkingSignature };
      this.thinkingBuf = '';
      this.thinkingSignature = undefined;
    }
  }

  *finish(signal?: AbortSignal): Generator<ModelStreamEvent> {
    yield* this.flushThinking();
    // 中止优先，其次是存在工具调用时为 tool_use。
    if (signal?.aborted) {
      this.stopReason = 'aborted';
    } else if (this.hasToolCalls && this.stopReason === 'end_turn') {
      this.stopReason = 'tool_use';
    }
    yield {
      type: 'done',
      stopReason: this.stopReason,
      usage: normalizeUsage(this.usage, 'gemini'),
      usageReported: this.usageReported,
    };
  }
}

/** Gemini 原生协议适配器。SDK 客户端在首次调用时惰性创建（见 getClient）。 */
export class GeminiAdapter implements ModelAdapter {
  readonly protocol = 'gemini' as const;
  private ai: GoogleGenAI | null = null;
  private apiKey?: string;
  private baseURL?: string;

  constructor(options: { apiKey?: string; baseURL?: string } = {}) {
    this.apiKey = options.apiKey;
    this.baseURL = options.baseURL;
  }

  /** 首次实际调用时才加载 SDK 并创建客户端；并发首调共用同一次初始化。凭证缺失或加载失败直接报错。 */
  private async getClient(): Promise<GoogleGenAI> {
    if (this.ai) {
      return this.ai;
    }
    const key = this.apiKey;
    if (!key) {
      throw new InvalidModelRequest('Gemini 协议的 API Key 未配置。');
    }
    const baseUrl = normalizeGeminiBaseURL(this.baseURL);
    const sdk = await loadSdkModule('Gemini', () => import('@google/genai'));
    this.ai ??= new sdk.GoogleGenAI({
      apiKey: key,
      httpOptions: {
        ...(baseUrl ? { baseUrl } : {}),
        headers: {
          'User-Agent': 'aistudio-build',
          Authorization: `Bearer ${key}`,
        },
      },
    });
    return this.ai;
  }

  private buildConfig(request: ModelRequest, thinkingConfig: Awaited<ReturnType<typeof geminiThinkingConfig>>) {
    const systemInstructionText = joinSystemPrompts(request);
    const functionDeclarations: FunctionDeclaration[] = request.tools.map((t) => ({
      name: t.name,
      description: t.description,
      parametersJsonSchema: t.inputJsonSchema,
    }));
    const headers = sessionHeaders(request);
    return {
      ...(systemInstructionText ? { systemInstruction: systemInstructionText } : {}),
      ...(functionDeclarations.length > 0 ? { tools: [{ functionDeclarations }] } : {}),
      ...(thinkingConfig ? { thinkingConfig } : {}),
      ...(request.outputSchema
        ? {
            responseMimeType: 'application/json',
            responseJsonSchema: request.outputSchema.schema,
          }
        : {}),
      ...(request.maxTokens ? { maxOutputTokens: request.maxTokens } : {}),
      ...(headers ? { httpOptions: { headers } } : {}),
      abortSignal: request.signal,
    };
  }

  /**
   * 发起流式 generateContent 请求，把 thought、functionCall 与正文 part 折叠为统一事件。
   * 以 done 结束（携带 stopReason 与 usage）；非中止的异常以 error 事件结束。
   */
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (request.signal?.aborted) {
      yield abortedStreamEvent(this.protocol);
      return;
    }
    const contents = this.toGeminiContents(request.messages, request.model);
    const state = new GeminiStreamState();
    const client = await this.getClient();
    if (request.signal?.aborted) {
      yield abortedStreamEvent(this.protocol);
      return;
    }
    const thinkingConfig = await geminiThinkingConfig(request);
    if (request.signal?.aborted) {
      yield abortedStreamEvent(this.protocol);
      return;
    }

    try {
      const responseStream = await client.models.generateContentStream({
        model: request.model,
        contents,
        config: this.buildConfig(request, thinkingConfig),
      });

      for await (const chunk of responseStream) {
        if (request.signal?.aborted) {
          break;
        }
        for (const output of state.consume(chunk)) {
          yield output;
          if (output.type === 'error') {
            return;
          }
        }
      }
      yield* state.finish(request.signal);
    } catch (err) {
      // 中止导致的异常视为正常结束；其他异常转为可重试的 error 事件。
      yield* finishStreamOnError(
        err,
        request.signal,
        state.usage,
        state.usageReported,
        this.protocol,
        'GEMINI_STREAM_ERROR'
      );
    }
  }

  private userParts(content: ContentBlock[]): Part[] {
    const parts = content.map((b) => this.mapUserOrToolBlock(b)).filter((p): p is Part => p !== null);
    // 保持同轮 functionResponse 连续，随后按调用顺序附上图片。
    for (const block of content) {
      if (block.type !== 'tool_result' || block.isError) {
        continue;
      }
      for (const part of block.content) {
        if (part.type === 'image' && part.data) {
          parts.push(
            { text: `Tool image (${block.toolCallId})` },
            { inlineData: { mimeType: part.mimeType, data: part.data } }
          );
        }
      }
    }
    return parts;
  }

  private assistantParts(content: ContentBlock[], needsThoughtSignatureSentinel: boolean): Part[] {
    const parts: Part[] = [];
    for (const b of content) {
      if (b.type === 'thinking') {
        // 只回放带签名的本协议 thought；无签名的 thought 不回放。
        if (b.opaque?.protocol === 'gemini' && b.opaque.signature) {
          parts.push({
            thought: true,
            text: b.thinking,
            thoughtSignature: b.opaque.signature,
          });
        }
      } else if (b.type === 'text' && b.text) {
        // 正文 part 若带有本协议签名，也一并回传。
        parts.push({
          text: b.text,
          ...(b.opaque?.protocol === 'gemini' && b.opaque.signature ? { thoughtSignature: b.opaque.signature } : {}),
        });
      } else if (b.type === 'tool_call') {
        // 其他协议的签名无法用于 Gemini 的历史回放。
        const gemSig =
          b.opaque?.protocol === 'gemini' && b.opaque.signature
            ? b.opaque.signature
            : needsThoughtSignatureSentinel
              ? 'skip_thought_signature_validator'
              : undefined;
        parts.push({
          functionCall: {
            id: b.id,
            name: b.name,
            args: b.input,
          },
          ...(gemSig ? { thoughtSignature: gemSig } : {}),
        });
      }
    }
    return parts;
  }

  /**
   * 将内部历史转换为 Gemini contents。
   * user 与 tool 消息合并为 user 角色；assistant 转为 model 角色。
   * thought 只在本协议产生且带签名时回放；functionCall 在目标为 Gemini 3 / 4 时补充签名兜底。
   */
  toGeminiContents(history: InternalMessage[], targetModel?: string): Content[] {
    const out: Content[] = [];
    // 仅当目标模型为 Gemini 3 / 4 时，才需要为非本协议产生的工具调用补充签名兜底。
    const needsThoughtSignatureSentinel = /gemini[-_]?[34]/i.test(targetModel ?? '');

    for (const msg of history) {
      if (msg.role === 'user' || msg.role === 'tool') {
        const parts = this.userParts(msg.content);
        if (parts.length === 0) {
          continue;
        }

        const prev = out[out.length - 1];
        if (prev?.role === 'user' && prev.parts) {
          prev.parts.push(...parts);
        } else {
          out.push({ role: 'user', parts });
        }
      } else if (msg.role === 'assistant') {
        const parts = this.assistantParts(msg.content, needsThoughtSignatureSentinel);
        if (parts.length > 0) {
          out.push({ role: 'model', parts });
        }
      }
    }

    return out;
  }

  /**
   * 把 user / tool 消息中的内容块映射为 Gemini Part。
   * tool 结果映射为 functionResponse：错误结果放在 error 字段，成功结果放在 output 字段；id 与 functionCall 对应。
   */
  private mapUserOrToolBlock(b: ContentBlock): Part | null {
    if (b.type === 'text') {
      return { text: b.text };
    }
    if (b.type === 'image') {
      if (!b.data) {
        return { text: `[image: ${b.mimeType}]` };
      }
      return { inlineData: { mimeType: b.mimeType, data: b.data } };
    }
    if (b.type === 'tool_result') {
      const textContent = b.content.map((c) => (c.type === 'text' ? c.text : `[image: ${c.mimeType}]`)).join('\n');

      return {
        functionResponse: {
          id: b.toolCallId,
          name: b.toolName,
          response: b.isError ? { error: textContent } : { output: textContent },
        },
      };
    }
    return null;
  }
}
