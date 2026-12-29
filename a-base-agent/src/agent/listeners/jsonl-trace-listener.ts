/**
 * JSONL 运行追踪监听器：把持久事件按会话异步批量写入 traces/<sessionId>.jsonl。
 * 文件路径映射与读写归 storage/trace-store.ts；本监听器只负责订阅并交给异步批写能力。
 * 高频增量事件默认不记录（见 core/events.ts）。
 */
import type { EventSource } from '#agent/core/event-bus.ts';
import { isEphemeralEvent } from '#agent/core/events.ts';
import type { AgentEvent, AgentEventEnvelope } from '#agent/protocol/types.ts';
import { safeTracePath, TraceFileWriter } from '#agent/storage/trace-store.ts';

export interface JsonlTraceOptions {
  /** Whether to record high-frequency text/thinking/args delta chunks (default false) */
  includeStreamDeltas?: boolean;
}

export interface JsonlTraceHandle {
  unsubscribe: () => void;
  flush: () => Promise<void>;
}

/**
 * 解绑句柄：调用时解绑订阅并返回最终刷写的 Promise。
 * flush() 用于重复等待同一批写入，因此返回类型必须如实标注为 Promise，调用方才能交给 trackClosingWrite。
 */
type JsonlTraceDetach = (() => Promise<void>) & { flush: () => Promise<void> };

function formatTraceLine(event: AgentEvent<any>): string {
  return JSON.stringify({ ts: new Date().toISOString(), ...event });
}

/** 为单个会话挂载 JSONL 追踪；返回的函数会解绑并刷写，附带的 flush() 用于等待当前写入完成。 */
export function attachJsonlTraceListener<TState>(
  bus: EventSource<AgentEvent<TState>>,
  traceDir: string,
  sessionId: string,
  options: JsonlTraceOptions = {}
): JsonlTraceDetach {
  const writer = new TraceFileWriter(safeTracePath(traceDir, sessionId));
  const includeDeltas = Boolean(options.includeStreamDeltas);

  const unsub = bus.onAny((event) => {
    if (!includeDeltas && isEphemeralEvent(event)) {
      return;
    }
    writer.append(formatTraceLine(event));
  });

  let finalFlush: Promise<void> | undefined;
  const detach: JsonlTraceDetach = Object.assign(
    (): Promise<void> => {
      if (!finalFlush) {
        unsub();
        finalFlush = writer.flush();
      }
      return finalFlush;
    },
    { flush: (): Promise<void> => finalFlush ?? writer.flush() }
  );
  return detach;
}

/** 服务级追踪：按 sessionId 惰性创建分会话写入器；会话删除时关闭并刷写该会话的追踪。 */
export function attachAgentTraceListener<TState>(
  source: EventSource<AgentEventEnvelope<TState>>,
  traceDir: string
): JsonlTraceHandle {
  const writers = new Map<string, TraceFileWriter>();
  // 会话删除或监听器注销时的写入可能尚未完成，flush 需要等待这些写入并把失败交给调用方。
  const closingWrites = new Set<Promise<void>>();
  const trackClosingWrite = (write: Promise<void>): void => {
    closingWrites.add(write);
    void write.then(
      () => closingWrites.delete(write),
      () => {
        /* 失败保留在 closingWrites 中，由 flush() 抛给调用方。 */
      }
    );
  };
  const unsubscribe = source.onAny((event) => {
    if (isEphemeralEvent(event)) {
      return;
    }
    let writer = writers.get(event.sessionId);
    if (!writer) {
      writer = new TraceFileWriter(safeTracePath(traceDir, event.sessionId));
      writers.set(event.sessionId, writer);
    }
    writer.append(formatTraceLine(event));
    if (event.type === 'session_deleted') {
      trackClosingWrite(writer.flush());
      writers.delete(event.sessionId);
    }
  });
  return {
    unsubscribe: () => {
      unsubscribe();
      for (const writer of writers.values()) {
        trackClosingWrite(writer.flush());
      }
      writers.clear();
    },
    flush: async () => {
      await Promise.all([...[...writers.values()].map((writer) => writer.flush()), ...closingWrites]);
    },
  };
}
