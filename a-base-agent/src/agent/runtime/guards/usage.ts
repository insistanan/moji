import type { ModelCallRecord } from '#agent/protocol/types.ts';
import { usageTokens } from '#agent/protocol/usage.ts';

/** 未报告用量时仅以估算约束运行预算，实际账目仍保留 null。 */
export function callBudgetTokens(call: ModelCallRecord): number {
  if (call.usage && usageTokens(call.usage) > 0 && call.usageComplete !== false) {
    return usageTokens(call.usage);
  }
  return (
    Math.max(call.usage?.inputTokens ?? 0, call.estimatedInputTokens) +
    Math.max(call.usage?.outputTokens ?? 0, call.estimatedOutputTokens)
  );
}
