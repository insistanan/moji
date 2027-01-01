import type { ModelStreamEvent } from '#agent/protocol/types.ts';

type UpstreamError = Extract<ModelStreamEvent, { type: 'error' }>['error'];

/** SDK 和 fetch 会逐层包装网络异常。只提取底层错误码，不把整个异常链写入消息。 */
function readCauseCode(error: unknown): string | undefined {
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if ('code' in error && typeof error.code === 'string' && error.code) {
      return error.code;
    }
    seen.add(error);
    error = error.cause;
  }
  return undefined;
}

function fields(value: unknown) {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function firstText(...values: unknown[]) {
  return values.find((value): value is string => typeof value === 'string' && !!value.trim());
}

function readHeader(headers: unknown, name: string) {
  const value = headers instanceof Headers ? headers.get(name) : fields(headers)?.[name];
  return typeof value === 'string' ? value.trim() : undefined;
}

/** OpenAI SDK 提取了一层 error，Anthropic SDK 保留错误响应体并额外提供 errorCode。 */
export function readErrorSignal(error: unknown) {
  const root = fields(error);
  const body = fields(root?.error);
  const detail = fields(body?.error) ?? body;
  const status = root?.status ?? detail?.status;
  const hint = readHeader(root?.headers, 'x-should-retry');
  const retryAfterMs = root?.retryAfterMs ?? detail?.retryAfterMs;
  return {
    message: firstText(detail?.message, root?.message) ?? String(error),
    code: firstText(root?.errorCode, detail?.code, root?.code),
    type: firstText(detail?.type, root?.type),
    param: firstText(detail?.param, root?.param),
    status: typeof status === 'number' ? status : undefined,
    retryable:
      hint !== 'false' && root?.retryable !== false && body?.retryable !== false && detail?.retryable !== false,
    retryRequested: hint === 'true' && typeof status === 'number' && status >= 400,
    retryAfterMs: typeof retryAfterMs === 'number' ? retryAfterMs : undefined,
  };
}

export function readUpstreamError(error: unknown, defaultCode: string): UpstreamError {
  const data = fields(error);
  const signal = readErrorSignal(error);
  const message = firstText(data?.message) ?? signal.message;
  const retryAfterMs = resolveRetryDelay(readHeader(data?.headers, 'retry-after'), signal.retryAfterMs, message);
  return {
    message,
    ...(signal.status !== undefined && { status: signal.status }),
    code:
      signal.code ?? readCauseCode(data?.cause) ?? (signal.type !== 'error' && signal.type ? signal.type : defaultCode),
    retryable: signal.retryable,
    ...(signal.retryRequested && signal.retryable && { retryRequested: true }),
    ...(retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && { retryAfterMs: Math.max(0, retryAfterMs) }),
  };
}

function resolveRetryDelay(retryAfter: string | undefined, retryAfterMs: number | undefined, message: string) {
  if (retryAfter) {
    retryAfterMs = /^\d+(?:\.\d+)?$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
  } else if (retryAfterMs === undefined) {
    const match = /\bretry (?:again )?(?:after|in) (\d+(?:\.\d+)?)\s*(seconds?|secs?|s)\b/i.exec(message);
    if (match) {
      retryAfterMs = Number(match[1]) * 1000;
    }
  }
  return retryAfterMs;
}
