// 事件分类：区分需要持久化的事件与高频流式增量（ephemeral）
import type { AgentEvent } from '#agent/protocol/types.ts';

/**
 * 判断是否为高频流式增量（text_delta、thinking_delta、tool_call_delta）。
 * 这类事件不分配持久游标（cursor 为 null），不写入 session_events 与默认 JSONL，仅经内存总线与 SSE 实时广播。
 */
export function isEphemeralEvent(event: AgentEvent): boolean {
  if (
    event.type === 'tool_progress' ||
    event.type === 'compaction_precomputed' ||
    event.type === 'compaction_progress' ||
    event.type === 'task_progress'
  ) {
    return true;
  }
  return (
    event.type === 'model_stream' &&
    (event.event.type === 'text_delta' ||
      event.event.type === 'thinking_delta' ||
      event.event.type === 'usage' ||
      event.event.type === 'tool_call_delta')
  );
}
