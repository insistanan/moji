import { AgentServiceError } from '#agent/application/service/service-error.ts';
import { createStreamWatchdog } from '#agent/runtime/guards/stream-watchdog.ts';

const defaults = {
  manualMs: 300_000,
  automaticMs: 120_000,
  shadowMs: 90_000,
  firstOutputMs: 60_000,
  idleMs: 35_000,
};

export type CompactionTimeouts = Partial<typeof defaults>;

export function resolveCompactionTimeouts(
  legacyTotalMs?: number,
  overrides?: CompactionTimeouts
): Required<CompactionTimeouts> {
  const resolved = {
    manualMs: overrides?.manualMs ?? legacyTotalMs ?? defaults.manualMs,
    automaticMs: overrides?.automaticMs ?? legacyTotalMs ?? defaults.automaticMs,
    shadowMs: overrides?.shadowMs ?? legacyTotalMs ?? defaults.shadowMs,
    firstOutputMs: overrides?.firstOutputMs ?? defaults.firstOutputMs,
    idleMs: overrides?.idleMs ?? defaults.idleMs,
  };
  for (const [name, ms] of Object.entries(resolved)) {
    if (!Number.isSafeInteger(ms) || ms < 0 || ms > 2_147_483_647) {
      throw new Error(`压缩超时 ${name} 必须为 0 或合法的正整数毫秒值`);
    }
  }
  return resolved;
}

export function createCompactionStreamWatchdog(timeouts: Required<CompactionTimeouts>) {
  return createStreamWatchdog(timeouts.firstOutputMs, timeouts.idleMs, (phase, ms) => {
    const label = phase === 'first' ? '等待模型首段输出' : '模型输出停滞';
    const code = phase === 'first' ? 'COMPACTION_FIRST_OUTPUT_TIMEOUT' : 'COMPACTION_IDLE_TIMEOUT';
    return new AgentServiceError(code, `摘要${label}超过 ${ms / 1000} 秒`, 504);
  });
}
