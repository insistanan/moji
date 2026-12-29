import assert from 'node:assert/strict';
import test from 'node:test';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import type { InternalMessage, ModelRequest, ModelCallRecord } from '#agent/protocol/types.ts';
import { createServiceFixture, type TestState } from '#tests/agent-fixtures.ts';

test('Usage normalization counts cache and reasoning once, and failed retry attempts remain in the ledger', async () => {
  const { normalizeUsage } = await import('#agent/protocol/usage.ts');
  const raw = { inputTokens: 100, outputTokens: 30, cacheReadTokens: 60, cacheWriteTokens: 20, reasoningTokens: 10 };
  const messagesAdapter = normalizeUsage(raw, 'messages');
  assert.equal(messagesAdapter.inputTokens, 180);
  assert.equal(messagesAdapter.outputTokens, 30);
  assert.deepEqual(normalizeUsage(messagesAdapter, 'messages'), messagesAdapter);
  assert.equal(normalizeUsage(raw, 'chat').inputTokens, 100);
  assert.equal(normalizeUsage(raw, 'responses').outputTokens, 30);
  assert.equal(normalizeUsage(raw, 'gemini').outputTokens, 40);
  let calls = 0;
  const { repo, service } = await createServiceFixture({
    protocol: 'messages',
    async *stream() {
      yield { type: 'usage', usage: raw };
      if (++calls === 1) {
        yield { type: 'error', error: { code: '503', message: '503 unavailable', retryable: true } };
      } else {
        yield { type: 'text_delta', delta: 'Done' };
        yield { type: 'done', stopReason: 'end_turn', usage: raw };
      }
    },
  });
  try {
    const started = await service.startRun('service-test', { input: 'Retry' });
    assert.equal((await started.completion).status, 'completed');
    const page = await service.queryModelCalls({ runId: started.runId });
    assert.deepEqual(
      page.calls.map((call) => call.status),
      ['failed', 'completed']
    );
    assert.equal(page.totalUsage.inputTokens, 360);
    assert.equal(page.totalUsage.outputTokens, 60);
    assert.equal(page.totalUsage.cacheReadTokens, 120);
    assert.equal((await repo.getRuns('service-test'))[0].totalUsage!.inputTokens, 360);
    assert.equal(
      (await service.getEventsAfter(0)).some((event) => event.type === 'model_stream' && event.event.type === 'usage'),
      false
    );
  } finally {
    await service.close();
    await repo.close();
  }
});

test('SQLite upgrades preserve measurements, failed attempts and descendant ledger totals across reopen', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { projectModelHistory, captureContextMeasurement, estimateModelContext } = await import(
    '#agent/runtime/context/context-window.ts'
  );
  const dir = mkdtempSync(join(tmpdir(), 'context-ledger-'));
  const path = join(dir, 'agent.sqlite');
  const oldDb = new DatabaseSync(path);
  oldDb.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, active_leaf_id TEXT,
    domain_state_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
    INSERT INTO sessions VALUES ('root', 'Root', NULL, '{"counter":7}', 1, 1);
    CREATE TABLE messages (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES messages(id), session_id TEXT NOT NULL REFERENCES sessions(id),
    run_id TEXT, role TEXT NOT NULL, content_json TEXT NOT NULL, model TEXT, protocol TEXT, usage_json TEXT, created_at INTEGER NOT NULL) STRICT;`);
  oldDb.close();
  let repo = new SqliteSessionRepository<TestState>(path);
  const adapter: ModelAdapter = {
    protocol: 'chat',
    stream() {
      assert.fail('No request expected');
    },
  };
  try {
    const append = async (
      id: string,
      role: InternalMessage['role'],
      content: InternalMessage['content'],
      extra: Partial<InternalMessage> = {}
    ) => await repo.appendMessage({ id, sessionId: 'root', role, content, createdAt: Date.now(), ...extra });
    await append('u', 'user', [{ type: 'text', text: 'Original task' }]);
    await append('failed', 'assistant', [{ type: 'tool_call', id: 'same-id', name: 'read', input: {} }], {
      modelOutcome: 'failed',
    });
    await append('synthetic', 'tool', [
      {
        type: 'tool_result',
        toolCallId: 'same-id',
        toolName: 'read',
        isError: true,
        content: [{ type: 'text', text: 'Failed attempt' }],
      },
    ]);
    await append('good', 'assistant', [{ type: 'tool_call', id: 'same-id', name: 'read', input: {} }], {
      modelOutcome: 'complete',
    });
    await append('result', 'tool', [
      {
        type: 'tool_result',
        toolCallId: 'same-id',
        toolName: 'read',
        isError: false,
        content: [{ type: 'text', text: 'Actual result' }],
      },
    ]);
    const request: ModelRequest = {
      model: 'test',
      messages: projectModelHistory(await repo.getActiveBranchMessages('root')),
      tools: [],
      systemPrompts: [],
    };
    await append('final', 'assistant', [{ type: 'text', text: 'Completed' }], {
      modelOutcome: 'complete',
      protocol: 'chat',
      usage: { inputTokens: 200, outputTokens: 10 },
      contextMeasurement: captureContextMeasurement(request, adapter, 'stable-route'),
    });
    await repo.createSubagentSession('child', { counter: 0 }, 'Child', {
      parentSessionId: 'root',
      rootSessionId: 'root',
      depth: 1,
      role: 'subagent',
      modeId: 'ask',
    });
    await repo.createSubagentSession('grandchild', { counter: 0 }, 'Grandchild', {
      parentSessionId: 'child',
      rootSessionId: 'root',
      depth: 2,
      role: 'subagent',
      modeId: 'ask',
    });
    for (const [index, sessionId] of ['root', 'child', 'grandchild'].entries()) {
      const call: ModelCallRecord = {
        id: `call-${index}`,
        sessionId,
        runId: `run-${index}`,
        rootRunId: 'root-run',
        kind: 'primary',
        model: 'test',
        protocol: 'chat',
        status: 'completed',
        usage: { inputTokens: 10, outputTokens: 5, accounting: 'inclusive' },
        estimatedInputTokens: 20,
        estimatedOutputTokens: 5,
        maxOutputTokens: 100,
        startedAt: 1,
        endedAt: 2,
      };
      await repo.appendSessionEvent(sessionId, { type: 'model_call_finished', sessionId, call });
    }
    await repo.appendSessionEvent('root', {
      type: 'model_call_finished',
      sessionId: 'root',
      call: {
        id: 'unknown-summary',
        sessionId: 'root',
        runId: null,
        rootRunId: null,
        kind: 'shadow_compaction',
        model: 'test',
        protocol: 'chat',
        status: 'failed',
        usage: null,
        estimatedInputTokens: 30,
        estimatedOutputTokens: 0,
        maxOutputTokens: 100,
        startedAt: 2,
        endedAt: 3,
      },
    });
    await repo.close();
    repo = new SqliteSessionRepository<TestState>(path);
    assert.deepEqual((await repo.getSession('root'))?.domainState, { counter: 7 });
    assert.equal((await repo.getSession('root'))?.subagent, undefined);
    assert.deepEqual((await repo.getSession('child'))?.subagent, {
      parentSessionId: 'root',
      rootSessionId: 'root',
      depth: 1,
      role: 'subagent',
      modeId: 'ask',
    });
    assert.deepEqual((await repo.getSession('child'))?.domainState, { counter: 0 });
    const history = await repo.getActiveBranchMessages('root');
    const projected = projectModelHistory(history);
    assert.deepEqual(
      projected.map((message) => message.id),
      ['u', 'good', 'result', 'final']
    );
    assert.equal(history.length, 6);
    assert.equal(
      estimateModelContext({ ...request, messages: projected }, adapter, 'stable-route').measuredTokens,
      210
    );
    const first = await repo.queryModelCalls({ sessionId: 'root', includeDescendants: true, limit: 1 });
    const next = await repo.queryModelCalls({
      sessionId: 'root',
      includeDescendants: true,
      after: first.nextCursor,
      limit: 10,
    });
    assert.equal(first.hasMore, true);
    assert.equal(first.totalUsage.inputTokens, 30);
    assert.equal(first.unreportedCalls, 1);
    assert.equal(next.calls.length, 3);
    assert.deepEqual(next.totalUsage, first.totalUsage);
    assert.equal((await repo.queryModelCalls({ rootRunId: 'root-run' })).calls.length, 3);
    assert.equal((await repo.queryModelCalls({ sessionId: 'root' })).calls.length, 2);
    await repo.switchBranchLeaf('root', 'u');
    await append('branch-answer', 'assistant', [{ type: 'text', text: 'Other branch' }], { modelOutcome: 'complete' });
    assert.deepEqual(
      projectModelHistory(await repo.getActiveBranchMessages('root')).map((message) => message.id),
      ['u', 'branch-answer']
    );
  } finally {
    await repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
