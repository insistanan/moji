import type { EventSource } from '#agent/core/event-bus.ts';
import { isEphemeralEvent } from '#agent/core/events.ts';
import type { AgentEventEnvelope, AgentEventSink } from '#agent/protocol/types.ts';

export interface EventSinkHandle {
  unsubscribe: () => void;
  flush: () => Promise<void>;
}

/** 有界、串行批写的观察输出。写入错误可见且 flush 会失败，不承担运行状态提交。 */
export function attachAgentEventSink<TState>(
  source: EventSource<AgentEventEnvelope<TState>>,
  sink: AgentEventSink<TState>,
  options: { maxBufferedEvents?: number; includeEphemeral?: boolean; onError?: (error: Error) => void } = {}
): EventSinkHandle {
  const limit = options.maxBufferedEvents ?? 1000;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('Invalid event sink buffer limit');
  }
  let queue: AgentEventEnvelope<TState>[] = [];
  let buffered = 0;
  let scheduled = false;
  let firstError: Error | undefined;
  let chain = Promise.resolve();
  const report = (cause: unknown) => {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    firstError ??= error;
    console.error('[AgentEventSink] Observation write failed:', error);
    try {
      options.onError?.(error);
    } catch (callbackError) {
      console.error('[AgentEventSink] Error callback failed:', callbackError);
    }
  };
  const drain = () => {
    scheduled = false;
    if (!queue.length) {
      return chain;
    }
    const batch = queue;
    queue = [];
    chain = chain.then(async () => {
      try {
        await sink.writeBatch(batch);
      } catch (error) {
        report(error);
      } finally {
        buffered -= batch.length;
      }
    });
    return chain;
  };
  const detach = source.onAny((event) => {
    if (!options.includeEphemeral && isEphemeralEvent(event)) {
      return;
    }
    if (buffered >= limit) {
      report(new Error(`Event sink buffer limit exceeded (${limit}); event ${event.eventId} was not written`));
      return;
    }
    try {
      queue.push(structuredClone(event));
    } catch (error) {
      report(error);
      return;
    }
    buffered++;
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(() => {
        void drain();
      });
    }
  });
  return {
    unsubscribe: () => {
      detach();
      void drain();
    },
    flush: async () => {
      await drain();
      if (firstError) {
        throw firstError;
      }
    },
  };
}
