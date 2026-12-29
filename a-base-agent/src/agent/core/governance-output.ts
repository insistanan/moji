import type { GovernanceDeltaPayload, ToolExecutionOutput } from '#agent/protocol/types.ts';

// Only built-in governance producers register results here. Tool text and ordinary metadata
// are never interpreted as state transitions.
const deltas = new WeakMap<ToolExecutionOutput, GovernanceDeltaPayload>();

export function recordGovernanceDelta(
  output: ToolExecutionOutput,
  delta: GovernanceDeltaPayload | undefined
): ToolExecutionOutput {
  if (delta && !output.isError) {
    deltas.set(output, delta);
  }
  return output;
}

export function readGovernanceDelta(output: ToolExecutionOutput): GovernanceDeltaPayload | undefined {
  return deltas.get(output);
}
