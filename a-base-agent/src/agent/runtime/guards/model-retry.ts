/** 单次请求总时长默认不限制，首段和空闲超时独立计时。 */
export const DEFAULT_MODEL_TIMEOUT_MS = 0;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 15 * 60_000;
export const DEFAULT_MAX_MODEL_RETRIES = 10;
const DEFAULT_MAX_TIMEOUT_RETRIES = 3;
const DEFAULT_MAX_PRIMARY_RETRIES_WITH_FALLBACK = 1;
const DEFAULT_RETRY_BASE_DELAY_MS = 2_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 10_000;
const MAX_RETRY_AFTER_MS = 15 * 60_000;
const UNREACHABLE_WINDOW_MS = 60 * 60_000;
const UNREACHABLE_MAX_DELAY_MS = 30_000;
const UNREACHABLE_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN']);
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);
const ONE_SHOT_RETRIES = 3;

/** 排队和长推理都可能发生在第一段有效输出之前。 */
export function defaultFirstTokenTimeoutMs(model: string): number {
  return /deepseek|gemini/i.test(model) ? 600_000 : 300_000;
}

/** 只识别容量错误；普通 400/认证/参数错误不能靠压缩恢复。 */
export function isContextOverflowError(message: string, code?: string): boolean {
  return (
    /context_length_exceeded|context_window_exceeded|prompt_too_long|input_too_long/i.test(code ?? '') ||
    /context[_ ]length[_ ]exceeded|context window.*exceed|exceed.*context window|maximum context length|prompt is too long|input (?:tokens? )?(?:is |are )?too long|request exceeds.*token|too many tokens/i.test(
      message
    )
  );
}

export interface ModelFailure {
  message: string;
  code?: string;
  status?: number;
  retryable?: boolean;
  retryAfterMs?: number;
  retryRequested?: boolean;
}

const timeoutReasons = new Map([
  ['MODEL_FIRST_TOKEN_TIMEOUT', 'first_token_timeout'],
  ['MODEL_STREAM_IDLE_TIMEOUT', 'stream_idle_timeout'],
  ['MODEL_TIMEOUT', 'model_timeout'],
]);

function isExhaustedQuota(status: number, match: string, rateLimited: boolean, error: ModelFailure) {
  return (
    status === 402 ||
    /insufficient[_ ]quota|quota[_ ]exhausted|billing[_ ](?:hard[_ ]limit|error)|credit balance|payment required|plan limit|usage limit reached/.test(
      match
    ) ||
    (!rateLimited && !error.retryAfterMs && /quota[_ ]exceeded/.test(match))
  );
}

function transientFailureReason(networkCode: string, rateLimited: boolean, match: string) {
  if (UNREACHABLE_CODES.has(networkCode)) {
    return 'network_unreachable';
  }
  if (rateLimited) {
    return 'rate_limit';
  }
  if (/overloaded|temporarily unavailable|service unavailable/.test(match)) {
    return 'server_error';
  }
  if (
    /econnreset|econnaborted|etimedout|econnrefused|epipe|socket hang up|fetch failed|network|timeout|timed out|connection (?:reset|closed|aborted|attempt failed)|wsarecv|read tcp|premature close|unexpected end of|other side closed|did not properly respond|connected host has failed to respond/.test(
      match
    )
  ) {
    return 'network_error';
  }
  if (
    /(?:^|[^a-z])stream[_ -]?(?:error|incomplete)|incomplete[_ -]?stream|stream processing error|上游流在完成事件前中断|连接读取失败/.test(
      match
    )
  ) {
    return 'stream_interrupted';
  }
  return 'unknown';
}

function httpFailureReason(status: number, match: string, error: ModelFailure) {
  if (status === 429) {
    return 'rate_limit';
  }
  if (status === 408 || status === 409 || status === 425) {
    return 'network_error';
  }
  if (status >= 500 && status < 600) {
    return 'server_error';
  }
  if (
    (status >= 400 && status < 500) ||
    /invalid_api_key|authentication|unauthorized|permission|forbidden|invalid_request|unsupported model/.test(match) ||
    /^(?:invalid_prompt|invalid_image\w*|invalid_base64_image|content_filter|\w+_policy_violation)$/i.test(
      error.code ?? ''
    )
  ) {
    return 'client_error';
  }
}

/** HTTP 状态和明确的错误原因优先于适配器通用的 *_STREAM_ERROR。 */
export function classifyModelFailure(error: ModelFailure) {
  const match = `${error.code ?? ''} ${error.message}`.toLowerCase();
  const statusText = /(?:^|\bhttp\s+|\bstatus[:= ]+)\s*([45]\d\d)\b/i.exec(error.message)?.[1];
  const status = error.status ?? Number(statusText ?? error.code);
  const networkCode = status >= 400 ? '' : (error.code?.toUpperCase() ?? '');
  const timeout = timeoutReasons.get(error.code ?? '');
  const decision = (reason: string, retryable: boolean, fallbackable = retryable) => ({
    reason,
    timeout: timeout !== undefined,
    retryable: retryable && error.retryable !== false,
    safeToResend:
      error.retryRequested ||
      reason === 'rate_limit' ||
      status === 503 ||
      status === 529 ||
      NOT_SENT_CODES.has(networkCode),
    fallbackable: fallbackable && (reason === 'quota_exhausted' || error.retryable !== false),
    message: error.message.slice(0, 500),
    retryAfterMs: error.retryAfterMs,
  });
  if (timeout) {
    return decision(timeout, true, timeout !== 'stream_idle_timeout');
  }
  // 短周期限流也会写 quota exceeded，只有明确余额不足时才忽略恢复时间。
  const rateLimited = /rate[_ ]limit|too many requests|per[_ ](?:second|minute)|\b(?:rpm|tpm)\b/.test(match);
  if (isExhaustedQuota(status, match, rateLimited, error)) {
    return decision('quota_exhausted', false, true);
  }
  if (isContextOverflowError(error.message, error.code)) {
    return decision('context_overflow', false);
  }
  if (
    /err_cert_|err_tls_cert_|self[_ -]signed[_ ]cert|unable_to_verify_leaf_signature|unable_to_get_issuer_cert|cert_has_expired|cert_not_yet_valid|cert_signature_failure|cert_revoked|hostname_mismatch|unknown_ca|certificate verify failed/.test(
      match
    )
  ) {
    return decision('certificate_error', false);
  }
  const reason = httpFailureReason(status, match, error) ?? transientFailureReason(networkCode, rateLimited, match);
  return decision(reason, reason !== 'client_error');
}

/** 普通退避先封顶再抖动。Retry-After 是等待下限，显式配置的最大延迟始终生效。 */
export function computeRetryDelayMs(
  attempt: number,
  baseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
  maxDelayMs?: number,
  randomFn: () => number = Math.random,
  retryAfterMs?: number
): number {
  const backoff = Math.min(maxDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS, baseDelayMs * 2 ** attempt);
  const jittered = Math.ceil(backoff * (0.8 + randomFn() * 0.4));
  const minimum = Math.min(MAX_RETRY_AFTER_MS, retryAfterMs ?? 0);
  return Math.min(maxDelayMs ?? Infinity, Math.max(jittered, minimum));
}

interface RetryOptions {
  maxModelRetries?: number;
  retryBaseDelayMs?: number;
  maxRetryDelayMs?: number;
}

export type ModelRetryMode = 'session' | 'with-fallback' | 'one-shot';

/** 同一轮、同一模型共享预算。重连后即使没有新输出，也不能忘记前一次已经展示的内容。 */
export function createModelRetryPolicy(options: RetryOptions, mode: ModelRetryMode = 'session') {
  let retries = 0;
  let timeouts = 0;
  let offlineRetries = 0;
  let offlineDeadline: number | undefined;
  let hadOutput = false;
  const oneShot = mode === 'one-shot';
  const offlineMaxDelay = Math.min(options.maxRetryDelayMs ?? Infinity, UNREACHABLE_MAX_DELAY_MS);

  function regularRetry(failure: ReturnType<typeof classifyModelFailure>, canFallback: boolean) {
    const defaultLimit = canFallback ? DEFAULT_MAX_PRIMARY_RETRIES_WITH_FALLBACK : DEFAULT_MAX_MODEL_RETRIES;
    const limit = oneShot ? ONE_SHOT_RETRIES : (options.maxModelRetries ?? defaultLimit);
    const timeoutLimit = options.maxModelRetries ?? DEFAULT_MAX_TIMEOUT_RETRIES;
    if (retries >= limit || (failure.timeout && timeouts >= timeoutLimit)) {
      return;
    }
    if (failure.timeout) {
      timeouts++;
    }
    const delayMs = computeRetryDelayMs(
      retries,
      options.retryBaseDelayMs,
      options.maxRetryDelayMs,
      Math.random,
      failure.retryAfterMs
    );
    retries++;
    return { attempt: retries + offlineRetries, delayMs };
  }

  function nextRetry(failure: ReturnType<typeof classifyModelFailure>, canFallback: boolean) {
    // 本机无网络路径时独立退避，避免耗尽恢复联网后处理断流的额度。显式次数和备用模型优先。
    if (failure.reason === 'network_unreachable' && !oneShot && !canFallback && options.maxModelRetries === undefined) {
      const now = Date.now();
      offlineDeadline ??= now + UNREACHABLE_WINDOW_MS;
      const delayMs = computeRetryDelayMs(offlineRetries, options.retryBaseDelayMs, offlineMaxDelay);
      if (now + delayMs > offlineDeadline) {
        return;
      }
      if (delayMs > 0) {
        offlineRetries++;
        return { attempt: retries + offlineRetries, delayMs };
      }
    }

    return regularRetry(failure, canFallback);
  }

  return function decide(error: ModelFailure, emittedOutput: boolean) {
    hadOutput ||= emittedOutput;
    const failure = classifyModelFailure(error);
    const canFallback = mode === 'with-fallback' && !hadOutput && failure.fallbackable;
    const canRecoverContext = !hadOutput && failure.reason === 'context_overflow';
    const retryable = failure.retryable && (!oneShot || (!hadOutput && failure.safeToResend));
    const retry = retryable ? nextRetry(failure, canFallback) : undefined;
    return { ...failure, retryable, canFallback, canRecoverContext, retry };
  };
}

/** 可被 signal 中断的等待。 */
export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 等待异步阶段时响应取消；原任务仍须遵守 signal 契约停止工作。 */
export function waitWithAbort<T>(completion: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(signal.reason);
    };
    if (!signal.aborted) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    void completion.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    if (signal.aborted) {
      onAbort();
    }
  });
}
