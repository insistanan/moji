import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import { AgentService } from '#agent/application/service/agent-service.ts';
import { AgentServiceError } from '#agent/application/service/service-error.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import type { InternalMessage, ModelRequest, ModelStreamEvent, ModelCallRecord } from '#agent/protocol/types.ts';
import { createGate, createServiceFixture, appendFixtureTurn, type TestState } from '#tests/agent-fixtures.ts';

test('Summary output has its own cap; shadow cache reuse does not charge again and changed policy expires it', async () => {
  const { CompactionSummaries } = await import('#agent/application/compaction/compaction-summaries.ts');
  const { prepareCompaction } = await import('#agent/runtime/context/compaction.ts');
  const { estimateModelRequestTokens } = await import('#agent/runtime/context/context-window.ts');
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('service-test', { counter: 0 });
  await appendFixtureTurn(repo, 1);
  await appendFixtureTurn(repo, 2);
  const plan = prepareCompaction(await repo.getActiveBranchMessages('service-test'))!;
  let calls = 0;
  const records: ModelCallRecord[] = [];
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      calls++;
      assert.ok(request.maxTokens! > 1500);
      assert.ok(request.maxTokens! <= 6000);
      assert.ok(request.maxTokens! + estimateModelRequestTokens(request) <= 10000);
      yield { type: 'text_delta', delta: 'Valid summary' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 500, outputTokens: 20 } };
    },
  };
  const target = {
    adapter,
    model: 'summary-model',
    reasoningEffort: 'off' as const,
    contextWindow: 10000,
    maxOutputTokens: 6000,
  };
  const summaries = new CompactionSummaries();
  const options = {
    policy: { summaryMaxTokens: 6000 },
    onCall: (call: ModelCallRecord) => {
      records.push(call);
    },
  };
  try {
    await new Promise<void>((resolve) =>
      summaries.schedule('service-test', plan.untilMessageId, plan, target, resolve, options)
    );
    assert.equal(
      (await summaries.resolve('service-test', plan, target, new AbortController().signal, options)).usedShadowCache,
      true
    );
    assert.equal(calls, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, 'shadow_compaction');
    assert.equal(
      (
        await summaries.resolve('service-test', plan, target, new AbortController().signal, {
          ...options,
          policy: { summaryMaxTokens: 5000 },
        })
      ).usedShadowCache,
      false
    );
    assert.equal(calls, 2);
    assert.equal(records[1].kind, 'compaction');
  } finally {
    await summaries.close();
    await repo.close();
  }
});

test('Summary output defaults to 16k when the policy does not cap it', async () => {
  const { CompactionSummaries } = await import('#agent/application/compaction/compaction-summaries.ts');
  const { prepareCompaction } = await import('#agent/runtime/context/compaction.ts');
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('service-test', { counter: 0 });
  const messages: InternalMessage[] = [
    {
      id: 'user-1',
      parentId: null,
      sessionId: 'service-test',
      role: 'user',
      content: [{ type: 'text', text: 'task' }],
      createdAt: 1,
    },
    {
      id: 'assistant-1',
      parentId: 'user-1',
      sessionId: 'service-test',
      role: 'assistant',
      content: [{ type: 'text', text: 'detail '.repeat(20000) }],
      createdAt: 2,
    },
    {
      id: 'user-2',
      parentId: 'assistant-1',
      sessionId: 'service-test',
      role: 'user',
      content: [{ type: 'text', text: 'follow up' }],
      createdAt: 3,
    },
    {
      id: 'assistant-2',
      parentId: 'user-2',
      sessionId: 'service-test',
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      createdAt: 4,
    },
  ];
  const plan = prepareCompaction(messages, null, null, { keepTailTokens: 0 })!;
  let seen: number | undefined;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      seen = request.maxTokens;
      yield { type: 'text_delta', delta: 'Summary' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5 } };
    },
  };
  const summaries = new CompactionSummaries();
  try {
    await summaries.resolve(
      'service-test',
      plan,
      { adapter, model: 'summary-model', reasoningEffort: 'off', contextWindow: 1_000_000 },
      new AbortController().signal,
      {}
    );
    assert.equal(seen, 16_384);
  } finally {
    await summaries.close();
    await repo.close();
  }
});

test('Summary truncation discards the draft and expands once within both output and cumulative limits', async () => {
  const { CompactionSummaries } = await import('#agent/application/compaction/compaction-summaries.ts');
  const { prepareCompaction } = await import('#agent/runtime/context/compaction.ts');
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  const summaries = new CompactionSummaries();
  const calls: ModelCallRecord[] = [];
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream() {
      const first = calls.length === 0;
      yield { type: 'text_delta', delta: first ? 'discard' : 'complete' };
      yield {
        type: 'done',
        stopReason: first ? 'max_tokens' : 'end_turn',
        usage: { inputTokens: 300, outputTokens: first ? 4096 : 10 },
      };
    },
  };
  const target = { adapter, model: 'summary', reasoningEffort: 'off' as const, contextWindow: 64000 };
  try {
    await repo.ensureSession('service-test', { counter: 0 });
    await appendFixtureTurn(repo, 1);
    await appendFixtureTurn(repo, 2);
    const plan = prepareCompaction(await repo.getActiveBranchMessages('service-test'))!;
    const resolve = (remainingTokens: number, maxOutputTokens: number) =>
      summaries.resolve('service-test', plan, { ...target, maxOutputTokens }, new AbortController().signal, {
        remainingTokens,
        onCall: (call) => {
          calls.push(call);
        },
      });
    const result = await resolve(32000, 16000);
    assert.equal(result.summary, 'complete');
    assert.deepEqual(
      calls.map((c) => [c.status, c.maxOutputTokens]),
      [
        ['failed', 4096],
        ['completed', 8192],
      ]
    );
    assert.equal(result.usage.outputTokens, 4106);
    calls.length = 0;
    await assert.rejects(resolve(32000, 4096), /max_tokens/);
    assert.equal(calls.length, 1);
    calls.length = 0;
    await assert.rejects(resolve(7800, 16000), /max_tokens|累计预算/);
    assert.equal(calls.length, 1);
  } finally {
    await summaries.close();
    await repo.close();
  }
});

test('Summary overflow retries a smaller transcript once and accounts for both attempts', async () => {
  const { CompactionSummaries } = await import('#agent/application/compaction/compaction-summaries.ts');
  const { prepareCompaction } = await import('#agent/runtime/context/compaction.ts');
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('service-test', { counter: 0 });
  await appendFixtureTurn(repo, 1);
  await appendFixtureTurn(repo, 2);
  const history = await repo.getActiveBranchMessages('service-test');
  const large: InternalMessage = {
    id: 'large',
    parentId: 'assistant-1',
    sessionId: 'service-test',
    role: 'assistant',
    createdAt: 3,
    content: [{ type: 'text', text: 'Older details '.repeat(1000) }],
  };
  const plan = prepareCompaction([...history.slice(0, 2), large, ...history.slice(2)], null, null, {
    keepTailTokens: 0,
  })!;
  let calls = 0;
  const records: ModelCallRecord[] = [];
  const lengths: number[] = [];
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      lengths.push(JSON.stringify(request.messages).length);
      if (++calls === 1) {
        yield { type: 'usage', usage: { inputTokens: 200, outputTokens: 0 } };
        yield { type: 'error', error: { code: 'prompt_too_long', message: 'Prompt is too long', retryable: false } };
      } else {
        yield { type: 'text_delta', delta: 'Summary text' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 300, outputTokens: 20 } };
      }
    },
  };
  const summaries = new CompactionSummaries();
  try {
    const result = await summaries.resolve(
      'service-test',
      plan,
      { adapter, model: 'test', reasoningEffort: 'off' },
      new AbortController().signal,
      {
        onCall: (call) => {
          records.push(call);
        },
      }
    );
    assert.equal(result.summary, 'Summary text');
    assert.equal(calls, 2);
    assert.ok(lengths[1] < lengths[0]);
    assert.equal(result.usage.inputTokens, 500);
    assert.deepEqual(
      records.map((call) => call.status),
      ['failed', 'completed']
    );
  } finally {
    await summaries.close();
    await repo.close();
  }
});

test('Mid-run compaction preserves the run lock, rebuilds history, and supports cancellation and failure', {
  timeout: 5000,
}, async () => {
  const { estimateModelRequestTokens } = await import('#agent/runtime/context/context-window.ts');
  for (const outcome of ['success', 'cancel', 'failure', 'timeout'] as const) {
    const repo = new SqliteSessionRepository<TestState>(':memory:');
    await repo.ensureSession('mid-compact', { counter: 0 });
    for (let turn = 0; turn < 2; turn++) {
      for (const role of ['user', 'assistant'] as const) {
        await repo.appendMessage({
          id: `${role}-${turn}`,
          sessionId: 'mid-compact',
          role,
          createdAt: turn,
          content: [{ type: 'text', text: 'A'.repeat(900) }],
        });
      }
    }
    const entered = createGate();
    const release = createGate();
    let inferenceCalls = 0;
    const adapter: ModelAdapter = {
      protocol: 'chat',
      async *stream(request) {
        if (request.systemPrompts.some((prompt) => prompt.text.includes('## 目标'))) {
          assert.ok(request.maxTokens! > 600);
          assert.ok(request.maxTokens! + estimateModelRequestTokens(request) <= 4000);
          assert.ok(estimateModelRequestTokens(request) <= 3400);
          entered.resolve();
          if (outcome === 'cancel' || outcome === 'timeout') {
            await new Promise<void>((_resolve, reject) => {
              request.signal!.addEventListener('abort', () => reject(request.signal!.reason), { once: true });
            });
          } else {
            await release.promise;
          }
          if (outcome === 'failure') {
            yield { type: 'error', error: { code: 'SUMMARY_FAILED', message: 'Summary failed', retryable: false } };
          } else {
            yield { type: 'text_delta', delta: 'Earlier work summarized' };
            yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 10 } };
          }
          return;
        }
        assert.ok(estimateModelRequestTokens(request) <= 3400);
        if (++inferenceCalls === 1) {
          yield { type: 'tool_call_done', id: 'large-result', name: 'lookup', input: {} };
          yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1300, outputTokens: 5 } };
        } else {
          assert.equal(
            request.messages.some((message) => message.id === 'user-0'),
            false
          );
          assert.ok(request.systemPrompts.some((prompt) => prompt.text.includes('Earlier work summarized')));
          assert.deepEqual(
            request.messages.map((message) => message.role),
            ['user', 'assistant', 'tool']
          );
          yield { type: 'text_delta', delta: 'Completed research' };
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } };
        }
      },
    };
    const service = new AgentService({
      repo,
      createInitialState: () => ({ counter: 0 }),
      autoCompact: { enabled: true },
      resolveModel: () => ({ adapter, model: 'test', reasoningEffort: 'off', contextWindow: 4000 }),
      runtime: {
        maxRunDurationMs: outcome === 'timeout' ? 50 : undefined,
        buildSystemPrompts: () => [{ text: 'Research' }],
        tools: [
          {
            name: 'lookup',
            description: 'Read data',
            inputSchema: z.object({}),
            readOnly: true,
            concurrencySafe: true,
            async execute() {
              return { content: [{ type: 'text', text: 'B'.repeat(7500) }] };
            },
          },
        ],
      },
    });
    const conflict = (error: unknown) => error instanceof AgentServiceError && error.status === 409;
    const finishedOperations: Array<string | null> = [];
    service.events.on('compaction_finished', async () => {
      finishedOperations.push((await service.getSnapshot('mid-compact')).activeOperation);
    });
    try {
      const started = await service.startRun('mid-compact', { input: 'Fetch data' });
      await entered.promise;
      assert.equal((await service.getSnapshot('mid-compact')).activeOperation, 'compact');
      assert.equal((await service.getSnapshot('mid-compact')).activeRunId, started.runId);
      await assert.rejects(async () => await service.startRun('mid-compact', { input: 'Concurrent' }), conflict);
      await assert.rejects(async () => await service.switchBranch('mid-compact', null), conflict);
      await assert.rejects(service.compact('mid-compact'), conflict);
      if (outcome === 'cancel') {
        await service.abortRun(started.runId);
      } else if (outcome !== 'timeout') {
        release.resolve();
      }
      assert.equal(
        (await started.completion).status,
        outcome === 'success' ? 'completed' : outcome === 'cancel' ? 'cancelled' : 'failed'
      );
      assert.equal(inferenceCalls, outcome === 'success' ? 2 : 1);
      assert.deepEqual(finishedOperations, outcome === 'success' ? ['run'] : []);
      assert.equal((await service.getSnapshot('mid-compact')).activeOperation, null);
      if (outcome === 'timeout') {
        assert.equal((await repo.getRuns('mid-compact'))[0]?.error?.code, 'RUN_TIMEOUT');
      }
      if (outcome !== 'success') {
        assert.equal((await repo.getSession('mid-compact'))?.contextSummary, null);
      }
    } finally {
      release.resolve();
      await service.close();
      await repo.close();
    }
  }
});

test('Cancelling a wait for a shadow summary does not wait for that independent request to finish', {
  timeout: 2000,
}, async () => {
  const { CompactionSummaries } = await import('#agent/application/compaction/compaction-summaries.ts');
  const { prepareCompaction } = await import('#agent/runtime/context/compaction.ts');
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('service-test', { counter: 0 });
  await appendFixtureTurn(repo, 1);
  await appendFixtureTurn(repo, 2);
  const plan = prepareCompaction(await repo.getActiveBranchMessages('service-test'), null, null, {
    contextWindow: 4000,
  })!;
  const entered = createGate();
  const release = createGate();
  const summaries = new CompactionSummaries();
  const target = {
    model: 'test',
    reasoningEffort: 'off' as const,
    contextWindow: 4000,
    adapter: {
      protocol: 'chat' as const,
      async *stream() {
        entered.resolve();
        await release.promise;
        yield { type: 'text_delta' as const, delta: 'Summary' };
        yield { type: 'done' as const, stopReason: 'end_turn' as const, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    },
  };
  try {
    summaries.schedule('service-test', (await repo.getSession('service-test'))!.activeLeafId, plan, target, () => {});
    await entered.promise;
    const controller = new AbortController();
    const waiting = summaries.resolve('service-test', plan, target, controller.signal);
    controller.abort(new Error('Stop waiting'));
    await assert.rejects(waiting, /Stop waiting/);
  } finally {
    release.resolve();
    await summaries.close();
    await repo.close();
  }
});

test('AgentService holds compaction mutex and avoids repeating already summarized history', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const transcripts: string[] = [];
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      const block = request.messages[0].content[0];
      assert.equal(block.type, 'text');
      transcripts.push(block.type === 'text' ? block.text : '');
      await gate;
      yield { type: 'text_delta', delta: 'Earlier summary' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const { repo, service } = await createServiceFixture(adapter);
  for (let turn = 1; turn <= 3; turn++) {
    await appendFixtureTurn(repo, turn);
  }
  // 判断错误是否为 409 Conflict（会话正在运行或压缩），用于断言会话互斥守卫。
  const conflict = (error: unknown) => error instanceof AgentServiceError && error.status === 409;
  try {
    const first = service.compact('service-test');
    assert.equal((await service.getSnapshot('service-test')).activeOperation, 'compact');
    await assert.rejects(async () => await service.startRun('service-test', { input: 'Concurrent run' }), conflict);
    await assert.rejects(async () => await service.switchBranch('service-test', null), conflict);
    await assert.rejects(async () => await service.deleteSession('service-test'), conflict);
    await assert.rejects(
      async () => await service.updateSession('service-test', { title: 'Concurrent rename' }),
      conflict
    );
    await assert.rejects(service.compact('service-test'), conflict);
    release();
    const firstResult = await first;
    assert.equal(firstResult.untilMessageId, 'assistant-2');
    assert.equal(firstResult.compactedCount, 4);
    await appendFixtureTurn(repo, 4);
    const second = await service.compact('service-test');
    assert.equal(second.compactedCount, 2);
    assert.ok(transcripts[1].includes('Earlier summary'));
    assert.ok(transcripts[1].includes('user turn 3'));
    assert.equal(transcripts[1].includes('user turn 1'), false);
    assert.equal((await service.getSnapshot('service-test')).activeOperation, null);
    assert.equal((await service.getEventsAfter(0)).filter((event) => event.type === 'compaction_finished').length, 2);
  } finally {
    release();
    await service.close();
    await repo.close();
  }
});

test('Failed, truncated and cancelled summaries release the mutex without saving a checkpoint', {
  timeout: 3000,
}, async () => {
  const scenarios = [
    { outcome: 'failed', error: /Summary request failed/ },
    { outcome: 'incomplete', error: /未完整结束/ },
    { outcome: 'truncated', error: /max_tokens/ },
    { outcome: 'partial-error', error: /503/ },
    {
      outcome: 'closed',
      error: (error: unknown) => error instanceof AgentServiceError && error.code === 'COMPACTION_CANCELLED',
    },
  ];
  for (const { outcome, error } of scenarios) {
    const entered = createGate();
    let calls = 0;
    const adapter: ModelAdapter = {
      protocol: 'chat',
      async *stream(request) {
        calls++;
        if (outcome === 'closed') {
          await new Promise<void>((_resolve, reject) => {
            request.signal!.addEventListener('abort', () => reject(new Error('Request aborted')), { once: true });
            entered.resolve();
          });
          assert.fail('Aborted stream must not resume');
        }
        if (outcome === 'failed') {
          yield { type: 'error', error: { code: 'TEST_FAILURE', message: 'Summary request failed', retryable: false } };
        } else {
          yield { type: 'text_delta', delta: 'Unusable summary' };
          if (outcome === 'truncated') {
            yield { type: 'done', stopReason: 'max_tokens', usage: { inputTokens: 300, outputTokens: 20 } };
          }
          if (outcome === 'partial-error') {
            yield { type: 'error', error: { code: '503', message: '503 server unavailable', retryable: true } };
          }
        }
      },
    };
    const { repo, service } = await createServiceFixture(adapter);
    await appendFixtureTurn(repo, 1);
    await appendFixtureTurn(repo, 2);
    try {
      const rejected = assert.rejects(service.compact('service-test'), error);
      if (outcome === 'closed') {
        await entered.promise;
        await service.close();
      }
      await rejected;
      assert.equal(calls, outcome === 'truncated' ? 2 : 1, outcome);
      const snapshot = await service.getSnapshot('service-test');
      assert.equal(snapshot.session.contextSummary, null, outcome);
      assert.equal(snapshot.activeOperation, null, outcome);
      assert.ok(
        (await service.getEventsAfter(0)).some((event) => event.type === 'compaction_failed'),
        outcome
      );
      if (outcome !== 'closed') {
        await service.switchBranch('service-test', null);
      }
    } finally {
      await service.close();
      await repo.close();
    }
  }
});

test('压缩重试沿用计划边界，只有成功时交付一次完成事件且不等待后台抽取', { timeout: 5000 }, async () => {
  let fail = true;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream() {
      if (fail) {
        yield { type: 'error', error: { code: 'TEST_FAILURE', message: 'Summary request failed', retryable: false } };
        return;
      }
      yield { type: 'text_delta', delta: '已完成' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } };
    },
  };
  const phases: Array<[string, string | undefined]> = [];
  const { repo, service } = await createServiceFixture(adapter, 1000, [], {
    hooks: {
      onCompaction({ phase, untilMessageId }) {
        phases.push([phase, untilMessageId]);
      },
    },
  });
  const release = createGate();
  const boundaries: string[] = [];
  const unsubscribe = service.events.on('compaction_finished', async ({ result }) => {
    boundaries.push(result.untilMessageId);
    await release.promise;
  });
  try {
    await appendFixtureTurn(repo, 1);
    await appendFixtureTurn(repo, 2);
    const before = (await service.getSessionState('service-test')).activeBranch;
    await assert.rejects(service.compact('service-test'), /Summary request failed/);
    assert.deepEqual(boundaries, []);
    fail = false;
    const result = await service.compact('service-test');
    assert.equal(result.untilMessageId, 'assistant-1');
    assert.deepEqual(phases, [
      ['started', result.untilMessageId],
      ['failed', undefined],
      ['started', result.untilMessageId],
      ['finished', undefined],
    ]);
    assert.deepEqual((await service.getSessionState('service-test')).activeBranch, before);
    const page = await service.queryEvents({
      sessionId: 'service-test',
      types: ['compaction_started', 'compaction_failed', 'compaction_finished'],
    });
    assert.deepEqual(
      page.events.map((event) => event.type),
      ['compaction_started', 'compaction_failed', 'compaction_started', 'compaction_finished']
    );
    for (const event of page.events) {
      if (event.type === 'compaction_started') {
        assert.equal(event.untilMessageId, result.untilMessageId);
      } else if (event.type === 'compaction_finished') {
        assert.equal(event.result.untilMessageId, result.untilMessageId);
      }
    }
    const next = await service.startRun('service-test', { input: '继续' });
    assert.equal((await next.completion).status, 'completed');
    assert.deepEqual(boundaries, [result.untilMessageId]);
  } finally {
    release.resolve();
    unsubscribe();
    await service.close();
    await repo.close();
  }
});

test('AgentService compacts before inference at the model threshold and propagates preparation errors', async () => {
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('auto-compact', { counter: 0 });
  // 预置一轮较长消息，加上本次新运行组成 >= 2 个可压缩完整轮次并超过 threshold (1000 * 0.4 = 400 tokens)
  await repo.appendMessage({
    id: 'ac-u1',
    sessionId: 'auto-compact',
    role: 'user',
    content: [{ type: 'text', text: 'A'.repeat(900) }],
    createdAt: 1,
  });
  await repo.appendMessage({
    id: 'ac-a1',
    sessionId: 'auto-compact',
    role: 'assistant',
    content: [{ type: 'text', text: 'B'.repeat(900) }],
    createdAt: 2,
  });

  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request): AsyncIterable<ModelStreamEvent> {
      if (!request.systemPrompts.some((prompt) => prompt.text.includes('## 目标'))) {
        yield { type: 'text_delta', delta: 'First run answer' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 } };
      } else {
        yield { type: 'text_delta', delta: 'Auto compacted summary' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5 } };
      }
    },
  };

  const service = new AgentService({
    repo,
    createInitialState: () => ({ counter: 0 }),
    autoCompact: { enabled: true },
    resolveModel: () => ({
      adapter,
      model: 'compact-model',
      reasoningEffort: 'off',
      contextWindow: 1000,
      autoCompactThreshold: 0.4,
    }),
    runtime: { tools: [], buildSystemPrompts: () => [{ text: 'sys' }] },
  });

  try {
    const res = await (await service.startRun('auto-compact', { input: 'Trigger auto compact' })).completion;
    assert.equal(res.status, 'completed');
    const session = (await service.getSnapshot('auto-compact')).session;
    assert.equal(session.contextSummary, 'Auto compacted summary');
    assert.ok((await service.getEventsAfter(0)).some((e) => e.type === 'compaction_finished'));

    // 请求前压缩失败必须终止运行，不能静默丢历史继续。
    await repo.ensureSession('auto-compact-fail', { counter: 0 });
    await repo.appendMessage({
      id: 'acf-u1',
      sessionId: 'auto-compact-fail',
      role: 'user',
      content: [{ type: 'text', text: 'C'.repeat(900) }],
      createdAt: 1,
    });
    await repo.appendMessage({
      id: 'acf-a1',
      sessionId: 'auto-compact-fail',
      role: 'assistant',
      content: [{ type: 'text', text: 'D'.repeat(900) }],
      createdAt: 2,
    });
    let failTurn = 0;
    const failCompactAdapter: ModelAdapter = {
      protocol: 'chat',
      async *stream(request): AsyncIterable<ModelStreamEvent> {
        failTurn++;
        if (!request.systemPrompts.some((prompt) => prompt.text.includes('## 目标'))) {
          yield { type: 'text_delta', delta: 'Run succeeded' };
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } };
        } else {
          yield { type: 'error', error: { code: 'COMPACT_ERR', message: 'Upstream compact error', retryable: false } };
        }
      },
    };
    const failService = new AgentService({
      repo,
      createInitialState: () => ({ counter: 0 }),
      autoCompact: { enabled: true },
      resolveModel: () => ({
        adapter: failCompactAdapter,
        model: 'compact-model',
        reasoningEffort: 'off',
        contextWindow: 1000,
        autoCompactThreshold: 0.4,
      }),
      runtime: { tools: [], buildSystemPrompts: () => [{ text: 'sys' }] },
    });
    try {
      const failRunRes = await (await failService.startRun('auto-compact-fail', { input: 'Run with compact error' }))
        .completion;
      assert.equal(failRunRes.status, 'failed');
      assert.equal(failTurn, 1);
      assert.equal((await failService.getSnapshot('auto-compact-fail')).session.contextSummary, null);
      assert.ok((await failService.getEventsAfter(0)).some((e) => e.type === 'compaction_failed'));
    } finally {
      await failService.close();
    }
  } finally {
    await service.close();
    await repo.close();
  }
});

test('Compaction degrades transcripts in five levels while retaining complete recent turns', async () => {
  const { prepareCompaction } = await import('#agent/index.ts');

  const giantToolOutput = `HEAD_MARKER_${'x'.repeat(2100)}MIDDLE_NOISE_${'y'.repeat(6000)}TAIL_MARKER_${'z'.repeat(1800)}`;
  const messages: InternalMessage[] = [
    {
      id: 'u1',
      parentId: null,
      sessionId: 's',
      role: 'user',
      content: [{ type: 'text', text: 'USER_TURN_1_KEEP_INTACT' }],
      createdAt: 1,
    },
    {
      id: 'a1',
      parentId: 'u1',
      sessionId: 's',
      role: 'assistant',
      content: [{ type: 'tool_call', id: 'tc1', name: 'read_big', input: { path: 'big.log' } }],
      createdAt: 2,
    },
    {
      id: 't1',
      parentId: 'a1',
      sessionId: 's',
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          toolCallId: 'tc1',
          toolName: 'read_big',
          isError: false,
          content: [{ type: 'text', text: giantToolOutput }],
        },
      ],
      createdAt: 3,
    },
    {
      id: 'u2',
      parentId: 't1',
      sessionId: 's',
      role: 'user',
      content: [{ type: 'text', text: `USER_TURN_2_${'k'.repeat(240)}` }],
      createdAt: 4,
    },
    {
      id: 'a2',
      parentId: 'u2',
      sessionId: 's',
      role: 'assistant',
      content: [{ type: 'text', text: `ASSISTANT_PROSE_2_${'p'.repeat(450)}` }],
      createdAt: 5,
    },
    // Keep Tail 应同时保住 Turn 3 与 Turn 4（均在 tailBudget 内）
    {
      id: 'u3',
      parentId: 'a2',
      sessionId: 's',
      role: 'user',
      content: [{ type: 'text', text: 'RECENT_TURN_3' }],
      createdAt: 6,
    },
    {
      id: 'a3',
      parentId: 'u3',
      sessionId: 's',
      role: 'assistant',
      content: [{ type: 'text', text: 'RECENT_ANS_3' }],
      createdAt: 7,
    },
    {
      id: 'u4',
      parentId: 'a3',
      sessionId: 's',
      role: 'user',
      content: [{ type: 'text', text: 'RECENT_TURN_4' }],
      createdAt: 8,
    },
    {
      id: 'a4',
      parentId: 'u4',
      sessionId: 's',
      role: 'assistant',
      content: [{ type: 'text', text: 'RECENT_ANS_4' }],
      createdAt: 9,
    },
  ];

  // Keep Tail：budget=120 应保留 Turn 3+4 (4 条消息)，压缩 Turn 1+2 (5 条消息)
  const lv0 = prepareCompaction(messages, null, null, {
    keepTailTokens: 120,
    maxTranscriptTokens: 10_000,
    mode: 'auto',
  });
  assert.ok(lv0);
  assert.equal(lv0.transcriptLevel, 0);
  assert.equal(lv0.keptTailMessages.length, 4);
  assert.equal(lv0.untilMessageId, 'a2');
  assert.match(lv0.transcript, /MIDDLE_NOISE/);

  // auto 模式下若全部剩余历史都落在 Keep Tail 预算内，应返回 null 不盲目压缩
  assert.equal(prepareCompaction(messages, null, null, { keepTailTokens: 50_000, mode: 'auto' }), null);

  // Level 1: OUTPUTS_CLIPPED（中间截断工具输出，保留首尾 2000 字符）
  const lv1 = prepareCompaction(messages, null, null, { keepTailTokens: 120, maxTranscriptTokens: 2_500 });
  assert.ok(lv1);
  assert.equal(lv1.transcriptLevel, 1);
  assert.match(lv1.transcript, /HEAD_MARKER_/);
  assert.match(lv1.transcript, /TAIL_MARKER_/);
  assert.equal(lv1.transcript.includes('MIDDLE_NOISE'), false);

  // Level 2: OUTPUTS_REMOVED（保留工具调用参数，剥离工具返回体）
  const lv2 = prepareCompaction(messages, null, null, { keepTailTokens: 120, maxTranscriptTokens: 320 });
  assert.ok(lv2);
  assert.equal(lv2.transcriptLevel, 2);
  assert.match(lv2.transcript, /调用 read_big/);
  assert.match(lv2.transcript, /输出已省略/);
  assert.equal(lv2.transcript.includes('HEAD_MARKER_'), false);

  // Level 3: USER_ONLY（剥离助手文本与全部工具调用，只留用户指令）
  const lv3 = prepareCompaction(messages, null, null, { keepTailTokens: 120, maxTranscriptTokens: 130 });
  assert.ok(lv3);
  assert.equal(lv3.transcriptLevel, 3);
  assert.match(lv3.transcript, /USER_TURN_1_KEEP_INTACT/);
  assert.match(lv3.transcript, /USER_TURN_2_/);
  assert.equal(lv3.transcript.includes('ASSISTANT_PROSE_2_'), false);

  // Level 4: OMITTED（极端预算下按完整回合边界丢弃最早轮次）
  const lv4 = prepareCompaction(messages, null, null, { keepTailTokens: 120, maxTranscriptTokens: 90 });
  assert.ok(lv4);
  assert.equal(lv4.transcriptLevel, 4);
  assert.ok(lv4.droppedTurnsCount >= 1);
  assert.equal(lv4.transcript.includes('USER_TURN_1_KEEP_INTACT'), false);
  assert.match(lv4.transcript, /USER_TURN_2_/);
});

test('dual-watermark shadow precompute caches without lock, instant-hits on compact, and invalidates on branch switch', async () => {
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('shadow-s1', { counter: 0 });
  // 预置 2 轮长消息（总计约 680 tokens）：contextWindow=1000, precomputeRatio=0.6 (600 tokens), formal=0.95 (950 tokens)
  await repo.appendMessage({
    id: 'sh-u1',
    sessionId: 'shadow-s1',
    role: 'user',
    content: [{ type: 'text', text: `U1_${'A'.repeat(900)}` }],
    createdAt: 1,
  });
  await repo.appendMessage({
    id: 'sh-a1',
    sessionId: 'shadow-s1',
    role: 'assistant',
    content: [{ type: 'text', text: `A1_${'B'.repeat(900)}` }],
    createdAt: 2,
  });

  let modelCalls = 0;
  let capturedCompactSystemPrompt = '';
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(req): AsyncIterable<ModelStreamEvent> {
      modelCalls++;
      const sysText = req.systemPrompts.map((s) => s.text).join('\n');
      if (sysText.includes('## 目标')) {
        capturedCompactSystemPrompt = sysText;
        yield { type: 'text_delta', delta: '## 目标\nPrecomputed shadow summary' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 8 } };
      } else {
        yield { type: 'text_delta', delta: 'Normal turn reply' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 650, outputTokens: 5 } };
      }
    },
  };

  const service = new AgentService({
    repo,
    createInitialState: () => ({ counter: 0 }),
    autoCompact: {
      enabled: true,
      precompute: true,
      precomputeRatio: 0.6,
      precomputeMinTokens: 400,
    },
    resolveModel: () => ({
      adapter,
      model: 'shadow-model',
      reasoningEffort: 'off',
      contextWindow: 1000,
      autoCompactThreshold: 0.95,
    }),
    runtime: { tools: [], buildSystemPrompts: () => [{ text: 'sys' }] },
  });

  try {
    let resolvePrecomputed!: (ev: { untilMessageId: string }) => void;
    const precomputedPromise = new Promise<{ untilMessageId: string }>((resolve) => {
      resolvePrecomputed = resolve;
    });
    const unsub = service.events.on('compaction_precomputed', (ev) => {
      assert.equal(ev.cursor, null); // ephemeral，不占 session_events 持久游标
      resolvePrecomputed({ untilMessageId: ev.untilMessageId });
    });

    const runRes = await (await service.startRun('shadow-s1', { input: 'Trigger shadow precompute' })).completion;
    assert.equal(runRes.status, 'completed');
    // 会话立即空闲（影子预压缩绝不锁住会话），并等待后台预压缩落入内存缓存
    assert.equal((await service.getSnapshot('shadow-s1')).activeOperation, null);
    const preEv = await precomputedPromise;
    unsub();
    assert.equal(preEv.untilMessageId, 'sh-a1');
    assert.match(capturedCompactSystemPrompt, /## 当前治理状态/);
    assert.equal(modelCalls, 2); // 1 次主运行 + 1 次后台预压缩

    // 1. 立即执行正式压缩：命中影子缓存，0 次额外模型请求
    const compactRes = await service.compact('shadow-s1');
    assert.equal(compactRes.usedShadowCache, true);
    assert.equal(compactRes.summary, '## 目标\nPrecomputed shadow summary');
    assert.equal(modelCalls, 2);
    const replay = await service.queryEvents({
      sessionId: 'shadow-s1',
      types: ['compaction_precomputed', 'compaction_started', 'compaction_finished'],
    });
    assert.deepEqual(
      replay.events.map((event) => event.type),
      ['compaction_started', 'compaction_finished']
    );
    assert.equal(compactRes.untilMessageId, preEv.untilMessageId);

    // 2. 验证切换分支会导致影子预压缩缓存失效
    await repo.ensureSession('shadow-s2', { counter: 0 });
    await repo.appendMessage({
      id: 's2-u1',
      sessionId: 'shadow-s2',
      role: 'user',
      content: [{ type: 'text', text: 'X'.repeat(900) }],
      createdAt: 1,
    });
    await repo.appendMessage({
      id: 's2-a1',
      sessionId: 'shadow-s2',
      role: 'assistant',
      content: [{ type: 'text', text: 'Y'.repeat(900) }],
      createdAt: 2,
    });

    let resolveS2Pre!: () => void;
    const s2PrePromise = new Promise<void>((resolve) => {
      resolveS2Pre = resolve;
    });
    service.events.on('compaction_precomputed', (ev) => {
      if (ev.sessionId === 'shadow-s2') {
        resolveS2Pre();
      }
    });

    await (await service.startRun('shadow-s2', { input: 'Run on branch A' })).completion;
    await s2PrePromise;
    const callsBeforeSwitch = modelCalls;

    // 切回 s2-a1 分叉出一个新叶子，再触发压缩：原有影子缓存已因 switchBranch 失效，应重新请求模型
    await service.switchBranch('shadow-s2', 's2-a1');
    await repo.appendMessage({
      id: 's2-u2b',
      parentId: 's2-a1',
      sessionId: 'shadow-s2',
      role: 'user',
      content: [{ type: 'text', text: 'Branch B question' }],
      createdAt: 3,
    });
    await repo.appendMessage({
      id: 's2-a2b',
      parentId: 's2-u2b',
      sessionId: 'shadow-s2',
      role: 'assistant',
      content: [{ type: 'text', text: 'Branch B reply' }],
      createdAt: 4,
    });

    const afterSwitchCompact = await service.compact('shadow-s2');
    assert.equal(afterSwitchCompact.usedShadowCache, false);
    assert.equal(modelCalls, callsBeforeSwitch + 1);
  } finally {
    await service.close();
    await repo.close();
  }
});

test('shadow summaries only reuse the same model route and transcript at a matching boundary', async () => {
  const { CompactionSummaries } = await import('#agent/application/compaction/compaction-summaries.ts');
  const { prepareCompaction } = await import('#agent/runtime/context/compaction.ts');
  const sessionId = 'summary-input';
  const branch: InternalMessage[] = [
    { id: 'u1', role: 'user', text: 'Earlier question' },
    { id: 'a1', role: 'assistant', text: 'Earlier answer '.repeat(3_000) },
    { id: 'u2', role: 'user', text: 'Latest question' },
    { id: 'a2', role: 'assistant', text: 'Latest answer' },
  ].map(({ id, role, text }, index, messages) => ({
    id,
    sessionId,
    parentId: messages[index - 1]?.id ?? null,
    role: role as 'user' | 'assistant',
    content: [{ type: 'text', text }],
    createdAt: index,
  }));
  const full = prepareCompaction(branch, null, null, { contextWindow: 100_000 });
  const reduced = prepareCompaction(branch, null, null, { contextWindow: 2_000 });
  assert.ok(full && reduced);
  assert.equal(full.untilMessageId, reduced.untilMessageId);
  assert.notEqual(full.transcriptLevel, reduced.transcriptLevel);

  const summaries = new CompactionSummaries();
  const requests: ModelRequest[] = [];
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      requests.push(request);
      yield { type: 'text_delta', delta: `Summary ${requests.length}` };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const target = { model: 'same-model', cacheIdentity: 'first-route', adapter, reasoningEffort: 'off' as const };
  const signal = new AbortController().signal;
  try {
    await new Promise<void>((resolve) => summaries.schedule(sessionId, 'a2', full, target, resolve));
    assert.equal((await summaries.resolve(sessionId, full, target, signal)).usedShadowCache, true);
    const reducedResult = await summaries.resolve(sessionId, reduced, target, signal);
    assert.equal(reducedResult.summary, 'Summary 2');
    assert.equal(reducedResult.usedShadowCache, false);
    await new Promise<void>((resolve) => summaries.schedule(sessionId, 'a2', full, target, resolve));
    const otherRoute = await summaries.resolve(sessionId, full, { ...target, cacheIdentity: 'other-route' }, signal);
    assert.equal(otherRoute.summary, 'Summary 4');
    assert.equal(otherRoute.usedShadowCache, false);
  } finally {
    await summaries.close();
  }
});

test('AgentService waits for an invalidated shadow request to exit during shutdown', { timeout: 3000 }, async () => {
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  const shadowStarted = createGate();
  const releaseShadow = createGate();
  let shadowSignal: AbortSignal | undefined;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      if (request.systemPrompts.some((prompt) => prompt.text.includes('对话压缩引擎'))) {
        shadowSignal = request.signal;
        shadowStarted.resolve();
        await releaseShadow.promise;
      }
      yield { type: 'text_delta', delta: 'Response' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 650, outputTokens: 1 } };
    },
  };
  const service = new AgentService({
    repo,
    createInitialState: () => ({ counter: 0 }),
    autoCompact: { enabled: true, precompute: true, precomputeRatio: 0.6, precomputeMinTokens: 400 },
    resolveModel: () => ({
      adapter,
      model: 'shadow-model',
      reasoningEffort: 'off',
      contextWindow: 1000,
      autoCompactThreshold: 0.95,
    }),
    runtime: { tools: [], buildSystemPrompts: () => [{ text: 'sys' }] },
  });
  try {
    const sessionId = (await service.createSession('Shadow shutdown')).id;
    for (const role of ['user', 'assistant'] as const) {
      await repo.appendMessage({
        id: `shadow-${role}`,
        sessionId,
        role,
        createdAt: 1,
        content: [{ type: 'text', text: 'X'.repeat(900) }],
      });
    }
    let precomputed = false;
    service.events.on('compaction_precomputed', () => {
      precomputed = true;
    });
    await (await service.startRun(sessionId, { input: 'Trigger shadow precompute' })).completion;
    await shadowStarted.promise;
    await service.switchBranch(sessionId, 'shadow-assistant');
    assert.equal(shadowSignal?.aborted, true);

    let closed = false;
    const closing = service.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closed, false);
    releaseShadow.resolve();
    await closing;
    assert.equal(precomputed, false);
  } finally {
    releaseShadow.resolve();
    await service.close();
    await repo.close();
  }
});

test('autoCompact defaults precompute to false so mid-watermark turns do not spend shadow calls', async () => {
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('no-precompute', { counter: 0 });
  await repo.appendMessage({
    id: 'np-u1',
    sessionId: 'no-precompute',
    role: 'user',
    content: [{ type: 'text', text: 'A'.repeat(900) }],
    createdAt: 1,
  });
  await repo.appendMessage({
    id: 'np-a1',
    sessionId: 'no-precompute',
    role: 'assistant',
    content: [{ type: 'text', text: 'B'.repeat(900) }],
    createdAt: 2,
  });

  let shadowCalls = 0;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(req): AsyncIterable<ModelStreamEvent> {
      if (req.systemPrompts.some((s) => s.text.includes('## 目标'))) {
        shadowCalls++;
        yield { type: 'text_delta', delta: '## 目标\nUnexpected shadow' };
      } else {
        yield { type: 'text_delta', delta: 'Normal reply' };
      }
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 650, outputTokens: 5 } };
    },
  };
  const service = new AgentService({
    repo,
    createInitialState: () => ({ counter: 0 }),
    autoCompact: { enabled: true, precomputeRatio: 0.6, precomputeMinTokens: 400 },
    resolveModel: () => ({
      adapter,
      model: 'test-model',
      reasoningEffort: 'off',
      contextWindow: 1000,
      autoCompactThreshold: 0.95,
    }),
    runtime: { tools: [], buildSystemPrompts: () => [{ text: 'sys' }] },
  });
  try {
    const result = await (await service.startRun('no-precompute', { input: 'hello' })).completion;
    assert.equal(result.status, 'completed');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(shadowCalls, 0);
  } finally {
    await service.close();
    await repo.close();
  }
});

test('Manual compaction updates snapshot contextSummary and reduces estimatedTokens to active window', async () => {
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream() {
      yield { type: 'text_delta', delta: '## 目标\nShort summary' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 } };
    },
  };
  const service = new AgentService({
    repo,
    createInitialState: () => ({ counter: 0 }),
    resolveModel: () => ({ adapter, model: 'test-model', reasoningEffort: 'off', contextWindow: 100_000 }),
    runtime: { tools: [], buildSystemPrompts: () => [{ text: 'sys' }], contextPolicy: { keepRecentTokens: 100 } },
  });
  try {
    const sessionId = (await service.createSession('Snapshot compact tokens')).id;
    for (let i = 1; i <= 3; i++) {
      await repo.appendMessage({
        id: `u-${i}`,
        sessionId,
        role: 'user',
        createdAt: i * 2 - 1,
        content: [{ type: 'text', text: i < 3 ? 'Old history '.repeat(500) : 'Latest question' }],
      });
      await repo.appendMessage({
        id: `a-${i}`,
        sessionId,
        role: 'assistant',
        createdAt: i * 2,
        content: [{ type: 'text', text: i < 3 ? 'Old reply '.repeat(500) : 'Latest answer' }],
      });
    }
    const beforeTokens = (await service.getSnapshot(sessionId)).estimatedTokens;
    const result = await service.compact(sessionId);
    assert.equal(result.summary, '## 目标\nShort summary');
    const afterSnap = await service.getSnapshot(sessionId);
    assert.equal(afterSnap.session.contextSummary, '## 目标\nShort summary');
    assert.equal(afterSnap.session.contextSummaryUntilId, result.untilMessageId);
    assert.ok(afterSnap.estimatedTokens < beforeTokens / 4, `expected ${afterSnap.estimatedTokens} << ${beforeTokens}`);
  } finally {
    await service.close();
    await repo.close();
  }
});

test('压缩超时保留原摘要并释放会话锁，进度只走内存事件', { timeout: 3000 }, async () => {
  const entered = createGate();
  const { service, repo } = await createServiceFixture(
    {
      protocol: 'chat',
      async *stream(request) {
        entered.resolve();
        const { sleepWithAbort } = await import('#agent/runtime/guards/resilience.ts');
        await sleepWithAbort(10_000, request.signal);
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 0 } };
      },
    },
    1000,
    [],
    { compactionTimeoutMs: 30 }
  );
  await appendFixtureTurn(repo, 1);
  await appendFixtureTurn(repo, 2);
  await appendFixtureTurn(repo, 3);
  await repo.setContextSummary('service-test', 'Existing checkpoint', 'assistant-1');
  let progressCount = 0;
  const unsubscribe = service.events.on('compaction_progress', (event) => {
    progressCount++;
    assert.equal(event.cursor, null);
    assert.ok(event.progress.elapsedMs >= 0);
  });
  try {
    const outcome = assert.rejects(
      service.compact('service-test'),
      (error: unknown) =>
        error instanceof AgentServiceError && error.code === 'COMPACTION_TIMEOUT' && error.status === 504
    );
    await entered.promise;
    const active = await service.getSnapshot('service-test');
    assert.equal(active.activeOperation, 'compact');
    assert.ok(active.compactionProgress?.operationId);
    await outcome;
    const after = await service.getSnapshot('service-test');
    assert.equal(after.activeOperation, null);
    assert.equal(after.compactionProgress, null);
    assert.equal(after.session.contextSummary, 'Existing checkpoint');
    assert.equal(after.session.contextSummaryUntilId, 'assistant-1');
    assert.ok(progressCount > 0);
    assert.ok(!(await service.getEventsAfter(0)).some((event) => event.type === 'compaction_progress'));
    await service.updateSession('service-test', { title: 'Unlocked' });
  } finally {
    unsubscribe();
    await service.close();
    await repo.close();
  }
});

test('压缩区分首段超时与流式停滞，且不会提交半成品', { timeout: 3000 }, async () => {
  const { sleepWithAbort } = await import('#agent/runtime/guards/resilience.ts');
  for (const emitsText of [false, true]) {
    const { service, repo } = await createServiceFixture(
      {
        protocol: 'chat',
        async *stream(request) {
          if (emitsText) {
            yield { type: 'text_delta', delta: 'Partial summary' };
          }
          await sleepWithAbort(10_000, request.signal);
        },
      },
      1000,
      [],
      { compactionTimeouts: { firstOutputMs: 30, idleMs: 30, manualMs: 1000 } }
    );
    await appendFixtureTurn(repo, 1);
    await appendFixtureTurn(repo, 2);
    const code = emitsText ? 'COMPACTION_IDLE_TIMEOUT' : 'COMPACTION_FIRST_OUTPUT_TIMEOUT';
    try {
      await assert.rejects(
        service.compact('service-test'),
        (error) => error instanceof AgentServiceError && error.code === code && error.status === 504
      );
      assert.equal((await service.getSnapshot('service-test')).session.contextSummary ?? null, null);
      assert.equal((await service.getSnapshot('service-test')).activeOperation, null);
    } finally {
      await service.close();
      await repo.close();
    }
  }
});

test('宿主压缩提示词参与摘要请求与影子缓存匹配', async () => {
  const { CompactionSummaries } = await import('#agent/application/compaction/compaction-summaries.ts');
  const { prepareCompaction } = await import('#agent/runtime/context/compaction.ts');
  const requests: ModelRequest[] = [];
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      requests.push(request);
      yield { type: 'text_delta', delta: 'Host-specific summary' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } };
    },
  };
  const { service, repo } = await createServiceFixture(adapter);
  await appendFixtureTurn(repo, 1);
  await appendFixtureTurn(repo, 2);
  const first = prepareCompaction(await repo.getActiveBranchMessages('service-test'), null, null, {
    summarySystemPrompt: 'Preserve customer facts.',
  })!;
  const target = { adapter, model: 'test', reasoningEffort: 'off' as const };
  const summaries = new CompactionSummaries();
  try {
    await new Promise<void>((resolve) =>
      summaries.schedule('service-test', first.untilMessageId, first, target, resolve)
    );
    assert.equal(
      (await summaries.resolve('service-test', first, target, new AbortController().signal)).usedShadowCache,
      true
    );
    const second = { ...first, summarySystemPrompt: 'Preserve writing style.' };
    assert.equal(
      (await summaries.resolve('service-test', second, target, new AbortController().signal)).usedShadowCache,
      false
    );
    assert.equal(requests.length, 2);
    assert.equal(requests[0].systemPrompts[0].text, 'Preserve customer facts.');
    assert.equal(requests[1].systemPrompts[0].text, 'Preserve writing style.');
    assert.equal(requests[1].sessionId, 'service-test');
  } finally {
    await summaries.close();
    await service.close();
    await repo.close();
  }
});
