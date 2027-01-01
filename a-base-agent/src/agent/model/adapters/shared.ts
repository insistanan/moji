/**
 * 四个协议适配器共用的小工具。只放各处写法完全相同的部分，协议相关的转换留在各自适配器里。
 */
import type {
  ContentBlock,
  ModelRequest,
  ModelStreamEvent,
  ProtocolFamily,
  TokenUsage,
} from '#agent/protocol/types.ts';
import { normalizeUsage } from '#agent/protocol/usage.ts';
import { readErrorSignal, readUpstreamError } from '#agent/model/upstream-error.ts';

/** 首次实际调用时加载 SDK 模块；模块加载失败按不可重试的配置错误报告，保留原因。 */
export async function loadSdkModule<T>(protocolLabel: string, load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    throw new InvalidModelRequest(`${protocolLabel} SDK 加载失败，请检查底座安装是否完整。`, { cause: error });
  }
}

/** 取消发生在 SDK 加载完成前时，不再向尚未发出的请求追加等待。 */
export function abortedStreamEvent(protocol: ProtocolFamily): ModelStreamEvent {
  return {
    type: 'done',
    stopReason: 'aborted',
    usage: normalizeUsage({ inputTokens: 0, outputTokens: 0 }, protocol),
    usageReported: false,
  };
}

/** 适配器在请求发出前发现的配置错误，原样重发无法恢复。 */
export class InvalidModelRequest extends Error {
  readonly code = 'INVALID_REQUEST';
  readonly retryable = false;
}

/** 工具参数解析结果：解析失败时单独保留原因，不用伪造的字段混入业务参数。 */
export interface ParsedToolArguments {
  input: Record<string, unknown>;
  inputParseError?: string;
}

/** 解析工具参数 JSON；缺失或空白按空对象处理，语法错误与非对象单独报告。 */
export function parseToolArguments(raw: string): ParsedToolArguments {
  if (!raw.trim()) {
    return { input: {} };
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { input: {}, inputParseError: '工具参数不是合法 JSON' };
  }
  return toolArgumentObject(value);
}

/** 结构化协议直接提供参数对象，只有省略参数时允许使用空对象。 */
export function toolArgumentObject(value: unknown = {}): ParsedToolArguments {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { input: {}, inputParseError: '工具参数必须是 JSON 对象' };
  }
  return { input: value as Record<string, unknown> };
}

/**
 * 会话标识请求头：上游据此做提示词缓存亲和与限流归组。
 * 三个 SDK 适配器用的是同一对头名，只有 Gemini 需要再包一层 httpOptions。
 */
export function sessionHeaders(request: ModelRequest): Record<string, string> | undefined {
  const sessionId = request.sessionId?.trim();
  return sessionId ? { 'x-session-id': sessionId, session_id: sessionId } : undefined;
}

/** SDK 请求选项：统一带上取消信号与会话头。 */
export function adapterRequestOptions(request: ModelRequest): {
  signal?: AbortSignal;
  headers?: Record<string, string>;
} {
  const headers = sessionHeaders(request);
  return { signal: request.signal, ...(headers ? { headers } : {}) };
}

const NON_FIELD_FAILURE =
  /\b(?:auth|authentication|authorization|unauthorized|permission|forbidden|quota|insufficient|rate limit|not found|invalid api key|unknown model|unsupported model|invalid model)\b/i;
const UNSUPPORTED_CODE =
  /^(?:(?:unsupported|unknown|unrecognized|unexpected)_(?:field|parameter|argument)|extra_forbidden)$/i;

/** 仅对明确拒绝该参数的错误重试。结构化路径优先，避免误删同名的输出 schema 属性。 */
export function isUnsupportedFieldError(err: unknown, field: string | readonly string[]): boolean {
  const fields = typeof field === 'string' ? [field] : field;
  const { status, message, code, type, param, retryable } = readErrorSignal(err);
  if (!retryable || (status !== undefined && status !== 400 && status !== 422)) {
    return false;
  }
  if (param && !fields.includes(param)) {
    return false;
  }
  const reasons = [code, type, message]
    .join(' ')
    .replace(/extra_forbidden/gi, '')
    .replace(/[_-]/g, ' ');
  if (NON_FIELD_FAILURE.test(reasons)) {
    return false;
  }
  if (param && (UNSUPPORTED_CODE.test(code ?? '') || UNSUPPORTED_CODE.test(type ?? ''))) {
    return true;
  }
  return namesUnsupportedField(message, fields);
}

function namesUnsupportedField(message: string, fields: readonly string[]): boolean {
  // 单独的值校验错误（如 unsupported value）不代表字段本身不受支持。
  const rejected = message.match(
    /\b(?:unknown|unrecognized|unexpected|unsupported|extra|no such)\s+(?:request |keyword )?(?:field|parameter|argument|key)(?: supplied)?[\s:='"`]+(\w+(?:\.\w+)*)/i
  );
  if (rejected) {
    return fields.includes(rejected[1]);
  }
  const subject = message.match(
    /(?:^|[\s:'"`])([\w.]+)['"`:]?\s+(?:is |are )?(?:not supported|not allowed|not recognized|unsupported|extra inputs? (?:are )?not permitted)\b/i
  );
  return Boolean(subject && fields.includes(subject[1]));
}

export const THINKING_BUDGET_TOKENS = { low: 2048, medium: 8192, high: 16384 } as const;

/** 拼接非空系统提示词段落。 */
export function joinSystemPrompts(request: ModelRequest): string {
  return request.systemPrompts
    .map((s) => s.text.trim())
    .filter(Boolean)
    .join('\n\n');
}

/** 部分兼容接口不认识 prompt_cache_key：剥离后重试一次，不影响其余参数。 */
export async function withPromptCacheFallback<TParams extends { prompt_cache_key?: string }, TResult>(
  params: TParams,
  sessionId: string | undefined,
  invoke: (body: Omit<TParams, 'prompt_cache_key'> & { prompt_cache_key?: string }) => Promise<TResult>
): Promise<TResult> {
  try {
    return await invoke(params);
  } catch (err) {
    if (sessionId && isUnsupportedFieldError(err, 'prompt_cache_key')) {
      const { prompt_cache_key: _omitted, ...withoutCacheKey } = params;
      return await invoke(withoutCacheKey);
    }
    throw err;
  }
}

/**
 * 消息里的纯文本拼接：两个 OpenAI 协议在「无图片时退化成单段文本」时都用这一份口径。
 * 只取 text 块，用换行连接；没有文本时返回空串，由调用方决定是否跳过该消息。
 */
export function joinTextBlocks(blocks: ContentBlock[]): string {
  return blocks
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

/** 明确的内容过滤是终态，即使没有正文也不应作为断流重试。 */
export function contentFilterError(usage: TokenUsage | undefined, protocol: ProtocolFamily): ModelStreamEvent {
  return {
    type: 'error',
    error: { code: 'content_filter', message: '模型因内容过滤停止了生成。', retryable: false },
    usage: usage && normalizeUsage(usage, protocol),
  };
}

/**
 * 模型请求信号中止时报告 aborted，其余错误保留上游状态和重试指示。
 * 四个适配器的 catch 分支都是这段逻辑，错误码由调用方按协议传入。
 */
export function* finishStreamOnError(
  err: unknown,
  signal: AbortSignal | undefined,
  usage: TokenUsage,
  usageReported: boolean,
  protocol: ProtocolFamily,
  errorCode: string
): Generator<ModelStreamEvent> {
  if (signal?.aborted) {
    yield { type: 'done', stopReason: 'aborted', usage: normalizeUsage(usage, protocol), usageReported };
    return;
  }
  yield {
    type: 'error',
    usage: usageReported ? normalizeUsage(usage, protocol) : undefined,
    error: readUpstreamError(err, errorCode),
  };
}
