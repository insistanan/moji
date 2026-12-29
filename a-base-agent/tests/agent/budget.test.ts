import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { AgentRuntime } from '#agent/runtime/loop/agent-loop.ts';
import { estimateModelRequestTokens } from '#agent/runtime/context/context-window.ts';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import { AgentService } from '#agent/application/service/agent-service.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import type { ModelCallRecord, ToolDefinition } from '#agent/protocol/types.ts';
import { createRuntimeFixture, approvedIncrement, type TestState } from '#tests/agent-fixtures.ts';

test('Text output limits allow two continuations, but disabled tool recovery and total-budget limits do not', async () => {
  for (const variant of ['completed', 'repeated', 'tool', 'budget'] as const) {
    let calls = 0;
    const { repo, runtime, sessionId } = await createRuntimeFixture({
      maxTokens: variant === 'budget' ? 1000 : 100,
      maxTruncatedToolRecoveries: 0,
      maxTotalTokens: variant === 'budget' ? 300 : 2000,
      tools: [approvedIncrement],
      approvalHandler: async () => true,
      adapter: {
        protocol: 'chat',
        async *stream(request) {
          calls++;
          if (calls > 1) {
            assert.match(
              JSON.stringify(request.messages.at(-1)?.content),
              /不要重复已有文本，也不要重复执行已经执行过的工具/
            );
          }
          if (variant === 'tool') {
            yield { type: 'tool_call_done', id: 'truncated-write', name: 'approved_increment', input: {} };
          } else {
            yield { type: 'text_delta', delta: `Part ${calls}` };
          }
          yield {
            type: 'done',
            stopReason: variant === 'completed' && calls === 3 ? 'end_turn' : 'max_tokens',
            usage: { inputTokens: 10, outputTokens: variant === 'tool' ? 100 : 10 },
          };
        },
      },
    });
    try {
      assert.equal(
        (await runtime.run({ sessionId, userInput: 'Explain' })).status,
        variant === 'completed' ? 'completed' : 'failed'
      );
      assert.equal(calls, variant === 'tool' || variant === 'budget' ? 1 : 3);
      assert.equal((await repo.getDomainState(sessionId)).counter, 0);
      if (variant !== 'completed') {
        assert.equal(
          (await repo.getRuns(sessionId))[0].error?.code,
          variant === 'budget' ? 'TOKEN_BUDGET_EXCEEDED' : 'MODEL_OUTPUT_LIMIT_EXCEEDED'
        );
      }
      if (variant === 'tool') {
        assert.ok(
          (await repo.getActiveBranchMessages(sessionId))
            .at(-1)
            ?.content.some(
              (block) => block.type === 'tool_result' && block.toolCallId === 'truncated-write' && block.isError
            )
        );
      }
    } finally {
      await repo.close();
    }
  }
});

test('断流后预算不够重发时保留草稿，不通知重试也不等待', async (t) => {
  const { repo, runtime, sessionId } = await createRuntimeFixture({
    maxTotalTokens: 1000,
    sleepFn: async () => assert.fail('预算已耗尽'),
    adapter: {
      protocol: 'messages',
      async *stream() {
        yield { type: 'text_delta', delta: '半截回复' };
        yield { type: 'usage', usage: { inputTokens: 990, outputTokens: 10 } };
      },
    },
  });
  t.after(() => repo.close());
  const run = await runtime.run({ sessionId, userInput: '请求' });
  assert.equal((await repo.getRun(run.runId))?.error?.code, 'TOKEN_BUDGET_EXCEEDED');
  assert.equal((await repo.queryModelCalls({ sessionId })).calls.length, 1);
  assert.equal(
    (await repo.getEventsAfter(0)).some((event) => event.type === 'model_retry'),
    false
  );
  const draft = (await repo.getActiveBranchMessages(sessionId)).at(-1);
  assert.equal(draft?.modelOutcome, 'failed');
  assert.deepEqual(draft?.content, [{ type: 'text', text: '半截回复' }]);
});

test('运行期间调整配置的预算上限从下次运行起生效', async (t) => {
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  t.after(async () => await repo.close());
  const sessionId = 'budget-snapshot';
  await repo.ensureSession(sessionId, { counter: 0 });
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream() {
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1 } };
    },
  };
  const config = { repo, model: 'test', adapter, tools: [], buildSystemPrompts: () => [], maxTotalTokens: 1000 };
  const runtime = new AgentRuntime(config);
  runtime.events.on('run_started', () => {
    config.maxTotalTokens = 1;
  });
  assert.equal((await runtime.run({ sessionId, userInput: '第一条消息' })).status, 'completed');
  const next = await runtime.run({ sessionId, userInput: '第二条消息' });
  assert.equal(next.status, 'failed');
  assert.equal((await repo.getRun(next.runId))?.error?.code, 'TOKEN_BUDGET_EXCEEDED');
});

test('Missing and partial usage consume estimated budget and never create a context measurement', async () => {
  for (const variant of ['missing', 'partial', 'incomplete-final'] as const) {
    let calls = 0;
    const records: ModelCallRecord[] = [];
    const { repo, runtime, sessionId } = await createRuntimeFixture({
      maxTokens: 50,
      maxTotalTokens: variant === 'missing' ? 200 : 100,
      tools: [
        {
          name: 'read',
          description: 'Read',
          inputSchema: z.object({}),
          async execute() {
            return { content: [{ type: 'text', text: 'Small result' }] };
          },
        },
      ],
      adapter: {
        protocol: 'chat',
        async *stream() {
          calls++;
          if (variant === 'missing') {
            yield { type: 'tool_call_done', id: 'read-' + calls, name: 'read', input: {} };
          } else {
            yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 0 } };
            yield { type: 'text_delta', delta: 'x'.repeat(300) };
          }
          yield {
            type: 'done',
            stopReason: variant === 'missing' ? 'tool_use' : 'end_turn',
            usage: { inputTokens: variant === 'incomplete-final' ? 10 : 0, outputTokens: 0 },
            usageReported: variant === 'incomplete-final',
          };
        },
      },
    });
    runtime.events.on('model_call_finished', (event) => {
      records.push(event.call);
    });
    try {
      assert.equal((await runtime.run({ sessionId, userInput: 'Read' })).status, 'failed');
      assert.equal((await repo.getRuns(sessionId))[0].error?.code, 'TOKEN_BUDGET_EXCEEDED');
      assert.ok(calls > 0 && calls < 6);
      assert.ok(records.every((record) => record.usageComplete === false && record.estimatedOutputTokens > 0));
      if (variant === 'missing') {
        assert.ok(records.every((record) => record.usage === null));
      } else {
        assert.equal(records[0].usage!.inputTokens, 10);
      }
      assert.equal((await repo.getActiveBranchMessages(sessionId)).at(-1)?.contextMeasurement, undefined);
    } finally {
      await repo.close();
    }
  }
});

test('审批在线与重启续跑按同一预算扣除缺报重试，跨页恢复不把估算计入实报', async () => {
  for (const maxTotalTokens of [1000, 650, 0]) {
    for (const restart of [false, true]) {
      const repo = new SqliteSessionRepository<TestState>(':memory:');
      const sessionId = 'approval-budget';
      await repo.ensureSession(sessionId, { counter: 0 });
      let attempts = 0;
      const adapter: ModelAdapter = {
        protocol: 'chat',
        async *stream() {
          if (++attempts === 1) {
            throw new Error('503 service unavailable');
          }
          if (attempts === 2) {
            yield { type: 'tool_call_done', id: 'inc', name: approvedIncrement.name, input: {} };
            yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 190, outputTokens: 10 } };
            return;
          }
          yield { type: 'text_delta', delta: '完成' };
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 4, outputTokens: 2 } };
        },
      };
      const open = () =>
        new AgentService({
          repo,
          createInitialState: () => ({ counter: 0 }),
          resolveModel: () => ({ adapter, model: 'test', reasoningEffort: 'off' }),
          hooks: {
            beforeModelRequest({ request }) {
              // 每轮输入都估算为 300 token，工具描述变化不应改变预算边界。
              const padding = 300 - estimateModelRequestTokens(request) - 4;
              return { ...request, systemPrompts: [{ text: 'A'.repeat(padding * 3) }] };
            },
          },
          runtime: {
            tools: [approvedIncrement],
            buildSystemPrompts: () => [],
            maxTokens: 1000,
            maxTotalTokens,
            maxModelRetries: 1,
            sleepFn: async () => {},
          },
        });
      let service = open();
      try {
        const pending = new Promise<void>((resolve) => {
          service.events.on('tool_approval_requested', () => resolve());
        });
        const run = await service.startRun(sessionId, { input: '增加' });
        await Promise.race([
          pending,
          run.completion.then(({ status }) => assert.fail(`审批前运行已结束，状态为 ${status}`)),
        ]);
        const query = repo.queryModelCalls.bind(repo);
        const filter = { sessionId, runId: run.runId };
        const before = await query(filter);
        assert.equal(before.calls.length, 2);
        assert.equal(before.calls[0].usage, null);
        assert.equal(before.calls[0].estimatedInputTokens, 300);
        assert.equal(before.calls[0].estimatedOutputTokens, 0);
        assert.equal(before.totalUsage.inputTokens + before.totalUsage.outputTokens, 200);
        if (restart) {
          await service.close({ preservePendingApprovals: true });
          assert.equal((await run.completion).status, 'waiting_approval');
          // 旧快照只保存工具轮次和模型选择，预算全部来自调用日志。
          const snapshot = await repo.getPendingApproval(run.runId);
          assert.ok(snapshot);
          await repo.savePendingApproval({
            ...snapshot,
            resumeContext: { turnIndex: 0, modelSelection: {} },
          });
          // 仓储限制每页一条，迫使恢复路径使用游标，汇总仍覆盖完整筛选范围。
          repo.queryModelCalls = (options) => query({ ...options, limit: 1 });
          service = open();
        }
        const finished = new Promise<void>((resolve) => {
          service.events.on('run_finished', () => resolve());
        });
        await service.approveTool(run.runId, 'inc', true);
        await finished;
        const record = await repo.getRun(run.runId);
        assert.ok(record?.totalUsage);
        const actual = record.totalUsage.inputTokens + record.totalUsage.outputTokens;
        if (maxTotalTokens === 650) {
          assert.equal(record.error?.code, 'TOKEN_BUDGET_EXCEEDED');
          assert.equal(attempts, 2);
          assert.equal(actual, 200);
        } else {
          assert.equal(record.status, 'completed');
          assert.equal(actual, 206);
          const last = (await query(filter)).calls[2];
          assert.equal(last.estimatedInputTokens, 300);
          assert.equal(last.maxOutputTokens, maxTotalTokens ? 500 - last.estimatedInputTokens : 1000);
        }
      } finally {
        await service.close();
        await repo.close();
      }
    }
  }
});

test('Output defaults respect model capabilities and stay stable in large windows', async () => {
  const { modelInputBudget, fitOutputTokens, estimateModelRequestTokens } = await import(
    '#agent/runtime/context/context-window.ts'
  );
  const { MessagesAdapter } = await import('#agent/model/adapters/messages-adapter.ts');
  assert.equal(modelInputBudget(10000, undefined, { reserveTokens: 2000 }), 8000);
  assert.equal(modelInputBudget(10000, undefined, { reserveRatio: 0.15 }), 8500);
  assert.throws(() => modelInputBudget(10000, undefined, { reserveTokens: 10000 }), /leave room/);
  assert.equal(fitOutputTokens(100, 1000, { tokens: 1000, measuredTokens: 1000, estimatedTokens: 0 }), 0);
  assert.equal(fitOutputTokens(1_000_000, 2_000_000, { tokens: 0, measuredTokens: 0, estimatedTokens: 0 }), 256_000);
  const messagesAdapter = new MessagesAdapter({ apiKey: 'test' });
  const scenarios: Array<{
    contextWindow?: number;
    capacity?: number;
    thinking: boolean;
    expected?: number;
    maxTotalTokens?: number;
  }> = [
    { contextWindow: 100000, capacity: 1000, thinking: false, expected: 1000 },
    { contextWindow: 100000, capacity: 32000, thinking: false, expected: 32000 },
    { contextWindow: 1000000, capacity: 64000, thinking: false, expected: 64000 },
    { contextWindow: 1000000, thinking: false, expected: 32000 },
    { contextWindow: 1000000, thinking: true, expected: 24576 },
    { thinking: false, maxTotalTokens: 100 },
  ];
  for (const scenario of scenarios) {
    const { repo, runtime, sessionId } = await createRuntimeFixture({
      maxOutputTokens: scenario.capacity,
      contextWindow: scenario.contextWindow,
      maxTotalTokens: scenario.maxTotalTokens,
      adapter: {
        protocol: 'chat',
        defaultMaxTokens: scenario.thinking ? (request) => messagesAdapter.defaultMaxTokens(request) : undefined,
        async *stream(request) {
          assert.equal(
            request.maxTokens,
            scenario.maxTotalTokens === undefined
              ? scenario.expected
              : scenario.maxTotalTokens - estimateModelRequestTokens(request)
          );
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5 } };
        },
      },
    });
    try {
      assert.equal((await runtime.run({ sessionId, userInput: 'Hello', reasoningEffort: 'high' })).status, 'completed');
    } finally {
      await repo.close();
    }
  }
});

test('An in-run summary consumes the same budget and blocks the following inference when exhausted', async () => {
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('service-test', { counter: 0 });
  for (let turn = 1; turn <= 2; turn++) {
    for (const role of ['user', 'assistant'] as const) {
      await repo.appendMessage({
        id: `${role}-${turn}`,
        sessionId: 'service-test',
        role,
        content: [{ type: 'text', text: 'A'.repeat(900) }],
        createdAt: turn,
      });
    }
  }
  let primaryCalls = 0;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      if (request.systemPrompts.some((prompt) => prompt.text.includes('## 目标'))) {
        yield { type: 'text_delta', delta: 'Valid completed summary' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1950, outputTokens: 50 } };
      } else {
        primaryCalls++;
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 1 } };
      }
    },
  };
  const service = new AgentService({
    repo,
    createInitialState: () => ({ counter: 0 }),
    resolveModel: () => ({
      adapter,
      model: 'test',
      contextWindow: 10000,
      autoCompactThreshold: 0.1,
      reasoningEffort: 'off',
    }),
    runtime: { tools: [], maxTotalTokens: 2000, buildSystemPrompts: () => [], contextPolicy: { keepRecentTokens: 0 } },
  });
  try {
    const started = await service.startRun('service-test', { input: 'Continue' });
    assert.equal((await started.completion).status, 'failed');
    assert.equal(primaryCalls, 0);
    assert.equal((await repo.getRuns('service-test'))[0].error?.code, 'TOKEN_BUDGET_EXCEEDED');
    assert.equal((await repo.getRuns('service-test'))[0].totalUsage!.inputTokens, 1950);
    const calls = (await service.queryModelCalls({ runId: started.runId })).calls;
    assert.equal(calls.length, 1);
    assert.equal(calls[0].kind, 'compaction');
  } finally {
    await service.close();
    await repo.close();
  }
});

test('审批恢复重建运行内压缩的部分上报预算，排除同会话其他运行', async () => {
  const sessionId = 'summary-approval';
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession(sessionId, { counter: 0 });
  for (const id of ['user-1', 'assistant-1', 'user-2', 'assistant-2']) {
    await repo.appendMessage({
      id,
      sessionId,
      role: id.startsWith('user') ? 'user' : 'assistant',
      content: [{ type: 'text', text: 'A'.repeat(900) }],
      createdAt: 1,
    });
  }
  const maxTotalTokens = 6000;
  let primaryCalls = 0;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      if (!request.tools.length) {
        yield { type: 'text_delta', delta: '摘要内容' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 0 } };
      } else if (++primaryCalls === 1) {
        yield { type: 'tool_call_done', name: approvedIncrement.name, id: 'inc', input: {} };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 190, outputTokens: 10 } };
      } else {
        yield { type: 'text_delta', delta: '完成' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1 } };
      }
    },
  };
  const open = () =>
    new AgentService({
      repo,
      createInitialState: () => ({ counter: 0 }),
      resolveModel: () => ({
        adapter,
        model: 'test',
        reasoningEffort: 'off',
        contextWindow: 10000,
        autoCompactThreshold: 0.1,
      }),
      runtime: {
        tools: [approvedIncrement],
        maxTotalTokens,
        buildSystemPrompts: () => [],
        contextPolicy: { keepRecentTokens: 0 },
      },
    });
  let service = open();
  try {
    const pending = new Promise<void>((resolve) => {
      service.events.on('tool_approval_requested', () => resolve());
    });
    const run = await service.startRun(sessionId, { input: '增加' });
    await Promise.race([
      pending,
      run.completion.then(({ status }) => assert.fail(`审批前运行已结束，状态为 ${status}`)),
    ]);
    await service.close({ preservePendingApprovals: true });
    const filter = { sessionId, runId: run.runId };
    const [summary, primary] = (await repo.queryModelCalls(filter)).calls;
    assert.equal(summary.kind, 'compaction');
    assert.equal(summary.usageComplete, false);
    assert.ok(summary.estimatedInputTokens > 10);
    assert.ok(summary.estimatedOutputTokens > 0);
    await repo.appendSessionEvent(sessionId, {
      type: 'model_call_finished',
      sessionId,
      call: { ...primary, id: 'other-call', runId: 'other-run', rootRunId: 'other-run' },
    });
    service = open();
    const finished = new Promise<void>((resolve) => {
      service.events.on('run_finished', () => resolve());
    });
    await service.approveTool(run.runId, 'inc', true);
    await finished;
    const calls = (await repo.queryModelCalls(filter)).calls;
    assert.deepEqual(
      calls.map((call) => call.kind),
      ['compaction', 'primary', 'primary']
    );
    const last = calls[2];
    const spent = summary.estimatedInputTokens + summary.estimatedOutputTokens + 200;
    assert.equal(last.maxOutputTokens, maxTotalTokens - spent - last.estimatedInputTokens);
    const usage = (await service.getRun(run.runId)).totalUsage;
    assert.equal(usage?.inputTokens, 205);
    assert.equal(usage?.outputTokens, 11);
  } finally {
    await service.close();
    await repo.close();
  }
});

test('AgentRuntime allows more than twenty turns while retaining an explicit turn guard', async () => {
  for (const maxTurns of [undefined, 2]) {
    let calls = 0;
    const tool: ToolDefinition<Record<string, never>, TestState> = {
      name: 'lookup',
      description: 'Read',
      inputSchema: z.object({}),
      readOnly: true,
      concurrencySafe: true,
      async execute() {
        return { content: [{ type: 'text', text: `Found page ${calls}` }] };
      },
    };
    const { repo, runtime, sessionId } = await createRuntimeFixture({
      maxTurns,
      tools: [tool],
      adapter: {
        protocol: 'chat',
        async *stream() {
          if (++calls <= 21) {
            yield { type: 'tool_call_done', id: `lookup-${calls}`, name: 'lookup', input: {} };
          } else {
            yield { type: 'text_delta', delta: 'Finished' };
          }
          yield {
            type: 'done',
            stopReason: calls <= 21 ? 'tool_use' : 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        },
      },
    });
    try {
      assert.equal(
        (await runtime.run({ sessionId, userInput: 'Research' })).status,
        maxTurns === undefined ? 'completed' : 'failed'
      );
      assert.equal(calls, maxTurns ?? 22);
      if (maxTurns) {
        assert.equal((await repo.getRuns(sessionId))[0]?.error?.code, 'MAX_TURNS_EXCEEDED');
      }
    } finally {
      await repo.close();
    }
  }
});

test('Token budgets block writes at and beyond the limit and reject overspent final answers', async () => {
  for (const { toolResponse, outputTokens, expectedStatus = 'failed' } of [
    { toolResponse: false, outputTokens: 100, expectedStatus: 'completed' },
    { toolResponse: false, outputTokens: 101 },
    { toolResponse: true, outputTokens: 100 },
    { toolResponse: true, outputTokens: 101 },
  ]) {
    const { repo, runtime, sessionId } = await createRuntimeFixture({
      maxTotalTokens: 1000,
      maxTokens: 200,
      tools: [approvedIncrement],
      adapter: {
        protocol: 'chat',
        async *stream(request) {
          assert.equal(request.maxTokens, 200);
          if (toolResponse) {
            yield { type: 'tool_call_done', id: 'over-budget-call', name: 'approved_increment', input: {} };
          } else {
            yield { type: 'text_delta', delta: 'Final answer' };
          }
          yield {
            type: 'done',
            stopReason: toolResponse ? 'tool_use' : 'end_turn',
            usage: { inputTokens: 900, outputTokens },
          };
        },
      },
      approvalHandler: async () => true,
    });
    try {
      assert.equal((await runtime.run({ sessionId, userInput: 'Run' })).status, expectedStatus);
      assert.equal(
        (await repo.getRuns(sessionId))[0]?.error?.code,
        expectedStatus === 'failed' ? 'TOKEN_BUDGET_EXCEEDED' : undefined
      );
      assert.equal((await repo.getDomainState(sessionId)).counter, 0);
      const last = (await repo.getActiveBranchMessages(sessionId)).at(-1)!;
      assert.equal(last.role, toolResponse ? 'tool' : 'assistant');
      if (toolResponse) {
        assert.ok(
          last.content.some(
            (block) => block.type === 'tool_result' && block.toolCallId === 'over-budget-call' && block.isError
          )
        );
      }
    } finally {
      await repo.close();
    }
  }
});

test('Context accounting includes schemas and dynamic tails, and reserves explicit output capacity', async () => {
  const { modelInputBudget } = await import('#agent/runtime/context/context-window.ts');
  assert.equal(modelInputBudget(1000), 850);
  assert.equal(modelInputBudget(1000, 300), 700);
  for (const source of ['schema', 'tail', 'hook', 'history'] as const) {
    const repo = new SqliteSessionRepository<TestState>(':memory:');
    await repo.ensureSession('context-limit', { counter: 0 });
    if (source === 'history') {
      await repo.appendMessage({
        id: 'old',
        sessionId: 'context-limit',
        role: 'user',
        createdAt: 1,
        content: [{ type: 'text', text: 'A'.repeat(3000) }],
      });
      await repo.appendMessage({
        id: 'reply',
        sessionId: 'context-limit',
        role: 'assistant',
        createdAt: 2,
        content: [{ type: 'text', text: 'Earlier reply' }],
      });
    }
    let calls = 0;
    const runtime = new AgentRuntime({
      repo,
      model: 'test',
      contextWindow: 1000,
      tools:
        source === 'schema'
          ? [
              {
                name: 'large_schema',
                description: 'A'.repeat(3000),
                inputSchema: z.object({}),
                async execute() {
                  assert.fail('Should not run');
                },
              },
            ]
          : [],
      buildSystemPrompts: () => [],
      buildDynamicContext: source === 'tail' ? () => 'A'.repeat(3000) : undefined,
      hooks:
        source === 'hook'
          ? { beforeModelRequest: ({ request }) => ({ ...request, systemPrompts: [{ text: 'A'.repeat(3000) }] }) }
          : undefined,
      adapter: {
        protocol: 'chat',
        async *stream() {
          calls++;
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
        },
      },
    });
    try {
      assert.equal((await runtime.run({ sessionId: 'context-limit', userInput: 'Latest' })).status, 'failed');
      assert.equal(calls, 0);
      assert.equal((await repo.getRuns('context-limit'))[0]?.error?.code, 'CONTEXT_BUDGET_EXCEEDED');
    } finally {
      await repo.close();
    }
  }
});
