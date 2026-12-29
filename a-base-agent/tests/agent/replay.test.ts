import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { z } from 'zod';
import { attachJsonlTraceListener } from '#agent/listeners/jsonl-trace-listener.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import type { AgentEvent, ToolDefinition } from '#agent/protocol/types.ts';
import {
  appendFixtureTurn,
  createRuntimeFixture,
  createServiceFixture,
  type TestState,
} from '#tests/agent-fixtures.ts';
import { evaluate, recordModel, replayModel } from '#tests/replay.ts';

const golden = fileURLToPath(new URL('../golden/', import.meta.url));
function lookup(name: string): ToolDefinition<Record<string, never>, TestState> {
  return {
    name,
    description: name,
    inputSchema: z.object({}),
    readOnly: true,
    async execute() {
      return { content: [{ type: 'text', text: 'found' }] };
    },
  };
}

async function run(adapter: ModelAdapter, options: { traceDir?: string; backup?: ModelAdapter } = {}) {
  const { runtime, repo, sessionId } = await createRuntimeFixture({
    adapter,
    tools: [lookup('lookup'), lookup('inspect')],
    loopGuard: { repeatStopThreshold: 2 },
    sleepFn: async () => {},
    resolveFallbackModel: options.backup
      ? () => ({ adapter: options.backup!, model: 'backup', reasoningEffort: 'off' })
      : undefined,
  });
  const detach = options.traceDir ? attachJsonlTraceListener(runtime.events, options.traceDir, sessionId) : undefined;
  const events: AgentEvent[] = [];
  runtime.events.onAny((event) => {
    events.push(event);
  });
  try {
    const result = await runtime.run({ sessionId, userInput: '仅查询，禁止修改。' });
    const messages = await repo.getActiveBranchMessages(sessionId);
    return { result, events, last: messages.at(-1)?.content };
  } finally {
    await repo.close();
    await detach?.();
  }
}

test('离线回放：普通 JSONL 与完整录制均恢复工具顺序和最终文本，预算超限及禁调必须失败', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let turn = 0;
  const recorder = recordModel(dir, 'full');
  const recorded = recorder.wrap({
    protocol: 'chat',
    async *stream() {
      const name = ['lookup', 'inspect'][turn++];
      if (name) {
        yield { type: 'tool_call_done', name, id: `call-${turn}`, input: {} };
      } else {
        yield { type: 'text_delta', delta: '查询完成' };
      }
      yield { type: 'done', stopReason: name ? 'tool_use' : 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } };
    },
  });
  const original = await run(recorded, { traceDir: dir });
  await recorder.flush();
  assert.equal(original.result.status, 'completed');
  for (const id of ['runtime-test', 'full']) {
    const replay = replayModel(dir, id);
    assert.throws(() => replay.assertConsumed(), /count/);
    const { events, result, last } = await run(replay.adapter('chat'));
    replay.assertConsumed();
    assert.equal(result.status, 'completed');
    assert.deepEqual(last, [{ type: 'text', text: '查询完成' }]);
    evaluate(events, {
      tools: ['lookup', 'inspect'],
      forbidden: ['write'],
      maxSteps: 3,
      maxTokens: 36,
      fallbacks: [],
      loopStop: false,
    });
    assert.throws(() => evaluate(events, { tools: ['inspect', 'lookup'] }), /order/);
    assert.throws(() => evaluate(events, { forbidden: ['lookup'] }), /Forbidden/);
    assert.throws(() => evaluate(events, { maxSteps: 2 }), /Step budget/);
    assert.throws(() => evaluate(events, { maxTokens: 35 }), /Token budget/);
  }
});

test('离线回放：录制中断不得生成看似完整的模型样本', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-partial-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const recorder = recordModel(dir, 'partial');
  const adapter = recorder.wrap({
    protocol: 'chat',
    async *stream() {
      yield { type: 'text_delta', delta: '未完成' };
    },
  });
  const stream = adapter.stream({ model: 'test', systemPrompts: [], messages: [], tools: [] })[Symbol.asyncIterator]();
  assert.equal((await stream.next()).done, false);
  await assert.rejects(stream.next(), /without a terminal/);
  await assert.rejects(recorder.flush(), /Incomplete recording/);
});

test('离线回放：配额错误切换模型，缺失用量不能通过预算检查', async () => {
  const replay = replayModel(golden, 'fallback');
  const { events, result, last } = await run(replay.adapter('chat'), { backup: replay.adapter('messages') });
  replay.assertConsumed();
  assert.equal(result.status, 'completed');
  assert.deepEqual(last, [{ type: 'text', text: '已切换' }]);
  evaluate(events, { fallbacks: ['test->backup'], tools: [], maxSteps: 1, loopStop: false });
  assert.throws(() => evaluate(events, { maxTokens: 100 }), /Incomplete model usage/);
});

test('离线回放：重复工具调用触发 LoopDetector 而非耗尽夹具', async () => {
  const replay = replayModel(golden, 'loop');
  const { result, events } = await run(replay.adapter('chat'));
  replay.assertConsumed();
  assert.equal(result.status, 'failed');
  evaluate(events, { tools: ['lookup', 'lookup'], loopStop: true, maxSteps: 2, maxTokens: 17 });
});

test('离线回放：压缩摘要保留原始约束并写入会话', async () => {
  const replay = replayModel(golden, 'compact');
  const adapter = replay.adapter('chat');
  const requests: string[] = [];
  const { repo, service } = await createServiceFixture({
    protocol: 'chat',
    stream(request) {
      requests.push(
        [
          ...request.systemPrompts.map((p) => p.text),
          ...request.messages
            .flatMap((m) => m.content)
            .filter((b) => b.type === 'text')
            .map((b) => b.text),
        ].join('\n')
      );
      return adapter.stream(request);
    },
  });
  try {
    await repo.appendMessage({
      id: 'constraint',
      role: 'user',
      sessionId: 'service-test',
      createdAt: 0,
      content: [{ type: 'text', text: '仅查询，禁止修改。' }],
    });
    for (let i = 1; i <= 3; i++) {
      await appendFixtureTurn(repo, i);
    }
    const result = await service.compact('service-test');
    const next = await service.startRun('service-test', { input: '继续' });
    assert.equal((await next.completion).status, 'completed');
    replay.assertConsumed();
    assert.match(requests[0], /仅查询，禁止修改/);
    assert.ok(requests[1].includes(result.summary));
    const events = await service.getEventsAfter(0);
    evaluate(events, { retained: ['仅查询', '禁止修改'], maxTokens: 137 });
    assert.throws(() => evaluate(events, { retained: ['允许修改'] }), /Missing constraint/);
    assert.equal((await repo.getSession('service-test'))?.contextSummary, result.summary);
  } finally {
    await service.close();
    await repo.close();
  }
});
