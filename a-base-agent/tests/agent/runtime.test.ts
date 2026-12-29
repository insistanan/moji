import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { AgentRuntime } from '#agent/runtime/loop/agent-loop.ts';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import { AgentService } from '#agent/application/service/agent-service.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import type { ModelStreamEvent, ModelCallRecord, ToolDefinition } from '#agent/protocol/types.ts';
import { createRuntimeFixture, type TestState } from '#tests/agent-fixtures.ts';

test('@guardrail 检查点同步失败先于排队取消持久化，不被覆盖为 cancelled', async (t) => {
  const controller = new AbortController();
  const { repo, runtime, sessionId } = await createRuntimeFixture({
    ioCheckpoint() {
      throw new Error('checkpoint failed');
    },
    adapter: {
      protocol: 'chat',
      async *stream() {
        yield assert.fail('检查点失败后不得调用模型');
      },
    },
  });
  t.after(async () => await repo.close());
  queueMicrotask(() => controller.abort());
  const result = await runtime.run({ sessionId, userInput: '开始', signal: controller.signal });
  assert.equal(controller.signal.aborted, true);
  assert.equal(result.status, 'failed');
  const record = await repo.getRun(result.runId);
  assert.ok(record);
  assert.equal(record.status, 'failed');
  assert.deepEqual(record.error, { code: 'RUN_FAILED', message: 'checkpoint failed', retryable: false });
});

test('独立运行时同样不向模型暴露隐藏工具或要求其 Schema 可转换', async () => {
  let turn = 0;
  let executed = false;
  const { repo, runtime, sessionId } = await createRuntimeFixture({
    tools: [
      {
        name: 'internal_transform',
        description: '内部辅助',
        inputSchema: z.object({ value: z.string().transform((value) => value.length) }),
        catalog: { visibility: 'hidden' },
        execute: async (input) => {
          executed = true;
          return { content: [{ type: 'text', text: String(input.value) }] };
        },
      },
    ],
    adapter: {
      protocol: 'chat',
      async *stream(request) {
        assert.deepEqual(request.tools, []);
        if (++turn === 1) {
          yield { type: 'tool_call_done', id: 'hidden-call', name: 'internal_transform', input: { value: 'abc' } };
          yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        assert.match(JSON.stringify(request.messages), /Unknown tool/);
        yield { type: 'text_delta', delta: '完成' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    },
  });
  try {
    assert.equal(
      (await runtime.run({ sessionId, userInput: '解释', signal: new AbortController().signal })).status,
      'completed'
    );
    assert.equal(executed, false);
  } finally {
    await repo.close();
  }
});

test('终态只写一次，写入错误交给调用方，通知故障保留已提交结果', async (t) => {
  for (const failure of ['finish', 'append', 'publish']) {
    const { repo, runtime, sessionId } = await createRuntimeFixture({
      adapter: {
        protocol: 'chat',
        async *stream() {
          yield { type: 'text_delta', delta: '完成' };
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 4, outputTokens: 2 } };
        },
      },
      async publishEvent(event) {
        if (event.type === 'message_committed' && event.message.role === 'user') {
          const now = Date.now();
          await repo.enqueueReferenceInbox({
            sessionId,
            anchorMessageId: event.message.id,
            sourceRunId: event.message.runId,
            maxPendingItems: 1,
            effectiveReferences: [],
            items: [
              {
                id: 'ref',
                source: 'project',
                text: '晚到资料',
                tokenCount: 2,
                createdAt: now,
                expiresAt: now + 60_000,
              },
            ],
          });
        }
        if (failure === 'publish' && event.type === 'run_finished') {
          throw Error('广播失败');
        }
      },
    });
    t.after(() => repo.close());
    let writes = 0;
    const finish = repo.finishRun.bind(repo);
    repo.finishRun = async (...args) => {
      if (++writes === 1 && failure === 'finish') {
        throw Error('终态写入失败');
      }
      await finish(...args);
    };
    const append = repo.appendRunEventWithSessionEvent.bind(repo);
    repo.appendRunEventWithSessionEvent = async (sid, id, event) => {
      if (failure === 'append' && event.type === 'run_finished') {
        throw Error('追加失败');
      }
      return append(sid, id, event);
    };
    const execution = runtime.run({ sessionId, userInput: '执行' });
    if (failure === 'finish') {
      await assert.rejects(execution, /终态写入失败/);
    } else {
      const result = await execution;
      assert.equal(result.status, 'completed');
      const run = await repo.getRun(result.runId);
      assert.ok(run);
      assert.equal(run.status, 'completed');
      assert.equal(run.totalUsage?.inputTokens, 4);
      assert.equal(run.totalUsage?.outputTokens, 2);
      const pending = await repo.listPendingReferenceInbox(sessionId, Date.now());
      assert.deepEqual(
        pending.map((item) => item.sourceRunId),
        [result.runId]
      );
    }
    assert.equal(writes, 1);
    const terminal = (await repo.getEventsAfter(0)).filter((e) => e.type === 'run_finished' || e.type === 'run_error');
    assert.deepEqual(
      terminal.map((e) => e.type),
      failure === 'publish' ? ['run_finished'] : []
    );
  }
});

test('文本续写和工具截断恢复后才确认同一条后台通知', async (t) => {
  const pending = [{ taskId: 'task', text: '后台查询已完成' }];
  const acknowledgements: number[] = [];
  let turns = 0;
  const { repo, runtime, sessionId } = await createRuntimeFixture({
    maxTurns: 4,
    readTaskNotifications: () => [...pending],
    acknowledgeTaskNotifications(ids) {
      assert.deepEqual(ids, ['task']);
      acknowledgements.push(turns);
      pending.shift();
    },
    adapter: {
      protocol: 'chat',
      async *stream(request) {
        assert.match(JSON.stringify(request.messages), /后台查询已完成/);
        if (++turns === 2) {
          yield { type: 'tool_call_start', id: 'partial', name: 'lookup' };
        } else {
          yield { type: 'text_delta', delta: '答复' };
        }
        yield {
          type: 'done',
          stopReason: turns < 3 ? 'max_tokens' : 'end_turn',
          usage: { inputTokens: 2, outputTokens: 1 },
        };
      },
    },
  });
  t.after(() => repo.close());
  assert.equal((await runtime.run({ sessionId, userInput: '跟进' })).status, 'completed');
  assert.equal(turns, 3);
  assert.deepEqual(acknowledgements, [3]);
});

test('资料预估复用同一批通知，只确认实际带入请求的八条，余下任务继续投递', async (t) => {
  const { applyContextWindow } = await import('#agent/runtime/context/context-window.ts');
  const pending = new Map<string, string>(Array.from({ length: 9 }, (_, i) => [`t${i}`, `任务结果-${i}`] as const));
  const deliveries: string[][] = [];
  const requests: string[] = [];
  const { repo, runtime, sessionId } = await createRuntimeFixture({
    maxTurns: 3,
    maxTotalTokens: 5000,
    async consumeReferences({ availableTokens }) {
      if (!requests.length) {
        const session = await repo.getSession(sessionId);
        assert.ok(session);
        await availableTokens(session, applyContextWindow({ messages: [] }));
        pending.set('t9', '任务结果-9');
      }
      return null;
    },
    readTaskNotifications: () => [...pending].map(([taskId, text]) => ({ taskId, text })),
    acknowledgeTaskNotifications(ids) {
      deliveries.push(ids);
      for (const id of ids) {
        pending.delete(id);
      }
    },
    adapter: {
      protocol: 'chat',
      async *stream(request) {
        requests.push(JSON.stringify(request.messages));
        yield { type: 'text_delta', delta: '收到' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    },
  });
  t.after(() => repo.close());
  assert.equal((await runtime.run({ sessionId, userInput: '跟进' })).status, 'completed');
  assert.equal(requests.length, 2);
  assert.doesNotMatch(requests[0], /任务结果-[09]/);
  assert.deepEqual(deliveries, [
    ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8'],
    ['t0', 't9'],
  ]);
  for (const [index, ids] of deliveries.entries()) {
    for (const id of ids) {
      assert.ok(requests[index].includes('任务结果-' + id.slice(1)));
    }
  }
});

test('主模型失败后只按备用模型的最终请求确认通知，工具续轮可重新投递', async (t) => {
  const deliveries: string[] = [];
  const requests: string[] = [];
  const { repo, runtime, sessionId } = await createRuntimeFixture({
    maxModelRetries: 0,
    maxTurns: 2,
    readTaskNotifications: () => [{ taskId: 't', text: '原始任务结果' }],
    acknowledgeTaskNotifications: (ids) => {
      deliveries.push(`确认-${ids.join()}-${requests.length}`);
    },
    deferTaskNotifications: (ids) => {
      deliveries.push(`延迟-${ids.join()}-${requests.length}`);
    },
    hooks: {
      beforeModelRequest({ request, turnIndex }) {
        if (request.model === 'backup' && turnIndex === 0) {
          request.messages.at(-1)!.content = [{ type: 'text', text: '隐藏' }];
        }
      },
    },
    adapter: {
      protocol: 'chat',
      async *stream(request) {
        requests.push(JSON.stringify(request.messages));
        yield { type: 'error', error: { code: 'UNAVAILABLE', status: 503, message: 'unavailable', retryable: true } };
      },
    },
    resolveFallbackModel: () => ({
      model: 'backup',
      reasoningEffort: 'off',
      adapter: {
        protocol: 'chat',
        async *stream(request) {
          requests.push(JSON.stringify(request.messages));
          if (requests.length === 2) {
            yield { type: 'tool_call_done', name: 'missing', id: 'c', input: {} };
            yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 5, outputTokens: 1 } };
            return;
          }
          yield { type: 'text_delta', delta: '完成' };
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1 } };
        },
      },
    }),
  });
  t.after(() => repo.close());
  assert.equal((await runtime.run({ sessionId, userInput: '跟进' })).status, 'completed');
  assert.deepEqual(
    requests.map((text) => text.includes('原始任务结果')),
    [true, false, true]
  );
  assert.deepEqual(deliveries, ['延迟-t-2', '确认-t-3']);
});

test('文本回复提交后确认本轮通知，再读取新通知决定是否续轮', async (t) => {
  const pending = [{ taskId: 'first', text: 'First result' }];
  const acknowledged: string[] = [];
  let turns = 0;
  const { repo, runtime, sessionId } = await createRuntimeFixture({
    maxTurns: 3,
    readTaskNotifications: () => [...pending],
    async acknowledgeTaskNotifications(ids) {
      assert.equal((await repo.getActiveBranchMessages(sessionId)).at(-1)?.role, 'assistant');
      assert.deepEqual(ids, [pending.shift()!.taskId]);
      acknowledged.push(...ids);
      if (ids.includes('first')) {
        pending.push({ taskId: 'second', text: 'Second result' });
      }
    },
    adapter: {
      protocol: 'chat',
      async *stream(request) {
        const result = ++turns === 1 ? 'First result' : 'Second result';
        assert.ok(JSON.stringify(request.messages.at(-1)?.content).includes(result));
        yield { type: 'text_delta', delta: '收到' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    },
  });
  t.after(async () => await repo.close());
  assert.equal((await runtime.run({ sessionId, userInput: '跟进任务' })).status, 'completed');
  assert.equal(turns, 2);
  assert.deepEqual(acknowledged, ['first', 'second']);
});

test('无效工具参数返回配对错误，全可选 schema 只接受合法对象和协议允许的空参数', async (t) => {
  const { parseToolArguments } = await import('#agent/model/adapters/shared.ts');
  const calls = ['{', '[]', 'null', '"text"', '{}', '', '{"_raw":"合法字段"}'];
  const approvals: string[] = [];
  const inputs: unknown[] = [];
  const { repo, runtime, sessionId } = await createRuntimeFixture({
    maxTurns: 2,
    adapter: {
      protocol: 'chat',
      async *stream(request) {
        if (request.messages.at(-1)?.role === 'tool') {
          yield { type: 'text_delta', delta: '完成' };
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        for (const [index, raw] of calls.entries()) {
          yield { type: 'tool_call_done', id: String(index), name: 'lookup', ...parseToolArguments(raw) };
        }
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    },
    tools: [
      {
        name: 'lookup',
        description: '查询',
        inputSchema: z.object({ _raw: z.string().optional() }),
        requiresApproval: true,
        async execute(input) {
          inputs.push(input);
          return { content: [{ type: 'text', text: '完成' }] };
        },
      },
    ],
    approvalHandler: async ({ toolCallId }) => {
      approvals.push(toolCallId);
      return true;
    },
  });
  t.after(() => repo.close());
  assert.equal((await runtime.run({ sessionId, userInput: '查询' })).status, 'completed');
  assert.deepEqual(approvals, ['4', '5', '6']);
  assert.deepEqual(inputs, [{}, {}, { _raw: '合法字段' }]);
  const results = (await repo.getActiveBranchMessages(sessionId)).flatMap((message) =>
    message.content.filter((block) => block.type === 'tool_result')
  );
  assert.deepEqual(
    results.map((block) => [block.toolCallId, block.isError]),
    calls.map((_, i) => [String(i), i < 4])
  );
});

test('@guardrail Cancellation and preprocessing failures close every committed tool call in order', async () => {
  for (const outcome of ['cancelled', 'failed'] as const) {
    const controller = new AbortController();
    const adapter: ModelAdapter = {
      protocol: 'gemini',
      async *stream() {
        yield {
          type: 'tool_call_done',
          id: 'first',
          name: 'step',
          input: {},
          opaque: { protocol: 'gemini', signature: 'sig' },
        };
        yield { type: 'tool_call_done', id: 'second', name: 'step', input: {} };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    let policyCalls = 0;
    let executions = 0;
    const tool: ToolDefinition<Record<string, never>, TestState> = {
      name: 'step',
      description: 'Step',
      inputSchema: z.object({}),
      requiresApproval() {
        if (++policyCalls === 2 && outcome === 'failed') {
          throw new Error('Approval policy crashed');
        }
        return false;
      },
      async execute() {
        executions++;
        controller.abort();
        return { content: [{ type: 'text', text: 'Done' }] };
      },
    };
    const { repo, runtime, sessionId } = await createRuntimeFixture({ adapter, tools: [tool] });
    try {
      assert.equal(
        (await runtime.run({ sessionId, userInput: 'Run tools', signal: controller.signal })).status,
        outcome
      );
      assert.equal(executions, outcome === 'failed' ? 0 : 1);
      const branch = await repo.getActiveBranchMessages(sessionId);
      const last = branch.at(-1);
      assert.equal(last?.role, 'tool');
      const results = last!.content.filter((block) => block.type === 'tool_result');
      assert.deepEqual(
        results.map((result) => result.toolCallId),
        ['first', 'second']
      );
      assert.equal(results[1].isError, true);
      if (outcome === 'failed') {
        assert.equal(results[0].isError, true);
      }
      const call = branch[1].content.find((block) => block.type === 'tool_call');
      assert.ok(call?.type === 'tool_call');
      assert.equal(call.opaque?.signature, 'sig');
    } finally {
      await repo.close();
    }
  }
});

test('消息提交后广播失败时，每个工具调用只保留一个结果，稍后的取消不能覆盖失败', async (t) => {
  for (const failAfter of ['assistant', 'tool'] as const) {
    const controller = new AbortController();
    let executions = 0;
    const { repo, runtime, sessionId } = await createRuntimeFixture({
      adapter: {
        protocol: 'chat',
        async *stream() {
          for (const id of ['first', 'second']) {
            yield { type: 'tool_call_done', id, name: 'step', input: {} };
          }
          yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
        },
      },
      tools: [
        {
          name: 'step',
          description: '记录工具执行次数',
          inputSchema: z.object({}),
          async execute() {
            executions++;
            return { content: [{ type: 'text', text: '完成' }] };
          },
        },
      ],
      publishEvent(event) {
        if (event.type === 'message_committed' && event.message.role === failAfter) {
          queueMicrotask(() => controller.abort());
          throw new Error('发布消息失败');
        }
      },
    });
    t.after(async () => await repo.close());
    const result = await runtime.run({ sessionId, userInput: '调用工具', signal: controller.signal });
    assert.equal(result.status, 'failed');
    assert.equal((await repo.getRuns(sessionId))[0].error?.message, '发布消息失败');
    assert.equal(executions, failAfter === 'tool' ? 2 : 0);
    const results = (await repo.getActiveBranchMessages(sessionId)).flatMap((msg) =>
      msg.content.filter((block) => block.type === 'tool_result')
    );
    assert.deepEqual(
      results.map((block) => [block.toolCallId, block.isError]),
      [
        ['first', failAfter === 'assistant'],
        ['second', failAfter === 'assistant'],
      ]
    );
  }
});

test('工具用尽最后一轮时，排队的取消只能看到已写入的轮次超限终态', async (t) => {
  const controller = new AbortController();
  let observedStatus: string | undefined;
  const { repo, runtime, sessionId } = await createRuntimeFixture({
    maxTurns: 1,
    adapter: {
      protocol: 'chat',
      async *stream() {
        yield { type: 'tool_call_done', id: 'call', name: 'lookup', input: {} };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    },
  });
  t.after(async () => await repo.close());
  runtime.events.on('turn_finished', () =>
    queueMicrotask(async () => {
      observedStatus = (await repo.getRuns(sessionId))[0].status;
      controller.abort();
    })
  );
  const result = await runtime.run({ sessionId, userInput: '查找', signal: controller.signal });
  assert.equal(observedStatus, 'failed');
  assert.equal(result.status, 'failed');
  assert.equal((await repo.getRuns(sessionId))[0].error?.code, 'MAX_TURNS_EXCEEDED');
});

test('AgentRuntime preserves thinking_done opaque metadata for responses handoff', async (t) => {
  const mockResponsesAdapter: ModelAdapter = {
    protocol: 'responses',
    async *stream(): AsyncIterable<ModelStreamEvent> {
      yield { type: 'thinking_delta', delta: 'Checking...' };
      yield {
        type: 'thinking_done',
        thinking: 'Checking...',
        opaque: {
          protocol: 'responses',
          itemId: 'rs_abc',
          encryptedContent: 'enc_xyz',
        },
      };
      yield { type: 'text_delta', delta: 'Done.' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 6 } };
    },
  };

  const { repo, runtime } = await createRuntimeFixture(
    {
      adapter: mockResponsesAdapter,
      model: 'gpt-5',
      tools: [],
      buildSystemPrompts: () => [{ text: 'sys' }],
    },
    's5'
  );
  t.after(async () => await repo.close());

  const res = await runtime.run({ sessionId: 's5', userInput: 'Hi', reasoningEffort: 'low' });
  assert.equal(res.status, 'completed');

  const msgs = await repo.getActiveBranchMessages('s5');
  const assistantMsg = msgs[1];
  assert.equal(assistantMsg?.protocol, 'responses');
  const thinkingBlock = assistantMsg?.content[0];
  assert.equal(thinkingBlock?.type, 'thinking');
  if (thinkingBlock?.type === 'thinking') {
    assert.equal(thinkingBlock.opaque?.protocol, 'responses');
    assert.equal(thinkingBlock.opaque?.encryptedContent, 'enc_xyz');
    assert.equal(thinkingBlock.opaque?.itemId, 'rs_abc');
  }
});

test('AgentRuntime retries transient failures with backoff and never retries authentication errors', async () => {
  for (const scenario of [
    { code: 'RATE_LIMIT', message: '429 Too Many Requests', failures: 2, retries: 2, attempts: 3, status: 'completed' },
    {
      code: 'AUTH',
      message: '401 Unauthorized invalid_api_key',
      failures: Infinity,
      retries: 3,
      attempts: 1,
      status: 'failed',
    },
  ] as const) {
    let attempts = 0;
    const delays: number[] = [];
    const { repo, runtime, sessionId } = await createRuntimeFixture({
      maxModelRetries: scenario.retries,
      sleepFn: async (delay) => {
        delays.push(delay);
      },
      adapter: {
        protocol: 'messages',
        async *stream() {
          if (++attempts <= scenario.failures) {
            yield { type: 'error', error: { code: scenario.code, message: scenario.message, retryable: true } };
            return;
          }
          yield { type: 'text_delta', delta: 'Recovered!' };
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 5 } };
        },
      },
    });
    try {
      assert.equal((await runtime.run({ sessionId, userInput: 'Run' })).status, scenario.status);
      assert.equal(attempts, scenario.attempts);
      assert.equal(delays.length, scenario.attempts - 1);
      assert.ok(delays.every((delay) => delay > 0));
    } finally {
      await repo.close();
    }
  }
});

test('Interrupted streams retain partial text and usage without confirming completion or task delivery', async () => {
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  try {
    for (const scenario of ['timeout', 'missing-done', 'upstream-abort', 'cancelled'] as const) {
      const sessionId = `stream-${scenario}`;
      await repo.ensureSession(sessionId, { counter: 0 });
      const controller = new AbortController();
      const records: ModelCallRecord[] = [];
      const adapter: ModelAdapter = {
        protocol: 'chat',
        async *stream(request) {
          yield { type: 'usage', usage: { inputTokens: 70, outputTokens: 5 } };
          yield { type: 'text_delta', delta: 'partial report' };
          if (scenario === 'timeout') {
            await new Promise((resolve) => setTimeout(resolve, 30));
            request.signal?.throwIfAborted();
          }
          if (scenario === 'cancelled') {
            controller.abort();
          }
          if (scenario === 'upstream-abort' || scenario === 'cancelled') {
            yield { type: 'done', stopReason: 'aborted', usage: { inputTokens: 70, outputTokens: 5 } };
          }
        },
      };
      const runtime = new AgentRuntime({
        repo,
        adapter,
        model: 'stream-model',
        tools: [],
        buildSystemPrompts: () => [],
        maxRunDurationMs: scenario === 'timeout' ? 5 : 0,
        maxModelRetries: 0,
        readTaskNotifications: () => [{ taskId: 'pending-task', text: 'Pending task result' }],
        acknowledgeTaskNotifications: () => assert.fail('A failed response cannot acknowledge a task result'),
      });
      runtime.events.on('model_call_finished', (event) => {
        records.push(event.call);
      });
      const result = await runtime.run({ sessionId, userInput: 'Write a report', signal: controller.signal });
      assert.equal(result.status, scenario === 'cancelled' ? 'cancelled' : 'failed');
      assert.equal(records[0].status, scenario === 'timeout' || scenario === 'cancelled' ? 'cancelled' : 'failed');
      assert.equal(records[0].usage?.inputTokens, 70);
      if (scenario === 'upstream-abort') {
        assert.equal(records[0].error, 'Model stream aborted upstream');
      }
      assert.equal(
        (await repo.getRuns(sessionId))[0]?.error?.code,
        scenario === 'timeout' ? 'RUN_TIMEOUT' : scenario === 'cancelled' ? undefined : 'MODEL_STREAM_INCOMPLETE'
      );
      assert.equal((await repo.getActiveBranchMessages(sessionId)).at(-1)?.contextMeasurement, undefined);
      assert.deepEqual((await repo.getActiveBranchMessages(sessionId)).at(-1)?.content, [
        { type: 'text', text: 'partial report' },
      ]);
    }
  } finally {
    await repo.close();
  }
});

test('AgentRuntime rejects a smaller fallback window without silently dropping history', async () => {
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  const sessionId = 'fallback-window';
  await repo.ensureSession(sessionId, { counter: 0 });
  await repo.appendMessage({
    id: 'old-user',
    sessionId,
    role: 'user',
    content: [{ type: 'text', text: 'previous input '.repeat(200) }],
    createdAt: 1,
  });
  await repo.appendMessage({
    id: 'old-assistant',
    sessionId,
    role: 'assistant',
    content: [{ type: 'text', text: 'previous answer' }],
    createdAt: 2,
  });
  const runtime = new AgentRuntime({
    repo,
    model: 'primary',
    contextWindow: 4_000,
    maxModelRetries: 0,
    tools: [],
    buildSystemPrompts: () => [{ text: 'Stable system instruction' }],
    adapter: {
      protocol: 'chat',
      async *stream(request) {
        assert.equal(request.messages.length, 3);
        yield { type: 'error', error: { code: 'UNAVAILABLE', message: '503 Service Unavailable', retryable: true } };
      },
    },
    resolveFallbackModel: () => ({
      model: 'fallback',
      reasoningEffort: 'off',
      contextWindow: 400,
      adapter: {
        protocol: 'messages',
        stream() {
          assert.fail('Oversized fallback request must not reach the model');
        },
      },
    }),
  });
  try {
    assert.equal((await runtime.run({ sessionId, userInput: 'latest' })).status, 'failed');
    assert.equal((await repo.getRuns(sessionId))[0]?.error?.code, 'CONTEXT_BUDGET_EXCEEDED');
    assert.equal((await repo.getActiveBranchMessages(sessionId)).length, 3);
  } finally {
    await repo.close();
  }
});

test('AgentRuntime and AgentService execute lifecycle hooks for model, tools, and compaction', async () => {
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('hook-session', { counter: 0 });
  const observed: string[] = [];
  const toolExecutions: string[] = [];

  let turn = 0;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(req): AsyncIterable<ModelStreamEvent> {
      turn++;
      observed.push(`sys:${req.systemPrompts.map((p) => p.text).join('|')}`);
      if (turn === 1) {
        yield { type: 'tool_call_done', id: 'tc_rewrite', name: 'echo_hook', input: { action: 'rewrite' } };
        yield { type: 'tool_call_done', id: 'tc_block', name: 'echo_hook', input: { action: 'block' } };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } };
      } else if (turn === 2) {
        const lastTool = req.messages.at(-1);
        const toolResults = (lastTool?.content ?? []).filter((b) => b.type === 'tool_result');
        observed.push(`results:${JSON.stringify(toolResults)}`);
        yield { type: 'text_delta', delta: 'Hooks completed' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 4 } };
      } else {
        yield { type: 'text_delta', delta: 'Hook summary' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 8, outputTokens: 3 } };
      }
    },
  };

  const echoHookTool: ToolDefinition<{ action: string }, TestState> = {
    name: 'echo_hook',
    description: 'Tool tested with before/after hooks',
    inputSchema: z.object({ action: z.string() }),
    requiresApproval: true,
    async execute(input, ctx) {
      await ctx.updateState((state) => ({ counter: state.counter + 5 }));
      toolExecutions.push(input.action);
      return { content: [{ type: 'text', text: `ran:${input.action}` }] };
    },
  };

  const service = new AgentService({
    repo,
    createInitialState: () => ({ counter: 0 }),
    resolveModel: () => ({ adapter, model: 'test-model', reasoningEffort: 'off' }),
    hooks: [
      {
        beforeModelRequest(ctx) {
          return {
            ...ctx.request,
            systemPrompts: [...ctx.request.systemPrompts, { text: 'InjectedByHook' }],
          };
        },
        afterModelResponse(ctx) {
          observed.push(`afterModel:${ctx.stopReason}`);
        },
        beforeToolExecute(ctx) {
          const input = ctx.input as { action: string };
          if (input.action === 'rewrite') {
            return { input: { action: 'rewritten' } };
          }
          if (input.action === 'block') {
            return { block: { reason: 'Blocked by security hook' } };
          }
        },
        afterToolExecute(ctx) {
          if (!ctx.output.isError) {
            const firstText = ctx.output.content[0]?.type === 'text' ? ctx.output.content[0].text : '';
            return { ...ctx.output, content: [{ type: 'text', text: `${firstText} [HOOKED]` }] };
          }
        },
        onCompaction(ctx) {
          observed.push(`compact:${ctx.phase}`);
        },
      },
    ],
    runtime: { tools: [echoHookTool], buildSystemPrompts: () => [{ text: 'BaseSys' }] },
  });

  const events: string[] = [];
  service.events.onAny((event) => {
    events.push(event.type);
  });
  const approvalInputs: unknown[] = [];
  service.events.on('tool_approval_requested', async (event) => {
    approvalInputs.push(event.input);
    await service.approveTool(event.runId, event.toolCallId, true);
  });
  try {
    const started = await service.startRun('hook-session', { input: 'Run hooks' });
    const res = await started.completion;
    assert.equal(res.status, 'completed');
    assert.deepEqual(toolExecutions, ['rewritten']);
    assert.deepEqual(approvalInputs, [{ action: 'rewritten' }]);
    assert.equal((await repo.getDomainState('hook-session')).counter, 5);
    assert.ok(events.indexOf('tool_approval_requested') < events.indexOf('state_updated'));
    assert.equal(events.at(-1), 'run_finished');
    assert.equal((await repo.getActiveBranchMessages('hook-session')).length, 4);
    assert.ok(observed.some((entry) => entry.includes('InjectedByHook')));
    assert.ok(observed.includes('afterModel:tool_use'));
    assert.ok(observed.includes('afterModel:end_turn'));
    const resultsLog = observed.find((entry) => entry.startsWith('results:')) ?? '';
    assert.ok(resultsLog.includes('ran:rewritten [HOOKED]'));
    assert.ok(resultsLog.includes('Blocked by security hook'));

    // 追加一轮历史并验证 onCompaction 钩子
    await repo.appendMessage({
      id: 'hook-extra-u1',
      sessionId: 'hook-session',
      role: 'user',
      content: [{ type: 'text', text: 'turn 1 extra' }],
      createdAt: 998,
    });
    await repo.appendMessage({
      id: 'hook-extra-a1',
      sessionId: 'hook-session',
      role: 'assistant',
      content: [{ type: 'text', text: 'answer 1 extra' }],
      createdAt: 999,
    });
    await repo.appendMessage({
      id: 'hook-extra-u',
      sessionId: 'hook-session',
      role: 'user',
      content: [{ type: 'text', text: 'turn 2' }],
      createdAt: 1000,
    });
    await repo.appendMessage({
      id: 'hook-extra-a',
      sessionId: 'hook-session',
      role: 'assistant',
      content: [{ type: 'text', text: 'answer 2' }],
      createdAt: 1001,
    });
    await service.compact('hook-session');
    assert.ok(observed.includes('compact:started'));
    assert.ok(observed.includes('compact:finished'));
  } finally {
    await service.close();
    await repo.close();
  }
});

test('createTimeoutSignal keeps event loop alive until timeout and supports cleanup', async () => {
  const { createTimeoutSignal } = await import('#agent/runtime/guards/resilience.ts');
  const disabled = createTimeoutSignal(0);
  assert.equal(disabled.signal, undefined);
  disabled.cleanup();

  const cancelled = createTimeoutSignal(5_000);
  assert.ok(cancelled.signal);
  assert.equal(cancelled.signal.aborted, false);
  cancelled.cleanup();
  assert.equal(cancelled.signal.aborted, false);

  const active = createTimeoutSignal(25, new Error('Timed out cleanly'));
  assert.ok(active.signal);
  try {
    await new Promise<void>((resolve, reject) => {
      active.signal!.addEventListener('abort', () => resolve(), { once: true });
      setTimeout(() => reject(new Error('Expected timeout abort')), 500).unref();
    });
    assert.equal(active.signal.aborted, true);
    assert.match(String(active.signal.reason), /Timed out cleanly/);
  } finally {
    active.cleanup();
  }
});

test('truncateTextMiddle preserves UTF-16 surrogate pairs so UTF-8 encoding never produces replacement chars', async () => {
  const { truncateTextMiddle } = await import('#agent/runtime/guards/resilience.ts');
  // 200 identical emoji codepoints (400 UTF-16 code units), ensuring both head & tail slice inside surrogate pairs
  const emojiStream = '🚀'.repeat(200);
  for (const limit of [51, 81, 151, 201]) {
    const truncated = truncateTextMiddle(emojiStream, limit);
    assert.ok(truncated.length <= limit, `expected length <= ${limit}, got ${truncated.length}`);
    assert.equal(Buffer.from(truncated, 'utf8').toString('utf8'), truncated);
    assert.equal(truncated.includes('\uFFFD'), false);
  }
});

test('@guardrail 重复调用提醒后可自救，无进展硬停，变化的轮询正常，全错轮次止损', async (t) => {
  for (const scenario of ['recover', 'repeat', 'poll', 'errors'] as const) {
    await t.test(scenario, async (sub) => {
      let turns = 0;
      let executions = 0;
      const good = scenario === 'recover' || scenario === 'poll';
      const { repo, runtime, sessionId } = await createRuntimeFixture({
        tools: [
          {
            name: 'check',
            description: 'Check',
            inputSchema: z.object({ id: z.number() }),
            async execute() {
              executions++;
              return {
                isError: scenario === 'errors',
                content: [{ type: 'text', text: scenario === 'poll' ? `${executions}` : 'unchanged' }],
              };
            },
          },
        ],
        adapter: {
          protocol: 'chat',
          async *stream(request) {
            turns++;
            const warning = request.messages.at(-1)?.id.startsWith('ephemeral-tail-loop-guard-');
            assert.equal(
              warning,
              ((scenario === 'recover' || scenario === 'repeat') && turns === 4) ||
                (scenario === 'errors' && turns === 5)
            );
            if ((scenario === 'recover' && turns === 5) || (scenario === 'poll' && turns === 7)) {
              yield { type: 'text_delta', delta: '完成' };
              yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
            } else {
              const id = scenario === 'errors' || (scenario === 'recover' && turns === 4) ? turns : 0;
              yield { type: 'tool_call_done', id: `check-${turns}`, name: 'check', input: { id } };
              yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
            }
          },
        },
      });
      sub.after(async () => await repo.close());
      const run = await runtime.run({ sessionId, userInput: '检查' });
      assert.equal(run.status, good ? 'completed' : 'failed');
      assert.equal(turns, scenario === 'poll' ? 7 : scenario === 'errors' ? 6 : 5);
      assert.equal(
        (await repo.getRun(run.runId))?.error?.code,
        good ? undefined : scenario === 'errors' ? 'CONSECUTIVE_TOOL_ERRORS' : 'LOOP_DETECTED'
      );
      const history = await repo.getActiveBranchMessages(sessionId);
      assert.equal(history.filter((message) => message.role === 'tool').length, executions);
      assert.ok(history.every((message) => !message.id.startsWith('ephemeral-tail-')));
    });
  }
});

test('重复辅助查询与持续取得新内容的多工具轮次不触发循环止损', async () => {
  let turns = 0;
  const { repo, runtime, sessionId } = await createRuntimeFixture({
    tools: ['status', 'page'].map((name) => ({
      name,
      description: name,
      inputSchema: z.object({ page: z.number() }),
      readOnly: true,
      async execute(input: { page: number }) {
        return { content: [{ type: 'text' as const, text: name === 'status' ? 'running' : `page-${input.page}` }] };
      },
    })),
    adapter: {
      protocol: 'chat',
      async *stream(request) {
        turns++;
        assert.ok(!request.messages.at(-1)?.id.startsWith('ephemeral-tail-loop-guard-'));
        if (turns <= 7) {
          yield { type: 'tool_call_done', id: `status-${turns}`, name: 'status', input: { page: 0 } };
          yield { type: 'tool_call_done', id: `page-${turns}`, name: 'page', input: { page: turns } };
        }
        yield {
          type: 'done',
          stopReason: turns <= 7 ? 'tool_use' : 'end_turn',
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      },
    },
  });
  try {
    assert.equal((await runtime.run({ sessionId, userInput: '逐页读取' })).status, 'completed');
    assert.equal(turns, 8);
  } finally {
    await repo.close();
  }
});

test('工具完成后的让步等待被取消时保留真实结果并立即收尾', async () => {
  const controller = new AbortController();
  let executed = false;
  let waits = 0;
  const { repo, runtime, sessionId } = await createRuntimeFixture({
    ioCheckpoint: () => {
      if (!executed) {
        return;
      }
      if (++waits > 1) {
        throw new Error('Cancelled run must not wait for another time slice');
      }
      return Promise.resolve().then(() => controller.abort());
    },
    tools: [
      {
        name: 'write',
        description: '写入',
        inputSchema: z.object({}),
        async execute() {
          executed = true;
          return { content: [{ type: 'text', text: 'saved successfully' }] };
        },
      },
    ],
    adapter: {
      protocol: 'chat',
      async *stream() {
        yield { type: 'tool_call_done', id: 'write', name: 'write', input: {} };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    },
  });
  try {
    assert.equal((await runtime.run({ sessionId, userInput: '保存', signal: controller.signal })).status, 'cancelled');
    const result = (await repo.getActiveBranchMessages(sessionId))
      .flatMap((message) => message.content)
      .find((block) => block.type === 'tool_result');
    assert.ok(result?.type === 'tool_result');
    assert.equal(result.isError, false);
    assert.match(JSON.stringify(result.content), /saved successfully/);
    assert.equal(waits, 1);
  } finally {
    await repo.close();
  }
});

test('Chat 兼容重发沿用同一笔调用，外层瞬态重试单独记账并保留上游错误', async (t) => {
  const { ChatAdapter } = await import('#agent/model/adapters/chat-adapter.ts');
  for (const transient of [false, true]) {
    const adapter = new ChatAdapter({ apiKey: 'test' });
    const sent: Record<string, unknown>[] = [];
    const error = transient ? '503 service unavailable' : 'Invalid value for prompt_cache_key';
    const completions = {
      async create(params: Record<string, unknown>) {
        sent.push(params);
        if (!transient) {
          throw Object.assign(new Error(error), { status: 400 });
        }
        if (params.prompt_cache_key) {
          throw Object.assign(new Error('Unknown field: prompt_cache_key'), { status: 400 });
        }
        if (sent.length === 2) {
          throw Object.assign(new Error(error), { status: 503 });
        }
        return (async function* () {
          yield {
            choices: [{ delta: { content: '完成' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 1 },
          };
        })();
      },
    };
    Object.assign(adapter, { client: { chat: { completions } } });
    const { repo, runtime, sessionId } = await createRuntimeFixture({
      adapter,
      maxModelRetries: 1,
      sleepFn: async () => {},
    });
    t.after(() => repo.close());
    const result = await runtime.run({ sessionId, userInput: '执行' });
    const { calls, totalUsage } = await repo.queryModelCalls({ sessionId, runId: result.runId });
    assert.equal(result.status, transient ? 'completed' : 'failed');
    assert.deepEqual(
      sent.map((request) => request.prompt_cache_key),
      transient ? [sessionId, undefined, sessionId, undefined] : [sessionId]
    );
    assert.deepEqual(
      calls.map((call) => call.status),
      transient ? ['failed', 'completed'] : ['failed']
    );
    assert.equal(calls[0].error, error);
    assert.equal(calls[0].usage, null);
    assert.equal(totalUsage.inputTokens + totalUsage.outputTokens, transient ? 6 : 0);
    const retries = (await repo.getEventsAfter(0)).filter((event) => event.type === 'model_retry');
    assert.equal(retries.length, transient ? 1 : 0);
    if (!transient) {
      assert.equal((await repo.getRun(result.runId))?.error?.message, error);
    }
  }
});

test('本地事件投递失败不重发模型请求，重试等待期间取消立即停止', async (t) => {
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    let attempts = 0;
    const { repo, runtime, sessionId } = await createRuntimeFixture({
      adapter: {
        protocol: 'chat',
        async *stream() {
          attempts++;
          yield { type: 'text_delta', delta: '草稿' };
        },
      },
      publishEvent(event) {
        if (!cancel && event.type === 'model_stream') {
          throw new Error('投递失败');
        }
      },
      async sleepFn(_ms, signal) {
        if (cancel) {
          controller.abort();
          signal?.throwIfAborted();
        }
      },
    });
    t.after(() => repo.close());
    const result = await runtime.run({ sessionId, userInput: '请求', signal: controller.signal });
    assert.equal(result.status, cancel ? 'cancelled' : 'failed');
    assert.equal(attempts, 1);
    if (!cancel) {
      assert.equal((await repo.getRun(result.runId))?.error?.message, '投递失败');
    }
  }
});

test('慢推理的默认等待窗口覆盖首段排队和思考后的长间隔', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { repo, runtime, sessionId } = await createRuntimeFixture({
    model: 'deepseek-chat',
    maxModelRetries: 0,
    adapter: {
      protocol: 'messages',
      async *stream(request) {
        t.mock.timers.tick(9 * 60_000);
        request.signal?.throwIfAborted();
        yield { type: 'thinking_delta', delta: '推理' };
        t.mock.timers.tick(14 * 60_000);
        request.signal?.throwIfAborted();
        yield { type: 'text_delta', delta: '完成' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 4 } };
      },
    },
  });
  t.after(() => repo.close());
  const run = await runtime.run({ sessionId, userInput: '请求' });
  assert.equal(run.status, 'completed');
  assert.deepEqual((await repo.getActiveBranchMessages(sessionId)).at(-1)?.content, [
    { type: 'thinking', thinking: '推理' },
    { type: 'text', text: '完成' },
  ]);
});

test('502 与本地超时交替时，超时共用三次重试额度，504 仍按网关错误处理', async () => {
  const { createModelRetryPolicy } = await import('#agent/runtime/guards/model-retry.ts');
  const decide = createModelRetryPolicy({});
  const gateway = { code: 'MESSAGES_STREAM_ERROR', status: 504, message: 'Gateway Timeout' };
  const idle = { code: 'MODEL_STREAM_IDLE_TIMEOUT', message: 'idle' };
  assert.equal(decide(idle, true).retry?.attempt, 1);
  assert.equal(decide({ ...gateway, status: 502 }, false).retry?.attempt, 2);
  assert.equal(decide({ code: 'MODEL_TIMEOUT', message: 'timeout' }, false).retry?.attempt, 3);
  assert.equal(decide({ code: 'MODEL_FIRST_TOKEN_TIMEOUT', message: 'first' }, false).retry?.attempt, 4);
  const plan = decide(gateway, false);
  assert.equal(plan.reason, 'server_error');
  assert.equal(plan.retry?.attempt, 5);
  assert.equal(decide(idle, true).retry, undefined);
  assert.equal(createModelRetryPolicy({ maxModelRetries: 0 })(gateway, false).retry, undefined);
  assert.equal(createModelRetryPolicy({})({ ...gateway, retryable: false }, false).retry, undefined);
});

test('网络不可达独立退避一小时，普通网关故障、拒绝连接和备用模型仍按次数重试', async (t) => {
  const { createModelRetryPolicy } = await import('#agent/runtime/guards/model-retry.ts');
  const { readUpstreamError } = await import('#agent/model/upstream-error.ts');
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const decide = createModelRetryPolicy({});
  const offline = readUpstreamError(
    new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' }) }),
    'UPSTREAM_ERROR'
  );
  const gateway = { status: 502, message: 'Bad Gateway' };
  assert.equal(decide(gateway, true).retry?.attempt, 1);
  for (let i = 0; i < 12; i++) {
    const plan = decide(offline, false);
    assert.equal(plan.reason, 'network_unreachable');
    assert.equal(plan.retry?.attempt, i + 2);
    assert.ok(plan.retry && plan.retry.delayMs <= 30_000);
    if (i === 0) {
      assert.ok(plan.retry.delayMs >= 1600 && plan.retry.delayMs <= 2400);
    }
    t.mock.timers.tick(plan.retry.delayMs);
  }
  t.mock.timers.tick(3_600_000);
  assert.equal(decide(offline, false).retry, undefined);
  assert.equal(decide(gateway, false).retry?.attempt, 14);
  const refused = { code: 'ECONNREFUSED', message: 'connection refused' };
  for (let i = 0; i < 8; i++) {
    assert.ok(decide(refused, false).retry);
  }
  assert.equal(decide(refused, false).retry, undefined);
  assert.equal(createModelRetryPolicy({ maxModelRetries: 0 })(offline, false).retry, undefined);
  const primary = createModelRetryPolicy({}, 'with-fallback');
  assert.ok(primary(offline, false).retry);
  const switchModel = primary(offline, false);
  assert.equal(switchModel.retry, undefined);
  assert.equal(switchModel.canFallback, true);
  assert.equal(createModelRetryPolicy({})({ ...offline, status: 502 }, false).reason, 'server_error');
});

test('首段超时与空闲超时均可重试；空闲超时先保存失败的部分消息再在新消息中完成', async (t) => {
  for (const phase of ['first', 'idle'] as const) {
    let attempts = 0;
    const requests: string[] = [];
    const retryReasons: (string | undefined)[] = [];
    const { repo, runtime, sessionId } = await createRuntimeFixture({
      modelFirstTokenTimeoutMs: 20,
      modelStreamIdleTimeoutMs: 20,
      sleepFn: async () => {},
      adapter: {
        protocol: 'chat',
        async *stream(request) {
          requests.push(JSON.stringify(request.messages));
          if (++attempts === 1) {
            if (phase === 'idle') {
              yield { type: 'text_delta', delta: '保留这段' };
            }
            yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 0 } };
            await new Promise<never>(() => undefined);
          }
          yield { type: 'text_delta', delta: '完成' };
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
        },
      },
    });
    t.after(async () => await repo.close());
    runtime.events.on('model_retry', (event) => {
      retryReasons.push(event.error.reason);
    });
    const run = await runtime.run({ sessionId, userInput: '请求' });
    assert.equal(run.status, 'completed');
    assert.equal(attempts, 2);
    assert.deepEqual(retryReasons, phase === 'first' ? ['first_token_timeout'] : ['stream_idle_timeout']);
    assert.equal(requests.length, 2);
    const messages = await repo.getActiveBranchMessages(sessionId);
    assert.equal(messages.at(-1)?.modelOutcome, 'complete');
    assert.deepEqual(messages.at(-1)?.content, [{ type: 'text', text: '完成' }]);
    if (phase === 'idle') {
      const failed = messages.find((message) => message.modelOutcome === 'failed');
      assert.ok(failed);
      assert.deepEqual(failed.content, [{ type: 'text', text: '保留这段' }]);
      assert.ok(!requests[1]?.includes('保留这段'));
    } else {
      assert.equal(
        messages.some((message) => message.modelOutcome === 'failed'),
        false
      );
    }
  }
});

test('区分 SDK 返回的分钟限流、余额不足和请求错误', async () => {
  const { readUpstreamError } = await import('#agent/model/upstream-error.ts');
  const { classifyModelFailure } = await import('#agent/runtime/guards/model-retry.ts');
  const classify = (error: unknown) => classifyModelFailure(readUpstreamError(error, 'MESSAGES_STREAM_ERROR'));
  const limited = classify({
    status: 429,
    message: 'Quota exceeded for requests per minute. Please retry in 12s.',
  });
  assert.equal(limited.reason, 'rate_limit');
  assert.equal(limited.retryAfterMs, 12_000);
  assert.equal(limited.retryable, true);
  assert.equal(classify({ status: 429, type: 'insufficient_quota', message: '已用完' }).reason, 'quota_exhausted');
  assert.equal(classify({ errorCode: 'invalid_api_key', message: '无法访问' }).retryable, false);
  assert.equal(classify({ status: 502, error: { retryable: false }, message: '网关拒绝' }).retryable, false);
});

test('余额耗尽不可重试，瞬态限流遵守封顶的 Retry-After', async (t) => {
  for (const quota of [true, false]) {
    let attempts = 0;
    const backoff: number[] = [];
    const reasons: (string | undefined)[] = [];
    const { repo, runtime, sessionId } = await createRuntimeFixture({
      maxRetryDelayMs: 30,
      sleepFn: async (ms) => {
        backoff.push(ms);
      },
      adapter: {
        protocol: 'chat',
        async *stream() {
          if (++attempts === 1) {
            throw Object.assign(new Error(quota ? 'insufficient_quota' : 'rate limit'), {
              status: 429,
              headers: { 'retry-after': '300' },
            });
          }
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
        },
      },
    });
    t.after(async () => await repo.close());
    runtime.events.on('model_retry', (event) => {
      reasons.push(event.error.reason);
    });
    const run = await runtime.run({ sessionId, userInput: '请求' });
    assert.equal(run.status, quota ? 'failed' : 'completed');
    assert.equal(attempts, quota ? 1 : 2);
    assert.deepEqual(backoff, quota ? [] : [30]);
    assert.deepEqual(reasons, quota ? [] : ['rate_limit']);
    if (quota) {
      assert.equal((await repo.getRun(run.runId))?.error?.reason, 'quota_exhausted');
    }
  }
});

test('@guardrail 半截工具从不执行，下一轮可重新规划，二次截断明确失败', async (t) => {
  for (const repeated of [false, true]) {
    let turns = 0;
    let executions = 0;
    const recoveries: string[] = [];
    const { repo, runtime, sessionId } = await createRuntimeFixture({
      tools: [
        {
          name: 'write',
          description: 'Write',
          inputSchema: z.object({}),
          async execute() {
            executions++;
            return { content: [] };
          },
        },
      ],
      adapter: {
        protocol: 'chat',
        async *stream(request) {
          turns++;
          if (turns === 2) {
            assert.equal(executions, 0);
            assert.match(JSON.stringify(request.messages.at(-1)?.content), /所有工具调用均未执行/);
          }
          if (turns === 1 || repeated) {
            yield { type: 'tool_call_start', id: `cut-${turns}`, name: 'write' };
            yield { type: 'done', stopReason: 'max_tokens', usage: { inputTokens: 1, outputTokens: 1 } };
          } else if (turns === 2) {
            yield { type: 'tool_call_done', id: 'complete', name: 'write', input: {} };
            yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
          } else {
            yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
          }
        },
      },
    });
    t.after(async () => await repo.close());
    runtime.events.on('model_recovery', (event) => {
      recoveries.push(event.reason);
    });
    const run = await runtime.run({ sessionId, userInput: '请求' });
    assert.equal(run.status, repeated ? 'failed' : 'completed');
    assert.equal(turns, repeated ? 2 : 3);
    assert.equal(executions, repeated ? 0 : 1);
    assert.deepEqual(recoveries, ['truncated_tool_call']);
    const history = (await repo.getActiveBranchMessages(sessionId)).flatMap((message) => message.content);
    assert.ok(history.some((block) => block.type === 'tool_result' && block.toolCallId === 'cut-1' && block.isError));
    if (repeated) {
      assert.equal((await repo.getRun(run.runId))?.error?.code, 'MODEL_OUTPUT_LIMIT_EXCEEDED');
    }
  }
});

test('默认重试 10 次，按指数退避并尊重 Retry-After，余额耗尽时直接切换备用模型', async (t) => {
  const { computeRetryDelayMs } = await import('#agent/runtime/guards/model-retry.ts');
  const fixedRand = () => 0.5;
  assert.deepEqual(
    [0, 1, 2, 3, 9].map((attempt) => computeRetryDelayMs(attempt, undefined, undefined, fixedRand)),
    [2000, 4000, 8000, 10000, 10000]
  );
  assert.equal(computeRetryDelayMs(1, undefined, undefined, fixedRand, 1), 4000);
  assert.equal(computeRetryDelayMs(1, undefined, undefined, fixedRand, 60_000), 60_000);
  assert.equal(computeRetryDelayMs(1, undefined, undefined, fixedRand, 3_600_000), 900_000);

  let primaryCalls = 0;
  const delays: number[] = [];
  const f1 = await createRuntimeFixture({
    sleepFn: async (ms) => {
      delays.push(ms);
    },
    adapter: {
      protocol: 'chat',
      stream() {
        primaryCalls++;
        const err = Object.assign(new Error('503 service unavailable'), { status: 503 });
        return {
          [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(err) }),
        };
      },
    },
  });
  t.after(async () => await f1.repo.close());
  const r1 = await f1.runtime.run({ sessionId: f1.sessionId, userInput: '重试阶梯' });
  assert.equal(r1.status, 'failed');
  assert.equal(primaryCalls, 11);
  assert.equal(delays.length, 10);
  assert.ok(delays[0]! >= 1600 && delays[0]! <= 2400);
  assert.ok(delays.slice(3).every((delay) => delay >= 8000 && delay <= 12000));

  // quota_exhausted 配有备胎：主模型只试 1 次不重试，直接切换备胎完成
  let quotaPrimaryCalls = 0;
  let backupCalls = 0;
  const fallbackEvents: string[] = [];
  const f2 = await createRuntimeFixture({
    sleepFn: async () => {},
    adapter: {
      protocol: 'chat',
      stream() {
        quotaPrimaryCalls++;
        const err = Object.assign(new Error('quota_exhausted'), { status: 429 });
        return {
          [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(err) }),
        };
      },
    },
    resolveFallbackModel: () => ({
      model: 'backup-model',
      reasoningEffort: 'off',
      adapter: {
        protocol: 'messages',
        async *stream() {
          backupCalls++;
          yield { type: 'text_delta', delta: 'from backup' };
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 2 } };
        },
      },
    }),
  });
  t.after(async () => await f2.repo.close());
  f2.runtime.events.on('model_fallback', (ev) => {
    fallbackEvents.push(`${ev.fromModel}->${ev.toModel}`);
  });
  const r2 = await f2.runtime.run({ sessionId: f2.sessionId, userInput: '配额耗尽切备胎' });
  assert.equal(r2.status, 'completed');
  assert.equal(quotaPrimaryCalls, 1);
  assert.equal(backupCalls, 1);
  assert.deepEqual(fallbackEvents, ['test->backup-model']);
});

test('默认重试读流中断、未完成流和未知上游错误，已输出的思考与文本先存为失败消息', async (t) => {
  const scenarios: Array<{
    name: string;
    reason: string;
    code: string;
    draft: string;
    fail: () => AsyncGenerator<ModelStreamEvent>;
  }> = [
    {
      name: 'unknown-error',
      reason: 'unknown',
      code: 'MODEL_STREAM_ERROR',
      draft: '半截回答',
      async *fail() {
        yield { type: 'thinking_delta', delta: '未完成的思考' };
        yield { type: 'text_delta', delta: '半截回答' };
        throw new Error('provider blew up unexpectedly');
      },
    },
    {
      name: 'upstream-aborted',
      reason: 'stream_interrupted',
      code: 'MODEL_STREAM_INCOMPLETE',
      draft: '未完成回答',
      async *fail() {
        yield { type: 'text_delta', delta: '未完成回答' };
        yield { type: 'done', stopReason: 'aborted', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    },
    {
      name: 'gateway-error',
      reason: 'server_error',
      code: 'MODEL_STREAM_ERROR',
      draft: '未完成回答',
      async *fail() {
        yield { type: 'text_delta', delta: '未完成回答' };
        yield {
          type: 'error',
          error: { code: 'MESSAGES_STREAM_ERROR', status: 502, message: '上游连接失败或响应不完整', retryable: true },
        };
      },
    },
    {
      name: 'no-done',
      reason: 'stream_interrupted',
      code: 'MODEL_STREAM_INCOMPLETE',
      draft: '未完成回答',
      async *fail() {
        yield { type: 'text_delta', delta: '未完成回答' };
      },
    },
  ];
  for (const scenario of scenarios) {
    let attempts = 0;
    const requests: string[] = [];
    const retries: Array<{ code?: string; reason?: string }> = [];
    const { repo, runtime, sessionId } = await createRuntimeFixture({
      sleepFn: async () => {},
      adapter: {
        protocol: 'chat',
        async *stream(request) {
          requests.push(JSON.stringify(request.messages));
          if (++attempts === 1) {
            yield* scenario.fail();
            return;
          }
          yield { type: 'text_delta', delta: '重试成功' };
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 1 } };
        },
      },
    });
    t.after(async () => await repo.close());
    runtime.events.on('model_retry', (event) => {
      retries.push({ code: event.error.code, reason: event.error.reason });
    });
    const run = await runtime.run({ sessionId, userInput: '请求' });
    assert.equal(run.status, 'completed');
    assert.equal(attempts, 2);
    assert.deepEqual(retries, [{ code: scenario.code, reason: scenario.reason }]);
    assert.equal(requests.length, 2);
    assert.ok(!requests[1]?.includes(scenario.draft));
    const messages = await repo.getActiveBranchMessages(sessionId);
    const failed = messages.filter((message) => message.modelOutcome === 'failed');
    assert.equal(failed.length, 1);
    if (scenario.name === 'unknown-error') {
      assert.deepEqual(failed[0]?.content, [
        { type: 'thinking', thinking: '未完成的思考' },
        { type: 'text', text: '半截回答' },
      ]);
    } else {
      assert.deepEqual(failed[0]?.content, [{ type: 'text', text: '未完成回答' }]);
    }
    assert.equal(messages.at(-1)?.modelOutcome, 'complete');
    assert.deepEqual(messages.at(-1)?.content, [{ type: 'text', text: '重试成功' }]);
  }
});

test('已输出内容后失败不切换备用模型，耗尽重试或不可重试时保留失败消息', async (t) => {
  for (const scenario of [
    { name: 'exhausted', retryable: true, expectedAttempts: 2, reason: 'server_error' },
    { name: 'non-retryable', retryable: false, expectedAttempts: 1, reason: 'client_error' },
  ] as const) {
    let primaryAttempts = 0;
    let backupAttempts = 0;
    const retries: number[] = [];
    const fallbackEvents: string[] = [];
    const { repo, runtime, sessionId } = await createRuntimeFixture({
      maxModelRetries: 1,
      sleepFn: async () => {},
      adapter: {
        protocol: 'chat',
        async *stream() {
          primaryAttempts++;
          yield { type: 'text_delta', delta: '半截内容' };
          yield {
            type: 'error',
            error: scenario.retryable
              ? { code: 'UNAVAILABLE', message: '503 Service Unavailable', retryable: true }
              : { code: 'INVALID_REQUEST', message: '400 invalid_request', retryable: false },
          };
        },
      },
      resolveFallbackModel: () => ({
        model: 'backup',
        reasoningEffort: 'off',
        adapter: {
          protocol: 'messages',
          async *stream() {
            backupAttempts++;
            yield { type: 'text_delta', delta: '备用完成' };
            yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
          },
        },
      }),
    });
    t.after(async () => await repo.close());
    runtime.events.on('model_retry', (event) => {
      retries.push(event.attempt);
    });
    runtime.events.on('model_fallback', (event) => {
      fallbackEvents.push(event.toModel);
    });
    const run = await runtime.run({ sessionId, userInput: '请求' });
    assert.equal(run.status, 'failed');
    assert.equal(primaryAttempts, scenario.expectedAttempts);
    assert.equal(retries.length, scenario.retryable ? 1 : 0);
    assert.equal(backupAttempts, 0);
    assert.deepEqual(fallbackEvents, []);
    const record = await repo.getRun(run.runId);
    assert.equal(record?.error?.code, 'MODEL_STREAM_ERROR');
    assert.equal(record?.error?.reason, scenario.reason);
    const assistant = (await repo.getActiveBranchMessages(sessionId)).filter((message) => message.role === 'assistant');
    assert.equal(assistant.length, scenario.expectedAttempts);
    assert.ok(assistant.every((message) => message.modelOutcome === 'failed'));
    assert.ok(
      assistant.every((message) => message.content.some((block) => block.type === 'text' && block.text === '半截内容'))
    );
  }
});

test('同一轮先输出工具再遇 502 仍用原模型，重用调用 ID 也只执行已完成的那次', async (t) => {
  const requests: string[] = [];
  const inputs: string[] = [];
  const { repo, runtime, sessionId } = await createRuntimeFixture({
    resolveFallbackModel: () => assert.fail('已有输出不能切换备用模型'),
    sleepFn: async () => {},
    tools: [
      {
        name: 'lookup',
        description: '查询',
        inputSchema: z.object({ query: z.string() }),
        async execute(input) {
          inputs.push(input.query);
          return { content: [{ type: 'text', text: '已查询' }] };
        },
      },
    ],
    adapter: {
      protocol: 'messages',
      async *stream(request) {
        requests.push(JSON.stringify(request.messages));
        if (requests.length === 2) {
          throw Object.assign(new Error('Bad Gateway'), { status: 502 });
        }
        if (requests.length <= 3) {
          const query = requests.length === 1 ? '失败参数' : '有效参数';
          yield { type: 'tool_call_done', id: 'same-id', name: 'lookup', input: { query } };
          if (requests.length === 3) {
            yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 2, outputTokens: 1 } };
          }
          return;
        }
        yield { type: 'text_delta', delta: '完成' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 1 } };
      },
    },
  });
  t.after(() => repo.close());
  const run = await runtime.run({ sessionId, userInput: '请求' });
  assert.equal(run.status, 'completed');
  assert.deepEqual(inputs, ['有效参数']);
  assert.equal(requests.length, 4);
  assert.ok(requests.every((messages) => !messages.includes('失败参数')));
  assert.match(requests[3]!, /已查询/);
  const { calls } = await repo.queryModelCalls({ sessionId, runId: run.runId });
  assert.deepEqual(
    calls.map((call) => call.status),
    ['failed', 'failed', 'completed', 'completed']
  );
});

test('重试前提交的失败部分消息保留 tool_call，但不登记待补齐工具结果', async (t) => {
  let attempts = 0;
  let executions = 0;
  const { repo, runtime, sessionId } = await createRuntimeFixture({
    maxModelRetries: 1,
    sleepFn: async () => {},
    tools: [
      {
        name: 'lookup',
        description: '查询',
        inputSchema: z.object({}),
        async execute() {
          executions++;
          return { content: [] };
        },
      },
    ],
    adapter: {
      protocol: 'chat',
      async *stream() {
        if (++attempts === 1) {
          yield { type: 'tool_call_done', id: 'draft-call', name: 'lookup', input: {} };
          yield {
            type: 'error',
            error: { code: 'UNAVAILABLE', message: '503 Service Unavailable', retryable: true },
          };
          return;
        }
        yield {
          type: 'error',
          error: { code: 'INVALID_REQUEST', message: '400 invalid_request', retryable: false },
        };
      },
    },
  });
  t.after(async () => await repo.close());
  const run = await runtime.run({ sessionId, userInput: '请求' });
  assert.equal(run.status, 'failed');
  assert.equal(attempts, 2);
  assert.equal(executions, 0);
  const messages = await repo.getActiveBranchMessages(sessionId);
  const failed = messages.filter((message) => message.modelOutcome === 'failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.content.length, 1);
  const block = failed[0]?.content[0];
  assert.equal(block?.type, 'tool_call');
  if (block?.type === 'tool_call') {
    assert.equal(block.id, 'draft-call');
    assert.equal(block.name, 'lookup');
  }
  assert.equal(
    messages.some((message) => message.role === 'tool'),
    false
  );
});

test('Structured Output 允许工具循环，仅校验最终非工具回复，失败返回稳定错误码', async (t) => {
  const { z } = await import('zod');
  const { createAgentKernel, defineTool, toolResult, zodOutputSchema } = await import('#agent/index.ts');
  const { runSchema } = await import('#server/routes/schemas.ts');

  const outputSchema = zodOutputSchema(
    'order_summary',
    z
      .object({
        orderId: z.string().min(1),
        total: z.number().nonnegative(),
        items: z.array(z.string()).min(1),
      })
      .strict()
  );

  assert.throws(() => zodOutputSchema('bad name!', z.object({ a: z.string() })), /outputSchema\.name/);
  const { validateStructuredOutputText, validateOutputSchemaDefinition } = await import(
    '#agent/runtime/guards/structured-output.ts'
  );
  const referenced = {
    name: 'rule',
    schema: {
      $defs: { positive: { type: 'integer', minimum: 1 } },
      allOf: [{ $ref: '#/$defs/positive' }, { not: { const: 2 } }],
    },
  };
  assert.equal(validateStructuredOutputText('0', referenced).ok, false);
  assert.equal(validateStructuredOutputText('2', referenced).ok, false);
  assert.equal(validateStructuredOutputText('3', referenced).ok, true);
  assert.ok(validateOutputSchemaDefinition({ name: 'bad', schema: { type: 'string', pattern: '[' } }));
  assert.equal(runSchema.safeParse({ input: 'hi', outputSchema }).success, true);
  assert.equal(runSchema.safeParse({ input: 'hi', outputSchema: { name: 'bad name', schema: {} } }).success, false);

  const seenOutputSchemas: Array<string | undefined> = [];
  let turn = 0;
  const tool = defineTool({
    name: 'lookup_order',
    description: '查询订单详情',
    schema: z.object({ id: z.string() }),
    readOnly: true,
    async execute(args) {
      return toolResult.json({ orderId: args.id, total: 99, items: ['book'] });
    },
  });

  const kernel = await createAgentKernel({
    profile: 'minimal',
    tools: [tool],
    models: [
      {
        key: 'ok-model',
        modelId: 'ok-model',
        protocol: 'chat',
        adapter: {
          protocol: 'chat',
          async *stream(req) {
            seenOutputSchemas.push(req.outputSchema?.name);
            turn++;
            if (turn === 1) {
              // 第 1 轮发起工具调用，不校验结构化输出
              yield { type: 'text_delta', delta: '先查询订单' };
              yield { type: 'tool_call_start', id: 'tc-1', name: 'lookup_order' };
              yield { type: 'tool_call_done', id: 'tc-1', name: 'lookup_order', input: { id: 'ORD-1' } };
              yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } };
              return;
            }
            yield { type: 'text_delta', delta: JSON.stringify({ orderId: 'ORD-1', total: 99, items: ['book'] }) };
            yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 8 } };
          },
        },
      },
      {
        key: 'bad-json-model',
        modelId: 'bad-json-model',
        protocol: 'chat',
        adapter: {
          protocol: 'chat',
          async *stream() {
            yield { type: 'text_delta', delta: '这不是合法 JSON' };
            yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 5 } };
          },
        },
      },
      {
        key: 'schema-mismatch-model',
        modelId: 'schema-mismatch-model',
        protocol: 'chat',
        adapter: {
          protocol: 'chat',
          async *stream() {
            // 缺少 items 且带未允许的 extra 字段
            yield { type: 'text_delta', delta: JSON.stringify({ orderId: 'ORD-2', total: 10, extra: true }) };
            yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 5 } };
          },
        },
      },
    ],
  });
  t.after(async () => {
    await kernel.close();
  });

  const s1 = await kernel.service.createSession('structured-ok');
  const r1 = await (await kernel.service.startRun(s1.id, { modelKey: 'ok-model', input: '查 ORD-1', outputSchema }))
    .completion;
  assert.equal(r1.status, 'completed');
  assert.deepEqual(seenOutputSchemas, ['order_summary', 'order_summary']);

  // 非法 JSON -> STRUCTURED_OUTPUT_INVALID
  const s2 = await kernel.service.createSession('structured-bad-json');
  const r2 = await (await kernel.service.startRun(s2.id, { modelKey: 'bad-json-model', input: 'hi', outputSchema }))
    .completion;
  assert.equal(r2.status, 'failed');
  assert.equal((await kernel.service.getRun(r2.runId))?.error?.code, 'STRUCTURED_OUTPUT_INVALID');

  // JSON 结构违反 Schema -> STRUCTURED_OUTPUT_INVALID
  const s3 = await kernel.service.createSession('structured-mismatch');
  const r3 = await (
    await kernel.service.startRun(s3.id, {
      modelKey: 'schema-mismatch-model',
      input: 'hi',
      outputSchema,
    })
  ).completion;
  assert.equal(r3.status, 'failed');
  assert.equal((await kernel.service.getRun(r3.runId))?.error?.code, 'STRUCTURED_OUTPUT_INVALID');

  // 非法 outputSchema 声明 -> 入口同步拒绝 INVALID_OUTPUT_SCHEMA
  await assert.rejects(
    async () =>
      await kernel.service.startRun(s3.id, {
        modelKey: 'ok-model',
        input: 'hi',
        outputSchema: { name: 'invalid name', schema: { type: 'object' } },
      }),
    (err: unknown) =>
      err instanceof Error && 'code' in err && (err as { code: string }).code === 'INVALID_OUTPUT_SCHEMA'
  );
});
