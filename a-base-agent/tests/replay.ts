import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import type { AgentEvent, ModelStreamEvent, ProtocolFamily } from '#agent/protocol/types.ts';
import { usageTokens } from '#agent/protocol/usage.ts';
import { safeTracePath, TraceFileWriter } from '#agent/storage/trace-store.ts';

interface Attempt {
  type: 'model_attempt';
  model: string;
  protocol: ProtocolFamily;
  events: ModelStreamEvent[];
}

/** 独立于生产追踪：压缩调用和流内错误不经 runtime 的 model_stream 广播。只录响应，不录请求。 */
export function recordModel(dir: string, id: string) {
  const path = safeTracePath(dir, id);
  assert.ok(!existsSync(path), 'Recording already exists');
  const writer = new TraceFileWriter(path);
  let incomplete = false;
  function wrap(adapter: ModelAdapter): ModelAdapter {
    return {
      protocol: adapter.protocol,
      defaultMaxTokens: adapter.defaultMaxTokens?.bind(adapter),
      async *stream(request) {
        assert.ok(!incomplete, 'Concurrent or incomplete recording');
        incomplete = true;
        const attempt: Attempt = {
          type: 'model_attempt',
          model: request.model,
          protocol: adapter.protocol,
          events: [],
        };
        for await (const event of adapter.stream(request)) {
          attempt.events.push(structuredClone(event));
          if (event.type === 'done' || event.type === 'error') {
            writer.append(JSON.stringify(attempt));
            incomplete = false;
            yield event;
            return;
          }
          yield event;
        }
        throw new Error('Model stream ended without a terminal event');
      },
    };
  }
  return {
    wrap,
    async flush() {
      await writer.flush();
      assert.ok(!incomplete, 'Incomplete recording');
    },
  };
}

/** 普通 JSONL 省略文本增量；用已提交的 assistant 内容恢复块顺序，不猜测未记录的失败响应。 */
function fromTrace(events: AgentEvent[]): Attempt[] {
  const attempts: Attempt[] = [];
  let done: Extract<ModelStreamEvent, { type: 'done' }> | undefined;
  for (const e of events) {
    if (e.type === 'model_call_finished' && (e.call.kind !== 'primary' || e.call.status !== 'completed')) {
      throw new Error('Use recordModel for failed calls or compaction');
    }
    if (e.type === 'model_stream' && e.event.type === 'done') {
      assert.ok(!done, 'Missing assistant commit');
      done = e.event;
    }
    if (e.type !== 'message_committed' || e.message.role !== 'assistant') {
      continue;
    }
    const { model, protocol, content } = e.message;
    assert.ok(done && model && protocol, 'Incomplete assistant trace');
    const stream: ModelStreamEvent[] = content.map((block) => {
      switch (block.type) {
        case 'text':
          return { type: 'text_delta', delta: block.text };
        case 'thinking':
          return { ...block, type: 'thinking_done' };
        case 'tool_call':
          return { ...block, type: 'tool_call_done' };
        default:
          throw new Error(`Unsupported assistant block: ${block.type}`);
      }
    });
    attempts.push({ type: 'model_attempt', model, protocol, events: [...stream, done] });
    done = undefined;
  }
  assert.ok(!done, 'Missing assistant commit');
  return attempts;
}

/** 一个夹具对应一条串行调用序列；主备适配器共享游标。不能用只读取尾部的 HTTP 追踪接口。 */
export function replayModel(dir: string, id: string) {
  const rows: (Attempt | AgentEvent)[] = readFileSync(safeTracePath(dir, id), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const attempts = rows.every((row) => row.type === 'model_attempt')
    ? rows
    : fromTrace(
        rows.map((row) => {
          assert.notEqual(row.type, 'model_attempt', 'Mixed trace formats');
          return row as AgentEvent;
        })
      );
  assert.ok(attempts.length, 'Empty replay');
  for (const { events } of attempts) {
    const terminal = events.findIndex((e) => e.type === 'done' || e.type === 'error');
    assert.ok(terminal >= 0 && terminal === events.length - 1, 'Incomplete or invalid replay attempt');
  }
  let index = 0,
    consumed = 0;
  function adapter(protocol: ProtocolFamily): ModelAdapter {
    return {
      protocol,
      async *stream(request) {
        const attempt = attempts[index++];
        assert.ok(attempt, `Unexpected model call #${index}`);
        assert.equal(attempt.model, request.model);
        assert.equal(attempt.protocol, protocol);
        for (const event of attempt.events) {
          request.signal?.throwIfAborted();
          if (event.type === 'done' || event.type === 'error') {
            consumed++;
          }
          yield structuredClone(event);
        }
      },
    };
  }
  return {
    adapter,
    assertConsumed() {
      assert.equal(index, attempts.length, 'Replay call count');
      assert.equal(consumed, attempts.length, 'Replay terminal events');
    },
  };
}

interface Expectations {
  tools?: string[];
  forbidden?: string[];
  maxSteps?: number;
  maxTokens?: number;
  retained?: string[];
  fallbacks?: string[];
  loopStop?: boolean;
}

/** 只对本次重跑产生的事件做断言，不将录制时的成功结果当作评测结果。 */
export function evaluate(events: readonly AgentEvent[], expected: Expectations) {
  const tools = events.filter((e) => e.type === 'tool_started').map((e) => e.toolName);
  if (expected.tools) {
    assert.deepEqual(tools, expected.tools, 'Tool order');
  }
  for (const e of events) {
    const name =
      e.type === 'model_stream' && e.event.type === 'tool_call_done'
        ? e.event.name
        : e.type === 'tool_started'
          ? e.toolName
          : undefined;
    if (name) {
      assert.ok(!expected.forbidden?.includes(name), `Forbidden tool: ${name}`);
    }
  }
  const steps = events.filter((e) => e.type === 'turn_started').length;
  if (expected.maxSteps !== undefined) {
    assert.ok(steps <= expected.maxSteps, `Step budget exceeded: ${steps}`);
  }
  if (expected.maxTokens !== undefined) {
    const calls = events.filter((e) => e.type === 'model_call_finished');
    assert.ok(calls.length, 'Missing model usage');
    let total = 0;
    for (const { call } of calls) {
      assert.ok(call.usage && call.usageComplete !== false, 'Incomplete model usage');
      total += usageTokens(call.usage);
    }
    assert.ok(total <= expected.maxTokens, `Token budget exceeded: ${total}`);
  }
  if (expected.fallbacks) {
    assert.deepEqual(
      events.filter((e) => e.type === 'model_fallback').map((e) => `${e.fromModel}->${e.toModel}`),
      expected.fallbacks,
      'Fallback routes'
    );
  }
  if (expected.loopStop !== undefined) {
    assert.equal(
      events.some((e) => e.type === 'run_error' && ['LOOP_DETECTED', 'CONSECUTIVE_TOOL_ERRORS'].includes(e.error.code)),
      expected.loopStop,
      'Loop detector'
    );
  }
  for (const term of expected.retained ?? []) {
    const compactions = events.filter((e) => e.type === 'compaction_finished');
    assert.ok(
      compactions.length && compactions.every((e) => e.result.summary.includes(term)),
      `Missing constraint: ${term}`
    );
  }
}
