import assert from 'node:assert/strict';
import test from 'node:test';
import { TypedEventBus } from '#agent/core/event-bus.ts';
import type { AgentEvent, AgentEventEnvelope } from '#agent/protocol/types.ts';
import { createGate, type TestState } from '#tests/agent-fixtures.ts';

test('Host event sinks clone, batch and serialize durable observations while skipping stream deltas', async () => {
  const { attachAgentEventSink } = await import('#agent/listeners/event-sink.ts');
  const bus = new TypedEventBus<AgentEventEnvelope<TestState>>();
  const release = createGate();
  const entered = createGate();
  const batches: string[][] = [];
  let active = 0;
  const handle = attachAgentEventSink(bus, {
    async writeBatch(events) {
      assert.equal(++active, 1);
      if (!batches.length) {
        entered.resolve();
        await release.promise;
      }
      batches.push(events.map((event) => event.eventId));
      active--;
    },
  });
  const event = (id: string): AgentEventEnvelope<TestState> => ({
    type: 'run_started',
    sessionId: 's',
    runId: 'r',
    timestamp: 1,
    eventId: id,
    cursor: 1,
  });
  const first = event('first');
  bus.emit(first);
  first.eventId = 'mutated';
  bus.emit(event('second'));
  bus.emit({
    type: 'model_stream',
    runId: 'r',
    turnIndex: 0,
    event: { type: 'text_delta', delta: 'x' },
    sessionId: 's',
    eventId: 'delta',
    timestamp: 1,
    cursor: null,
  });
  await entered.promise;
  bus.emit(event('third'));
  handle.unsubscribe();
  release.resolve();
  await handle.flush();
  bus.emit(event('detached'));
  assert.deepEqual(batches, [['first', 'second'], ['third']]);
});

test('Host sink write, overflow and clone failures remain observable without losing accepted events', async (t) => {
  const { attachAgentEventSink } = await import('#agent/listeners/event-sink.ts');
  t.mock.method(console, 'error', () => {});
  for (const failure of ['write', 'overflow', 'clone'] as const) {
    const bus = new TypedEventBus<AgentEventEnvelope<TestState>>();
    const errors: Error[] = [];
    const ids: string[] = [];
    const release = createGate();
    const handle = attachAgentEventSink(
      bus,
      {
        async writeBatch(events) {
          await release.promise;
          if (failure === 'write') {
            throw new Error('Host unavailable');
          }
          ids.push(...events.map((event) => event.eventId));
        },
      },
      { maxBufferedEvents: failure === 'clone' ? 1 : 2, onError: (error) => errors.push(error) }
    );
    const event = (id: string): AgentEventEnvelope<TestState> => ({
      type: 'run_started',
      sessionId: 's',
      runId: 'r',
      timestamp: 1,
      eventId: id,
      cursor: 1,
    });
    if (failure === 'clone') {
      bus.emit(Object.assign(event('bad'), { uncloneable: () => {} }));
    }
    for (let i = 0; i < (failure === 'overflow' ? 3 : 1); i++) {
      bus.emit(event(String(i)));
    }
    handle.unsubscribe();
    release.resolve();
    await assert.rejects(
      handle.flush(),
      failure === 'write' ? /Host unavailable/ : failure === 'clone' ? /clone/i : /buffer limit exceeded/
    );
    assert.equal(errors.length, 1);
    assert.deepEqual(ids, failure === 'write' ? [] : failure === 'overflow' ? ['0', '1'] : ['0']);
  }
});

test('JSONL tail reads bound large files and preserve complete UTF-8 lines', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { readSessionJsonlTraces, safeTracePath } = await import('#agent/storage/trace-store.ts');
  const dir = mkdtempSync(join(tmpdir(), 'bounded-trace-'));
  try {
    const last = JSON.stringify({ text: '压缩完成，保留最近一轮', cursor: 5 });
    writeFileSync(safeTracePath(dir, 'large'), '超长旧事件'.repeat(150000) + '\n' + last + '\n', 'utf8');
    assert.deepEqual(readSessionJsonlTraces(dir, 'large', 1), [last]);
    writeFileSync(safeTracePath(dir, 'single'), 'A'.repeat(600000), 'utf8');
    assert.deepEqual(readSessionJsonlTraces(dir, 'single'), []);
    assert.deepEqual(readSessionJsonlTraces(dir, 'missing'), []);
    assert.throws(() => readSessionJsonlTraces(dir, 'large', 1001), /limit/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EventBus isolates listener errors and preserves reentrant event order', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const failure = new Error('Broken async listener');
  const bus = new TypedEventBus<AgentEvent<TestState>>();
  const order: string[] = [];
  bus.on('run_started', () => {
    throw new Error('Broken listener');
  });
  bus.on('run_started', async () => {
    throw failure;
  });
  bus.on('run_started', (event) =>
    bus.emit({
      type: 'run_finished',
      runId: event.runId,
      status: 'completed',
      totalUsage: { inputTokens: 0, outputTokens: 0 },
    })
  );
  bus.onAny((event) => {
    order.push(event.type);
  });
  bus.emit({ type: 'run_started', sessionId: 's', runId: 'r', timestamp: 1 });
  assert.deepEqual(order, ['run_started', 'run_finished']);
  await Promise.resolve();
  assert.ok(log.mock.calls.some((call) => call.arguments.some((arg) => arg === failure)));
});

test('safeTracePath keeps JSONL trace files inside the trace directory for hostile session ids', async () => {
  const { safeTracePath } = await import('#agent/storage/trace-store.ts');
  const { dirname, basename } = await import('node:path');
  const traceDir = 'trace-root';
  for (const sessionId of ['../../etc/passwd', '..\\..\\win.ini', 'a/b/../c']) {
    const filePath = safeTracePath(traceDir, sessionId);
    assert.equal(dirname(filePath), traceDir);
    assert.match(basename(filePath), /^escaped\.[a-f0-9]{64}\.jsonl$/);
  }
  assert.equal(basename(safeTracePath(traceDir, 'normal-id_1')), 'normal-id_1.jsonl');
  const distinctIds = ['a/b', 'a_b', 'A_b', 'a\\b', '', 'con', 'CON', 'nul', 'escaped'];
  const paths = distinctIds.map((id) => safeTracePath(traceDir, id).toLowerCase());
  assert.equal(new Set(paths).size, distinctIds.length);
  assert.match(basename(safeTracePath(traceDir, 'con')), /^escaped\./);
});

test('@guardrail 重新打开文件数据库时，未收尾的运行记为中断，已完成的运行保持原终态', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { SqliteSessionRepository } = await import('#agent/storage/sqlite/repository.ts');
  const { AgentService } = await import('#agent/application/service/agent-service.ts');
  const dir = mkdtempSync(join(tmpdir(), 'interrupted-run-'));
  const file = join(dir, 'sessions.db');
  const first = new SqliteSessionRepository<TestState>(file);
  let runningId = '';
  let finishedId = '';
  try {
    await first.ensureSession('owned', { counter: 0 });
    runningId = await first.createRun('owned');
    await first.appendEvent('owned', runningId, {
      type: 'model_call_finished',
      sessionId: 'owned',
      call: {
        id: 'billed',
        sessionId: 'owned',
        runId: runningId,
        rootRunId: runningId,
        kind: 'primary',
        model: 'test',
        protocol: 'chat',
        status: 'completed',
        usage: { inputTokens: 9, outputTokens: 4 },
        estimatedInputTokens: 8,
        estimatedOutputTokens: 3,
        maxOutputTokens: 32,
        startedAt: 1,
        endedAt: 2,
      },
    });
    await first.appendMessage({
      id: 'pending',
      sessionId: 'owned',
      runId: runningId,
      role: 'assistant',
      createdAt: 1,
      modelOutcome: 'complete',
      content: ['first', 'second'].map((id) => ({ type: 'tool_call', id, name: 'save', input: {} })),
    });
    await first.ensureSession('finished', { counter: 0 });
    finishedId = await first.createRun('finished');
    await first.finishRun(finishedId, 'completed', { inputTokens: 2, outputTokens: 3 });
    await first.appendEvent('finished', finishedId, {
      type: 'run_finished',
      runId: finishedId,
      status: 'completed',
      totalUsage: { inputTokens: 2, outputTokens: 3 },
    });
    await first.ensureSession('recorded', { counter: 0 });
    const recordedId = await first.createRun('recorded');
    await first.appendMessage({
      id: 'call',
      sessionId: 'recorded',
      runId: recordedId,
      role: 'assistant',
      createdAt: 1,
      content: [{ type: 'tool_call', id: 'done', name: 'save', input: {} }],
    });
    await first.appendMessage({
      id: 'result',
      sessionId: 'recorded',
      runId: recordedId,
      role: 'tool',
      createdAt: 2,
      content: [
        {
          type: 'tool_result',
          toolCallId: 'done',
          toolName: 'save',
          isError: false,
          content: [{ type: 'text', text: 'ok' }],
        },
      ],
    });
    assert.throws(() => new SqliteSessionRepository(file), /locked|busy/i);
    assert.equal((await first.getRun(runningId))?.status, 'running');
  } finally {
    await first.close();
  }

  const reopened = new SqliteSessionRepository<TestState>(file);
  const service = new AgentService<TestState>({
    repo: reopened,
    createInitialState: () => ({ counter: 0 }),
    resolveModel: () => {
      throw new Error('本用例不发起模型请求');
    },
    runtime: { tools: [], buildSystemPrompts: () => [] },
  });
  try {
    assert.equal((await service.getRun(finishedId)).status, 'completed');
    assert.deepEqual(
      (await service.queryEvents({ runId: finishedId })).events.map((event) => event.type),
      ['run_finished']
    );
    assert.equal((await reopened.getSessionEvents('finished')).length, 1);
    const interrupted = await service.getRunState(runningId);
    assert.equal(interrupted.run.status, 'failed');
    assert.equal(interrupted.run.error?.code, 'RUN_INTERRUPTED');
    assert.equal(interrupted.run.error?.retryable, true);
    assert.equal(interrupted.run.totalUsage?.inputTokens, 9);
    assert.equal(interrupted.run.totalUsage?.outputTokens, 4);
    assert.equal(interrupted.pendingApproval, null);
    assert.equal((await service.getSnapshot('owned')).activeRunId, null);
    const repaired = (await reopened.getActiveBranchMessages('owned')).at(-1)!;
    assert.equal(repaired.parentId, 'pending');
    assert.equal(repaired.id, interrupted.run.leafMessageId);
    assert.deepEqual(
      repaired.content.map((block) => block.type === 'tool_result' && [block.toolCallId, block.isError]),
      [
        ['first', true],
        ['second', true],
      ]
    );
    assert.deepEqual(
      (await reopened.getActiveBranchMessages('recorded')).map((msg) => msg.id),
      ['call', 'result']
    );
    assert.deepEqual(
      (await service.queryEvents({ runId: runningId })).events.map((event) => event.type),
      ['model_call_finished', 'message_committed', 'run_error', 'run_finished']
    );
    assert.equal((await service.getRun(runningId)).status, 'failed');
  } finally {
    await service.close();
    await reopened.close();
    try {
      const again = new SqliteSessionRepository(file);
      try {
        assert.equal((await again.getActiveBranchMessages('owned')).length, 2);
        assert.equal((await again.getSessionEvents('owned')).length, 4);
        assert.equal((await again.getEventsAfter(0, 100, { runId: finishedId })).length, 1);
      } finally {
        await again.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
