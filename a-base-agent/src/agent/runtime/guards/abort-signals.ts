/** AbortSignal 合并与超时信号创建。 */

/**
 * 合并多个 AbortSignal（忽略 undefined）。任一信号中止，合并信号即中止，并沿用其 reason。
 */
export function combineAbortSignals(signals: Array<AbortSignal | undefined>): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const active = signals.filter((s): s is AbortSignal => Boolean(s));
  if (active.length === 0) {
    return { signal: new AbortController().signal, cleanup: () => {} };
  }
  if (active.length === 1) {
    return { signal: active[0]!, cleanup: () => {} };
  }

  const controller = new AbortController();
  const listeners: Array<{ sig: AbortSignal; fn: () => void }> = [];

  for (const sig of active) {
    if (sig.aborted) {
      for (const l of listeners) {
        l.sig.removeEventListener('abort', l.fn);
      }
      controller.abort(sig.reason);
      return { signal: controller.signal, cleanup: () => {} };
    }
    const fn = () => {
      controller.abort(sig.reason);
    };
    sig.addEventListener('abort', fn, { once: true });
    listeners.push({ sig, fn });
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      for (const { sig, fn } of listeners) {
        sig.removeEventListener('abort', fn);
      }
    },
  };
}

/**
 * 创建带显式清理的超时信号（基于标准 ref'd setTimeout + AbortController）。
 */
export function createTimeoutSignal(
  ms: number,
  reason?: unknown
): {
  signal: AbortSignal | undefined;
  cleanup: () => void;
} {
  if (!Number.isFinite(ms) || ms <= 0) {
    return { signal: undefined, cleanup: () => {} };
  }
  const boundedMs = Math.min(Math.floor(ms), 2_147_483_647);
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(
      reason ?? new DOMException(`The operation was aborted due to timeout (${boundedMs}ms)`, 'TimeoutError')
    );
  }, boundedMs);
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}
