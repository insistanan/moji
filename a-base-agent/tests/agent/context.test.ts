import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { AgentRuntime } from '#agent/runtime/loop/agent-loop.ts';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import { AgentService } from '#agent/application/service/agent-service.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import type { InternalMessage, ModelRequest } from '#agent/protocol/types.ts';
import { createServiceFixture, appendFixtureTurn, type TestState } from '#tests/agent-fixtures.ts';

test('Window trimming and compaction keep complete parallel tool steps at safe boundaries @guardrail', async () => {
  const { groupIntoSteps, applyContextWindow } = await import('#agent/runtime/context/context-window.ts');
  const { prepareCompaction, shrinkCompactionPlan } = await import('#agent/runtime/context/compaction.ts');
  const messages: InternalMessage[] = [
    { id: 'u', role: 'user', content: [{ type: 'text', text: 'Repair all imports without changing public APIs' }] },
    {
      id: 'a1',
      role: 'assistant',
      content: ['c1', 'c2'].map((id) => ({ type: 'tool_call', id, name: 'read', input: {} })),
    },
    ...['c1', 'c2'].map((id, index) => ({
      id: 't' + (index + 1),
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          toolCallId: id,
          toolName: 'read',
          isError: false,
          content: [{ type: 'text', text: 'Read result' }],
        },
      ],
    })),
    { id: 'a2', role: 'assistant', content: [{ type: 'tool_call', id: 'c3', name: 'read', input: {} }] },
    {
      id: 't3',
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          toolCallId: 'c3',
          toolName: 'read',
          isError: false,
          content: [{ type: 'text', text: 'Latest result' }],
        },
      ],
    },
  ].map((message, index, all) => ({
    ...message,
    sessionId: 'steps',
    parentId: all[index - 1]?.id ?? null,
    createdAt: index,
  })) as InternalMessage[];
  assert.deepEqual(
    groupIntoSteps(messages).map((step) => step.map((message) => message.id)),
    [
      ['u', 'a1', 't1', 't2'],
      ['a2', 't3'],
    ]
  );
  assert.equal(groupIntoSteps(messages.slice(0, 3)).length, 1);
  const plan = prepareCompaction(messages, null, null, { keepTailTokens: 0 });
  assert.ok(plan);
  assert.equal(plan.untilMessageId, 't2');
  assert.deepEqual(
    plan.keptTailMessages.map((message) => message.id),
    ['a2', 't3']
  );
  assert.equal(plan.splitTask, true);
  assert.match(plan.transcript, /Repair all imports without changing public APIs/);
  assert.match(plan.transcript, /当前进展以及继续任务所需的上下文/);
  assert.equal(shrinkCompactionPlan(plan, 150).untilMessageId, 't2');
  assert.equal(prepareCompaction(messages.slice(0, 3), null, null, { mode: 'overflow', keepTailTokens: 0 }), null);
  const older: InternalMessage[] = ['user', 'assistant'].map((role, index) => ({
    id: 'old-' + index,
    sessionId: 'steps',
    parentId: index ? 'old-0' : null,
    role: role as 'user' | 'assistant',
    content: [{ type: 'text', text: 'x'.repeat(600) }],
    createdAt: index,
  }));
  const history = [...older, ...messages];
  const trimmed = applyContextWindow({ messages: history, maxHistoryTokens: 160 });
  assert.equal(trimmed.trimmedCount, 2);
  assert.deepEqual(
    trimmed.messages.map((message) => message.id),
    messages.map((message) => message.id)
  );
  const summarized = applyContextWindow({ messages: history, summary: 'Earlier summary', summaryUntilId: 'old-1' });
  assert.equal(summarized.activeSummary, 'Earlier summary');
  assert.equal(summarized.trimmedCount, 2);
  assert.equal(summarized.messages[0].id, 'u');
});

test('Measured context survives Blob hydration and refreshed extension tails, but expires on prefix or route changes @guardrail', async () => {
  const { captureContextMeasurement, estimateModelContext, estimateBranchTokens, fitOutputTokens } = await import(
    '#agent/runtime/context/context-window.ts'
  );
  const adapter: ModelAdapter = {
    protocol: 'messages',
    stream() {
      assert.fail('No request expected');
    },
  };
  const user: InternalMessage = {
    id: 'u',
    parentId: null,
    sessionId: 'measure',
    role: 'user',
    createdAt: 1,
    content: [{ type: 'image', mimeType: 'image/png', blobId: 'a'.repeat(64) }],
  };
  const tail: InternalMessage = {
    ...user,
    id: 'ephemeral-ext-0-recall',
    content: [{ type: 'text', text: 'Temporary memory reference' }],
  };
  const notification: InternalMessage = {
    ...tail,
    id: 'background-task-notifications-0',
    content: [{ type: 'text', text: 'Task result' }],
  };
  const request: ModelRequest = {
    model: 'test',
    messages: [user, tail, notification],
    tools: [],
    reasoningEffort: 'off',
    systemPrompts: [{ text: 'Stable system' }],
  };
  const assistant: InternalMessage = {
    id: 'a',
    parentId: 'u',
    sessionId: 'measure',
    role: 'assistant',
    createdAt: 2,
    content: [{ type: 'text', text: 'Read image' }],
    protocol: adapter.protocol,
    usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 10 },
    contextMeasurement: captureContextMeasurement(request, adapter, 'route'),
  };
  const next: InternalMessage = { ...user, id: 'u2', parentId: 'a', content: [{ type: 'text', text: 'Continue' }] };
  const hydrated = {
    ...user,
    content: [{ type: 'image' as const, mimeType: 'image/png', blobId: 'a'.repeat(64), data: 'hydrated-data' }],
  };
  const refreshedTail: InternalMessage = { ...tail, content: [{ type: 'text', text: 'Refreshed memory reference' }] };
  const newTask = { ...notification, id: 'background-task-notifications-1' };
  const replay = { ...request, messages: [hydrated, assistant, next, refreshedTail, newTask] };
  const estimate = estimateModelContext(replay, adapter, 'route');
  assert.equal(estimate.measuredTokens, 140);
  assert.equal(estimate.estimatedTokens, estimateBranchTokens([next, refreshedTail, newTask]));
  assert.equal(estimate.tokens, 140 + estimate.estimatedTokens);
  for (const changed of [
    { ...replay, model: 'other' },
    { ...replay, systemPrompts: [{ text: 'Changed system' }] },
    { ...replay, tools: [{ name: 'new_tool', description: 'Changed tools', inputJsonSchema: {} }] },
    { ...replay, messages: [assistant, next] },
    { ...replay, reasoningEffort: 'high' as const },
    { ...replay, providerOptions: { changed: true } },
    { ...replay, outputSchema: { name: 'answer', schema: { type: 'object' } } },
  ]) {
    assert.equal(estimateModelContext(changed, adapter, 'route').measuredTokens, 0);
  }
  assert.equal(estimateModelContext(replay, adapter, 'other-route').measuredTokens, 0);
  assert.equal(estimateModelContext(replay, { ...adapter, protocol: 'chat' }, 'route').measuredTokens, 0);
  assert.equal(
    estimateModelContext(
      { ...replay, messages: [user, { ...assistant, usage: { inputTokens: 0, outputTokens: 0 } }] },
      adapter,
      'route'
    ).measuredTokens,
    0
  );
  assert.throws(
    () =>
      estimateModelContext(
        { ...replay, messages: [user, { ...assistant, usage: { inputTokens: -1, outputTokens: 0 } }] },
        adapter,
        'route'
      ),
    /Invalid model token usage/
  );
  assert.equal(fitOutputTokens(8000, 10000, { tokens: 1000, measuredTokens: 1000, estimatedTokens: 0 }), 8000);
});

test('A single user task compacts older tool steps repeatedly and keeps a usable measured checkpoint', async () => {
  const { estimateModelRequestTokens } = await import('#agent/runtime/context/context-window.ts');
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('one-task', { counter: 0 });
  let primaryCalls = 0;
  let summaryCalls = 0;
  let measuredAfterCompaction = false;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      if (request.systemPrompts.some((prompt) => prompt.text.includes('## 目标'))) {
        summaryCalls++;
        assert.match(JSON.stringify(request.messages), /Finish the nine reads/);
        yield {
          type: 'text_delta',
          delta: 'Objective: Finish the nine reads. Earlier reads succeeded; continue the remaining reads.',
        };
      } else {
        assert.ok(estimateModelRequestTokens(request) <= 3400);
        const calls = new Set(
          request.messages.flatMap((message) =>
            message.content.flatMap((block) => (block.type === 'tool_call' ? [block.id] : []))
          )
        );
        for (const message of request.messages) {
          for (const block of message.content) {
            if (block.type === 'tool_result') {
              assert.ok(calls.has(block.toolCallId));
            }
          }
        }
        if (++primaryCalls <= 9) {
          yield { type: 'tool_call_done', id: `read-${primaryCalls}`, name: 'read', input: {} };
        } else {
          yield { type: 'text_delta', delta: 'Nine reads finished' };
        }
      }
      yield {
        type: 'done',
        stopReason:
          primaryCalls <= 9 && !request.systemPrompts.some((prompt) => prompt.text.includes('## 目标'))
            ? 'tool_use'
            : 'end_turn',
        usage: { inputTokens: estimateModelRequestTokens(request), outputTokens: 20 },
      };
    },
  };
  const service = new AgentService({
    repo,
    createInitialState: () => ({ counter: 0 }),
    autoCompact: { enabled: true, precomputeMinTokens: 10000 },
    resolveModel: () => ({ adapter, model: 'test', contextWindow: 4000, reasoningEffort: 'off' }),
    runtime: {
      maxTotalTokens: 0,
      contextPolicy: { keepRecentTokens: 1200 },
      buildSystemPrompts: () => [{ text: 'Read all data' }],
      onContextEstimate: (estimate) => {
        if (summaryCalls && estimate.measuredTokens > 0) {
          measuredAfterCompaction = true;
        }
      },
      tools: [
        {
          name: 'read',
          description: 'Read',
          inputSchema: z.object({}),
          readOnly: true,
          concurrencySafe: true,
          async execute() {
            return { content: [{ type: 'text', text: `${primaryCalls} ${'x'.repeat(3000)}` }] };
          },
        },
      ],
    },
  });
  try {
    const started = await service.startRun('one-task', { input: 'Finish the nine reads' });
    assert.equal((await started.completion).status, 'completed');
    assert.equal(primaryCalls, 10);
    assert.ok(summaryCalls >= 2);
    assert.equal(measuredAfterCompaction, true);
    const history = await repo.getActiveBranchMessages('one-task');
    assert.equal(history.length, 20);
    assert.equal(history.filter((message) => message.role === 'user').length, 1);
    const page = await service.queryModelCalls({ runId: started.runId });
    assert.equal(page.calls.length, primaryCalls + summaryCalls);
    assert.equal(page.totalUsage.inputTokens, (await repo.getRuns('one-task'))[0].totalUsage!.inputTokens);
  } finally {
    await service.close();
    await repo.close();
  }
});

test('Provider overflow recovers once before output, while authentication and partial-output errors stay visible', async () => {
  for (const variant of ['recovered', 'repeated', 'authentication', 'visible'] as const) {
    let primaryCalls = 0;
    let summaryCalls = 0;
    const adapter: ModelAdapter = {
      protocol: 'chat',
      async *stream(request) {
        if (request.systemPrompts.some((prompt) => prompt.text.includes('## 目标'))) {
          summaryCalls++;
          yield { type: 'text_delta', delta: 'Earlier work, with the current task preserved' };
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } };
        } else {
          primaryCalls++;
          if (variant === 'visible') {
            yield { type: 'text_delta', delta: 'Partial answer' };
          }
          if (primaryCalls === 1 || variant === 'repeated') {
            yield {
              type: 'error',
              error: {
                code: variant === 'authentication' ? '401' : 'context_length_exceeded',
                message: variant === 'authentication' ? '401 Unauthorized' : 'Maximum context length exceeded',
                retryable: false,
              },
              usage: { inputTokens: 10, outputTokens: variant === 'visible' ? 2 : 0 },
            };
          } else {
            yield { type: 'text_delta', delta: 'Recovered answer' };
            yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 10 } };
          }
        }
      },
    };
    const { repo, service } = await createServiceFixture(adapter);
    await appendFixtureTurn(repo, 1);
    await appendFixtureTurn(repo, 2);
    try {
      const started = await service.startRun('service-test', { input: 'Continue' });
      assert.equal((await started.completion).status, variant === 'recovered' ? 'completed' : 'failed');
      assert.equal(summaryCalls, variant === 'recovered' || variant === 'repeated' ? 1 : 0);
      assert.equal(primaryCalls, summaryCalls ? 2 : 1);
      assert.equal(
        (await service.getEventsAfter(0)).filter((event) => event.type === 'model_recovery').length,
        summaryCalls
      );
      const calls = (await service.queryModelCalls({ runId: started.runId })).calls;
      assert.equal(calls.length, primaryCalls + summaryCalls);
      assert.equal(calls[0].status, 'failed');
      if (variant === 'visible') {
        assert.equal((await repo.getActiveBranchMessages('service-test')).at(-1)?.modelOutcome, 'failed');
      }
    } finally {
      await service.close();
      await repo.close();
    }
  }
});

test('Model switches carry the compaction threshold and use the host window for uncatalogued targets', async () => {
  for (const hasWindow of [false, true]) {
    const repo = new SqliteSessionRepository<TestState>(':memory:');
    await repo.ensureSession('switch-budget', { counter: 0 });
    let prepared = false;
    const adapter: ModelAdapter = {
      protocol: 'chat',
      async *stream(request) {
        assert.equal(prepared, true);
        assert.ok(request.maxTokens! > (hasWindow ? 300 : 150));
        assert.ok(request.maxTokens! < (hasWindow ? 2000 : 1000));
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const runtime = new AgentRuntime({
      repo,
      model: 'base',
      contextWindow: 8000,
      defaultContextWindow: 1000,
      adapter,
      tools: [],
      buildSystemPrompts: () => [],
      resolveTurnModel: () => ({
        adapter,
        model: 'switched',
        contextWindow: hasWindow ? 2000 : undefined,
        autoCompactThreshold: 0.6,
        cacheIdentity: 'new-route',
      }),
      compactContext: async ({ target }) => {
        prepared = true;
        assert.equal(target.contextWindow, hasWindow ? 2000 : 1000);
        assert.equal(target.autoCompactThreshold, 0.6);
        assert.equal(target.cacheIdentity, 'new-route');
        return false;
      },
    });
    try {
      assert.equal((await runtime.run({ sessionId: 'switch-budget', userInput: 'Hi' })).status, 'completed');
    } finally {
      await repo.close();
    }
  }
});
