type Phase = 'first' | 'idle';

/** A first-output deadline followed by a sliding idle deadline. Zero disables each phase. */
export function createStreamWatchdog(firstMs: number, idleMs: number, reason: (phase: Phase, ms: number) => Error) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current: Phase | undefined;
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
    current = undefined;
  };
  return {
    signal: controller.signal,
    arm(phase: Phase) {
      if (controller.signal.aborted) {
        return;
      }
      if (phase === current && timer) {
        timer.refresh();
        return;
      }
      clear();
      current = phase;
      const ms = phase === 'first' ? firstMs : idleMs;
      if (ms > 0) {
        timer = setTimeout(() => controller.abort(reason(phase, ms)), ms);
      }
    },
    clear,
  };
}
