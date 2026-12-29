import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { AgentRuntime } from '#agent/runtime/loop/agent-loop.ts';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import { AgentService } from '#agent/application/service/agent-service.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import type { ModelRequest, ModelStreamEvent, ToolDefinition } from '#agent/protocol/types.ts';
import { startHttpServer, closeHttpServer, type TestState } from '#tests/agent-fixtures.ts';

test('活跃分支缓存跟随追加、分叉、切换、删除和 LRU 淘汰', async () => {
  const repo = new SqliteSessionRepository(':memory:');
  const append = async (sessionId: string, id: string, parentId?: string | null) =>
    await repo.appendMessage({
      sessionId,
      id,
      parentId,
      role: 'user',
      content: [{ type: 'text', text: id }],
      createdAt: 1,
    });
  const check = async (ids: string[]) => {
    const all = new Map((await repo.getAllSessionMessages('s')).map((message) => [message.id, message]));
    const branch = await repo.getActiveBranchMessages('s');
    assert.deepEqual(
      branch.map((message) => message.id),
      ids
    );
    assert.deepEqual(
      branch,
      ids.map((id) => all.get(id))
    );
    return branch;
  };
  try {
    await repo.ensureSession('s', {});
    await check([]);
    await append('s', 'root');
    await append('s', 'original');
    const active = await check(['root', 'original']);
    assert.ok(Object.isFrozen(active[0]?.content[0]));
    active.reverse();
    await check(['root', 'original']);
    await append('s', 'fork', 'root');
    await check(['root', 'fork']);
    await repo.switchBranchLeaf('s', 'original');
    const beforeEviction = (await check(['root', 'original']))[0];
    assert.equal((await check(['root', 'original']))[0], beforeEviction);
    for (let i = 0; i < 64; i++) {
      const id = `other-${i}`;
      await repo.ensureSession(id, {});
      await append(id, `${id}-message`);
      await repo.getActiveBranchMessages(id);
    }
    assert.notEqual((await check(['root', 'original']))[0], beforeEviction);
    await repo.deleteSession('s');
    await check([]);
    await repo.ensureSession('s', {});
    await check([]);
  } finally {
    await repo.close();
  }
  await assert.rejects(async () => await repo.getActiveBranchMessages('other-63'));
});

test('分支缓存达到消息总量上限时淘汰最久未访问会话并从文件库回源', async () => {
  const { ActiveBranchCache } = await import('#agent/storage/branch-cache.ts');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'agent-branch-cache-'));
  const path = join(dir, 'sessions.db');
  const repo = new SqliteSessionRepository(path);
  let closed = false;
  const cache = new ActiveBranchCache(10, 2);
  try {
    for (const sessionId of ['a', 'b']) {
      await repo.ensureSession(sessionId, {});
      const message = await repo.appendMessage({ id: sessionId, sessionId, role: 'user', content: [], createdAt: 1 });
      cache.set(sessionId, message.id, await repo.getActiveBranchMessages(sessionId));
    }
    cache.get('a');
    await repo.appendMessage({ id: 'next', sessionId: 'a', role: 'assistant', content: [], createdAt: 2 });
    const latest = (await repo.getAllSessionMessages('a')).at(-1)!;
    cache.append('a', 'a', () => latest);
    assert.equal(cache.get('b'), undefined);
    assert.deepEqual(cache.get('a'), await repo.getActiveBranchMessages('a'));
    assert.deepEqual(
      (await repo.getActiveBranchMessages('b')).map(({ id }) => id),
      ['b']
    );
    await repo.close();
    closed = true;
    const reopened = new SqliteSessionRepository(path);
    try {
      assert.deepEqual(await reopened.getActiveBranchMessages('a'), cache.get('a'));
    } finally {
      await reopened.close();
    }
  } finally {
    if (!closed) {
      await repo.close();
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('@guardrail 文件仓储的执行意图提交启用 WAL 与 FULL 持久性', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'agent-durable-intent-'));
  try {
    for (let reopen = 0; reopen < 2; reopen++) {
      const repo = new SqliteSessionRepository(join(dir, 'sessions.db'));
      try {
        // biome-ignore lint/complexity/useLiteralKeys: 核验写前登记使用的连接持久性设置，不暴露生产接口。
        const db = repo['db'];
        assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
        assert.equal(db.prepare('PRAGMA synchronous').get()?.synchronous, 2);
      } finally {
        await repo.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('@guardrail 统一事件表升级补齐 event_type 并保持游标单调递增', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'agent-event-upgrade-'));
  const path = join(dir, 'sessions.db');
  try {
    const old = new SqliteSessionRepository(path);
    await old.ensureSession('s', {});
    const runId = await old.createRun('s');
    const usage = { inputTokens: 1, outputTokens: 1 };
    await old.finishRun(runId, 'completed', usage);
    const event = { type: 'run_finished' as const, runId, status: 'completed' as const, totalUsage: usage };
    const legacy = await old.appendRunEventWithSessionEvent('s', runId, event);
    await old.close();
    // 模拟缺少 event_type 列的旧版 session_events 表
    const db = new DatabaseSync(path);
    db.exec('DROP INDEX idx_session_events_type_id; DROP INDEX idx_session_events_session_type_id;');
    db.exec('ALTER TABLE session_events DROP COLUMN event_type;');
    db.close();
    const upgraded = new SqliteSessionRepository(path);
    try {
      assert.equal(await upgraded.getEventCursor(), legacy.cursor);
      assert.deepEqual(
        (await upgraded.getSessionEvents('s')).map((row) => row.payload),
        [event]
      );
      assert.equal((await upgraded.getEventsAfter(0, 100, { types: ['run_finished'] })).length, 1);
      const next = await upgraded.createRun('s');
      await upgraded.finishRun(next, 'completed', usage);
      const committed = await upgraded.appendRunEventWithSessionEvent('s', next, { ...event, runId: next });
      assert.equal(committed.cursor, legacy.cursor! + 1);
      assert.equal((await upgraded.getSessionEvents('s')).length, 2);
      assert.equal((await upgraded.getEventsAfter(legacy.cursor!)).length, 1);
    } finally {
      await upgraded.close();
    }
    const check = new DatabaseSync(path);
    assert.equal(
      check.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'run_events'").get(),
      undefined
    );
    assert.equal(
      check.prepare("SELECT COUNT(*) AS n FROM session_events WHERE event_type = 'run_finished'").get()?.n,
      2
    );
    check.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('@guardrail 消息、工具登记和持久事件合并提交失败时全部回滚', async () => {
  const repo = new SqliteSessionRepository(':memory:');
  // biome-ignore lint/complexity/useLiteralKeys: 测试通过括号语法注入底层事务故障，不开放生产接口。
  const db = repo['db'];
  try {
    await repo.ensureSession('s', {});
    const runId = await repo.createRun('s');
    const { cursor } = await repo.commitMessageWithEvent({
      id: 'call',
      runId,
      sessionId: 's',
      role: 'assistant',
      content: [{ type: 'tool_call', id: 'save', name: 'save', input: {} }],
      createdAt: 1,
    });
    await repo.recordToolExecutionIntent({
      sessionId: 's',
      runId,
      assistantMessageId: 'call',
      toolCallId: 'save',
      toolName: 'save',
      readOnly: false,
      status: 'in_flight',
    });
    const cached = await repo.getActiveBranchMessages('s');
    db.exec(
      "CREATE TRIGGER reject_event BEFORE INSERT ON session_events BEGIN SELECT RAISE(ABORT, 'event rejected'); END"
    );
    const message: Parameters<typeof repo.commitMessageWithEvent>[0] = {
      id: 'result',
      runId,
      sessionId: 's',
      role: 'tool',
      createdAt: 2,
      content: [{ type: 'tool_result', toolCallId: 'save', toolName: 'save', isError: false, content: [] }],
    };
    await assert.rejects(async () => await repo.commitMessageWithEvent(message), /event rejected/);
    await assert.rejects(
      async () => await repo.appendRunEventWithSessionEvent('s', runId, { type: 'turn_started', runId, turnIndex: 0 }),
      /event rejected/
    );
    assert.equal(await repo.getEventCursor(), cursor);
    assert.equal((await repo.getSession('s'))?.activeLeafId, 'call');
    assert.deepEqual(await repo.getAllSessionMessages('s'), cached);
    assert.deepEqual(await repo.getActiveBranchMessages('s'), cached);
    assert.equal(db.prepare('SELECT status FROM tool_executions').get()?.status, 'in_flight');
    assert.deepEqual(
      (await repo.getSessionEvents('s')).map((event) => event.seq),
      [1]
    );
    db.exec('DROP TRIGGER reject_event');
    const committed = await repo.commitMessageWithEvent(message);
    assert.equal(committed.cursor, cursor + 1);
    assert.equal((await repo.getActiveBranchMessages('s')).at(-1)?.id, 'result');
    assert.equal(db.prepare('SELECT status FROM tool_executions').get()?.status, 'completed');
    assert.deepEqual(
      (await repo.getSessionEvents('s')).map((event) => event.seq),
      [1, 2]
    );
    assert.deepEqual(await repo.getEventsAfter(cursor), [committed]);
  } finally {
    await repo.close();
  }
});

test('SQLite 并发写入隔离单条失败，事件游标和运行序号连续，历史顺序独立于分支顺序', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-batch-'));
  const repo = new SqliteSessionRepository(join(dir, 'sessions.db'));
  t.after(async () => {
    await repo.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await repo.ensureSession('a', {});
  await repo.ensureSession('b', {});
  const [runId, other] = await Promise.all([repo.createRun('a'), repo.createRun('b')]);
  await repo.getActiveBranchMessages('a');
  const write = (id: string, createdAt: number, sessionId = 'a', run = runId) =>
    repo.commitMessageWithEvent({ sessionId, runId: run, id, createdAt, role: 'user', content: [] });
  const result = await Promise.allSettled([
    write('one', 3),
    write('one', 1),
    write('two', 2),
    write('other', 2, 'b', other),
  ]);
  assert.deepEqual(
    result.map((r) => r.status),
    ['fulfilled', 'rejected', 'fulfilled', 'fulfilled']
  );
  assert.deepEqual(
    (await repo.getEventsAfter(0)).map((e) => e.cursor),
    [1, 2, 3]
  );
  assert.deepEqual(
    (await repo.getSessionEvents('a')).map((e) => e.seq),
    [1, 2]
  );
  const history = async () => (await repo.getAllSessionMessages('a')).map((m) => m.id);
  assert.deepEqual(await history(), ['two', 'one']);
  assert.deepEqual(
    (await repo.getActiveBranchMessages('a')).map((m) => m.id),
    ['one', 'two']
  );
  await repo.switchBranchLeaf('a', 'one');
  await write('fork', 2);
  await repo.getActiveBranchMessages('a');
  assert.deepEqual(await history(), ['two', 'fork', 'one']);

  // 同 tick 入队尚未等待 setImmediate 刷盘时，随后的只读查询与元数据更新仍看到严格线性一致的结果与分支缓存
  const pendingWrite = write('same-tick', 4);
  const pendingMeta = repo.updateSessionMeta('a', { title: 'same-tick-title' });
  const [branchAfterFlush, sessionAfterFlush] = await Promise.all([
    repo.getActiveBranchMessages('a'),
    repo.getSession('a'),
  ]);
  await Promise.all([pendingWrite, pendingMeta]);
  assert.deepEqual(
    branchAfterFlush.map((m) => m.id),
    ['one', 'fork', 'same-tick']
  );
  assert.equal(sessionAfterFlush?.title, 'same-tick-title');
});

test('SQLite 建表失败时关闭构造中打开的连接，并保留原错误', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const initializationError = new Error('建表失败');
  const closed: InstanceType<typeof DatabaseSync>[] = [];
  const originalClose = DatabaseSync.prototype.close;
  t.mock.method(DatabaseSync.prototype, 'exec', () => {
    throw initializationError;
  });
  const closeMock = t.mock.method(DatabaseSync.prototype, 'close', function (this: InstanceType<typeof DatabaseSync>) {
    closed.push(this);
    originalClose.call(this);
  });
  assert.throws(
    () => new SqliteSessionRepository(':memory:'),
    (error) => error === initializationError
  );
  assert.equal(closeMock.mock.callCount(), 1);
  assert.throws(() => closed[0].prepare('SELECT 1'), /closed|not open|database/i);
});

test('SqliteSessionRepository reports corrupted approval whitelists instead of substituting defaults', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'approval-corruption-'));
  const file = join(dir, 'sessions.db');
  const repo = new SqliteSessionRepository<TestState>(file);
  await repo.ensureSession('approval-corruption', { counter: 0 });
  await repo.close();
  function openWithStoredWhitelist(value: string) {
    const db = new DatabaseSync(file);
    try {
      db.prepare('UPDATE sessions SET auto_approved_tools_json = ? WHERE id = ?').run(value, 'approval-corruption');
    } finally {
      db.close();
    }
    return new SqliteSessionRepository<TestState>(file);
  }
  try {
    for (const invalid of ['bad json', '{}', '["approved", 7]']) {
      const corrupted = openWithStoredWhitelist(invalid);
      try {
        await assert.rejects(async () => await corrupted.getSession('approval-corruption'));
        await assert.rejects(async () => await corrupted.listSessions());
      } finally {
        await corrupted.close();
      }
    }
    const valid = openWithStoredWhitelist('["approved"]');
    try {
      assert.deepEqual((await valid.getSession('approval-corruption'))?.autoApprovedTools, ['approved']);
    } finally {
      await valid.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('旧库默认授权档位可迁移，未登记的历史调用按副作用未知处理', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'legacy-authorization-'));
  const file = join(dir, 'sessions.db');
  try {
    const db = new DatabaseSync(file);
    try {
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, active_leaf_id TEXT,
          domain_state_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
        CREATE TABLE runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, status TEXT NOT NULL,
          trigger_message_id TEXT, leaf_message_id TEXT, total_usage_json TEXT, error_json TEXT,
          started_at INTEGER NOT NULL, ended_at INTEGER) STRICT;
        CREATE TABLE messages (id TEXT PRIMARY KEY, parent_id TEXT, session_id TEXT NOT NULL, run_id TEXT,
          role TEXT NOT NULL, content_json TEXT NOT NULL, model TEXT, protocol TEXT, usage_json TEXT,
          created_at INTEGER NOT NULL) STRICT;
        INSERT INTO sessions VALUES ('old', 'legacy', 'batch', '{}', 1, 1);
        INSERT INTO runs (id, session_id, status, started_at) VALUES ('legacy-run', 'old', 'running', 1);
      `);
      db.prepare(
        "INSERT INTO messages (id, session_id, run_id, role, content_json, created_at) VALUES ('batch', 'old', 'legacy-run', 'assistant', ?, 1)"
      ).run(JSON.stringify([{ type: 'tool_call', id: 'c', name: 'legacy_save', input: {} }]));
    } finally {
      db.close();
    }
    const repo = new SqliteSessionRepository(file);
    try {
      assert.equal((await repo.getSession('old'))?.approvalMode, 'default');
      assert.equal((await repo.updateSessionMeta('old', { approvalMode: 'auto_allow' })).approvalMode, 'auto_allow');
      assert.deepEqual((await repo.getRun('legacy-run'))?.error?.interruptedWriteTools, ['legacy_save']);
      const result = (await repo.getActiveBranchMessages('old')).at(-1)?.content[0];
      assert.equal(result?.type === 'tool_result' && result.recoveryKind, 'write_side_effect_unknown');
    } finally {
      await repo.close();
    }
    const reopened = new SqliteSessionRepository(file);
    try {
      assert.equal((await reopened.getSession('old'))?.approvalMode, 'auto_allow');
    } finally {
      await reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('@guardrail 重启区分未执行、只读中断和写操作副作用未知', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'tool-recovery-'));
  const file = join(dir, 'sessions.db');
  try {
    const repo = new SqliteSessionRepository(file);
    try {
      await repo.ensureSession('retry', {});
      await repo.appendMessage({
        id: 'partial',
        sessionId: 'retry',
        runId: await repo.createRun('retry', 'interrupted-backoff'),
        role: 'assistant',
        modelOutcome: 'failed',
        createdAt: 1,
        content: [{ type: 'tool_call', id: 'draft', name: 'save', input: {} }],
      });
      await repo.ensureSession('recovery', {});
      const runId = await repo.createRun('recovery', 'abrupt');
      await repo.appendMessage({
        id: 'batch',
        sessionId: 'recovery',
        runId,
        role: 'assistant',
        createdAt: 1,
        content: ['approval', 'query', 'save', 'queued'].map((id) => ({ type: 'tool_call', id, name: id, input: {} })),
      });
      for (const name of ['approval', 'query', 'save']) {
        await repo.recordToolExecutionIntent({
          sessionId: 'recovery',
          runId,
          assistantMessageId: 'batch',
          toolCallId: name,
          toolName: name,
          readOnly: name === 'query',
          status: name === 'approval' ? 'pending_approval' : 'in_flight',
        });
      }
    } finally {
      await repo.close();
    }

    const reopened = new SqliteSessionRepository(file);
    try {
      assert.equal((await reopened.getRun('interrupted-backoff'))?.error?.code, 'RUN_INTERRUPTED');
      assert.deepEqual(
        (await reopened.getActiveBranchMessages('retry')).map((m) => m.id),
        ['partial']
      );
      const repaired = (await reopened.getActiveBranchMessages('recovery')).at(-1);
      assert.equal(repaired?.parentId, 'batch');
      const results = repaired?.content.filter((block) => block.type === 'tool_result');
      assert.deepEqual(
        results?.map((block) => [block.toolCallId, block.recoveryKind, block.isError]),
        [
          ['approval', 'not_started', true],
          ['query', 'read_only_interrupted', true],
          ['save', 'write_side_effect_unknown', true],
          ['queued', 'not_started', true],
        ]
      );
      assert.match(JSON.stringify(results?.[2].content), /请勿盲目重试/);
      assert.deepEqual((await reopened.getRun('abrupt'))?.error?.interruptedWriteTools, ['save']);
      assert.equal((await reopened.getRun('abrupt'))?.error?.retryable, false);
    } finally {
      await reopened.close();
    }
    const db = new DatabaseSync(file);
    try {
      const states = db.prepare('SELECT status, finished_at FROM tool_executions').all();
      assert.equal(states.length, 3);
      assert.ok(states.every((row) => row.status === 'interrupted' && typeof row.finished_at === 'number'));
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('工具审批和执行先记账；正常提交闭合记录，记账失败不执行', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'tool-intents-'));
  const file = join(dir, 'sessions.db');
  try {
    const repo = new SqliteSessionRepository(file);
    try {
      await repo.ensureSession('normal', {});
      const record = repo.recordToolExecutionIntent.bind(repo);
      const phases: string[] = [];
      t.mock.method(repo, 'recordToolExecutionIntent', async (intent: Parameters<typeof record>[0]) => {
        if (intent.runId === 'broken' && intent.status === 'in_flight') {
          throw new Error('intent write failed');
        }
        await record(intent);
        phases.push(intent.status);
      });
      let executions = 0;
      const runtime = new AgentRuntime({
        repo,
        model: 'fixture',
        buildSystemPrompts: () => [],
        approvalHandler: async () => {
          assert.equal(phases.at(-1), 'pending_approval');
          return true;
        },
        tools: [
          {
            name: 'save',
            description: 'Save',
            inputSchema: z.object({}),
            requiresApproval: true,
            async execute() {
              assert.equal(phases.at(-1), 'in_flight');
              executions++;
              return { content: [{ type: 'text', text: 'ok' }] };
            },
          },
        ],
        adapter: {
          protocol: 'chat',
          async *stream(request) {
            if (request.messages.at(-1)?.role !== 'tool') {
              yield { type: 'tool_call_done', id: 'same-provider-id', name: 'save', input: {} };
              yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
            } else {
              yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
            }
          },
        },
      });
      assert.equal((await runtime.run({ sessionId: 'normal', runId: 'ok', userInput: '保存' })).status, 'completed');
      assert.equal((await runtime.run({ sessionId: 'normal', runId: 'broken', userInput: '再保存' })).status, 'failed');
      assert.match((await repo.getRun('broken'))?.error?.message ?? '', /intent write failed/);
      assert.equal(executions, 1);
      assert.deepEqual(phases, ['pending_approval', 'in_flight', 'pending_approval']);
    } finally {
      await repo.close();
    }
    const db = new DatabaseSync(file);
    try {
      const states = db.prepare('SELECT run_id, status, finished_at FROM tool_executions ORDER BY rowid').all();
      assert.deepEqual(
        states.map((row) => [row.run_id, row.status]),
        [
          ['ok', 'completed'],
          ['broken', 'failed'],
        ]
      );
      assert.ok(states.every((row) => typeof row.finished_at === 'number'));
    } finally {
      db.close();
    }
    const reopened = new SqliteSessionRepository(file);
    try {
      await reopened.deleteSession('normal');
      assert.equal(await reopened.getRun('ok'), null);
    } finally {
      await reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Repository metadata, deletion, image attachments, and existingUserMessageId branching work end-to-end', async () => {
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('s-meta', { counter: 0 }, 'Initial Title');

  const updated = await repo.updateSessionMeta('s-meta', {
    title: 'Renamed Title',
    systemPrompt: 'Always respond in JSON.',
  });
  assert.equal(updated.title, 'Renamed Title');
  assert.equal(updated.systemPrompt, 'Always respond in JSON.');

  const receivedSystemPrompts: string[] = [];
  let turn = 0;
  const mockAdapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
      turn++;
      receivedSystemPrompts.push(req.systemPrompts.map((s) => s.text).join('\n'));
      yield { type: 'text_delta', delta: `Answer v${turn}` };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } };
    },
  };

  const runtime = new AgentRuntime<TestState>({
    adapter: mockAdapter,
    model: 'gpt-5',
    repo,
    tools: [],
    buildSystemPrompts: (state, custom) => [{ text: custom ?? 'default prompt' }, { text: JSON.stringify(state) }],
  });

  // Run 1 with image attachment
  await runtime.run({
    sessionId: 's-meta',
    userInput: 'Describe image',
    attachments: [
      {
        mimeType: 'image/png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      },
    ],
  });

  assert.ok(receivedSystemPrompts[0]?.includes('Always respond in JSON.'));
  const branch1 = await repo.getActiveBranchMessages('s-meta');
  assert.equal(branch1.length, 2);
  assert.equal(branch1[1].parentId, branch1[0].id);
  const userMsg = branch1[0]!;
  assert.equal(
    userMsg.content.some((b) => b.type === 'image'),
    true
  );

  // Run 2: retry/regenerate in place from userMsg without creating duplicate user message
  await repo.switchBranchLeaf('s-meta', userMsg.id);
  await runtime.run({
    sessionId: 's-meta',
    userInput: '',
    existingUserMessageId: userMsg.id,
  });

  const branch2 = await repo.getActiveBranchMessages('s-meta');
  assert.equal(branch2.length, 2);
  assert.equal(branch2[0]?.id, userMsg.id);
  assert.equal(branch2[1].parentId, userMsg.id);
  assert.equal((await repo.getAllSessionMessages('s-meta')).length, 3); // 1 user + 2 sibling assistant replies

  // Delete session cleanly even with parent_id foreign keys
  await repo.deleteSession('s-meta');
  assert.equal(await repo.getSession('s-meta'), null);
  await repo.close();
});

test('Blob hydration fails on missing inputs and tool images with existing ids still shed inline data', async () => {
  const { BlobStore } = await import('#agent/storage/blob-store.ts');
  const { externalizeContentBlocks, hydrateMessagesForModel } = await import('#agent/runtime/context/message-media.ts');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'blob-boundary-'));
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('missing-image', { counter: 0 });
  const store = new BlobStore(dir);
  const missingId = `${'0'.repeat(64)}.png`;
  try {
    const image = { type: 'image' as const, mimeType: 'image/png', blobId: missingId };
    for (const content of [
      [image],
      [{ type: 'tool_result' as const, toolCallId: 'c', toolName: 'read', isError: false, content: [image] }],
    ]) {
      assert.throws(
        () =>
          hydrateMessagesForModel(
            [{ id: 'm', sessionId: 'missing-image', parentId: null, role: 'user', content, createdAt: 1 }],
            store
          ),
        /Image blob unavailable/
      );
    }
    const data = Buffer.from('image-content').toString('base64');
    const external = externalizeContentBlocks(
      [{ type: 'tool_result', toolCallId: 'c', toolName: 'read', isError: false, content: [{ ...image, data }] }],
      store
    );
    const part = external[0].type === 'tool_result' ? external[0].content[0] : undefined;
    assert.ok(part?.type === 'image');
    assert.equal(part.data, undefined);
    assert.notEqual(part.blobId, missingId);
    assert.ok(store.has(part.blobId!));
    let modelCalls = 0;
    const adapter: ModelAdapter = {
      protocol: 'chat',
      async *stream() {
        modelCalls++;
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const runtime = new AgentRuntime({
      repo,
      blobStore: store,
      adapter,
      model: 'test',
      tools: [],
      buildSystemPrompts: () => [],
    });
    const result = await runtime.run({
      sessionId: 'missing-image',
      userInput: 'Read this image',
      attachments: [image],
    });
    assert.equal(result.status, 'failed');
    assert.equal(modelCalls, 0);
    assert.match((await repo.getRuns('missing-image'))[0]?.error?.message ?? '', /Image blob unavailable/);
  } finally {
    await repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BlobStore externalizes images out of SQLite/snapshots, hydrates for models, and serves /api/blobs safely @guardrail', {
  timeout: 8000,
}, async () => {
  const { default: express } = await import('express');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { BlobStore } = await import('#agent/storage/blob-store.ts');
  const { isValidBlobId } = await import('#agent/storage/media-codec.ts');
  const { createAgentRouter, agentErrorHandler } = await import('#server/agent-routes.ts');

  const blobDir = mkdtempSync(join(tmpdir(), 'agent-blobs-'));
  const blobStore = new BlobStore(blobDir);
  const samplePngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  // 1. 去重与路径校验单元测试
  const saved1 = blobStore.saveBase64('image/png', samplePngBase64);
  const saved2 = blobStore.saveBase64('image/png', samplePngBase64);
  assert.equal(saved1.blobId, saved2.blobId);
  assert.equal(isValidBlobId(saved1.blobId), true);
  assert.equal(isValidBlobId('../etc/passwd'), false);
  assert.equal(blobStore.readBuffer('../etc/passwd'), null);

  let hydratedAttachmentData: string | undefined;
  let hydratedToolImageData: string | undefined;
  let turn = 0;

  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(req): AsyncIterable<ModelStreamEvent> {
      turn++;
      if (turn === 1) {
        const userImg = req.messages.find((m) => m.role === 'user')?.content.find((b) => b.type === 'image');
        hydratedAttachmentData = userImg?.type === 'image' ? userImg.data : undefined;
        yield { type: 'tool_call_done', id: 'tc_img', name: 'emit_image', input: {} };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } };
      } else {
        const toolMsg = req.messages.find((m) => m.role === 'tool');
        const resultBlock = toolMsg?.content.find((b) => b.type === 'tool_result');
        const imgPart =
          resultBlock?.type === 'tool_result' ? resultBlock.content.find((p) => p.type === 'image') : undefined;
        hydratedToolImageData = imgPart?.type === 'image' ? imgPart.data : undefined;
        yield { type: 'text_delta', delta: 'Image processed' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } };
      }
    },
  };

  const emitImageTool: ToolDefinition<Record<string, never>, TestState> = {
    name: 'emit_image',
    description: 'Returns an inline image',
    inputSchema: z.object({}),
    async execute() {
      return { content: [{ type: 'image', mimeType: 'image/png', data: samplePngBase64 }] };
    },
  };

  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('blob-session', { counter: 0 });
  const service = new AgentService({
    repo,
    createInitialState: () => ({ counter: 0 }),
    blobStore,
    resolveModel: () => ({ adapter, model: 'vision-model', reasoningEffort: 'off' }),
    runtime: { tools: [emitImageTool], buildSystemPrompts: () => [{ text: 'sys' }] },
  });

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use(createAgentRouter(service, tmpdir()));
  app.use(agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const started = await service.startRun('blob-session', {
      input: 'Inspect this image',
      attachments: [{ mimeType: 'image/png', data: samplePngBase64 }],
    });
    const res = await started.completion;
    assert.equal(res.status, 'completed');

    // 模型在两轮调用中均应收到水合后的 base64 data
    assert.equal(hydratedAttachmentData, samplePngBase64);
    assert.equal(hydratedToolImageData, samplePngBase64);

    // 持久化的 SQLite 与快照消息应剥离 data，只保存 blobId
    const branch = await repo.getActiveBranchMessages('blob-session');
    const userImg = branch[0]?.content.find((b) => b.type === 'image');
    assert.equal(userImg?.type, 'image');
    if (userImg?.type === 'image') {
      assert.equal(userImg.data, undefined);
      assert.equal(userImg.blobId, saved1.blobId);
    }
    const toolBlock = branch[2]?.content.find((b) => b.type === 'tool_result');
    const toolImg = toolBlock?.type === 'tool_result' ? toolBlock.content.find((p) => p.type === 'image') : undefined;
    assert.equal(toolImg?.type, 'image');
    if (toolImg?.type === 'image') {
      assert.equal(toolImg.data, undefined);
      assert.equal(toolImg.blobId, saved1.blobId);
    }

    // HTTP 读取校验
    const okRes = await fetch(`${baseUrl}/api/blobs/${saved1.blobId}`);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('content-type'), 'image/png');
    assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
    const fetchedBase64 = Buffer.from(await okRes.arrayBuffer()).toString('base64');
    assert.equal(fetchedBase64, samplePngBase64);

    const badRes = await fetch(`${baseUrl}/api/blobs/not-a-valid-blob-id`);
    assert.equal(badRes.status, 400);

    const missingRes = await fetch(`${baseUrl}/api/blobs/${'0'.repeat(64)}.png`);
    assert.equal(missingRes.status, 404);
  } finally {
    await closeHttpServer(server);
    await service.close();
    await repo.close();
    rmSync(blobDir, { recursive: true, force: true });
  }
});

test('JSONL 写入失败时直接刷写、会话解绑和服务注销均显式报告失败', async (t) => {
  const { mkdtempSync, rmSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { TypedEventBus } = await import('#agent/core/event-bus.ts');
  const { TraceFileWriter } = await import('#agent/storage/trace-store.ts');
  const { attachAgentTraceListener, attachJsonlTraceListener } = await import(
    '#agent/listeners/jsonl-trace-listener.ts'
  );
  t.mock.method(console, 'error', () => {});
  const dir = mkdtempSync(join(tmpdir(), 'trace-flush-'));
  try {
    // 制造持久写入失败：目标 trace 文件路径被同名目录占用，appendFile 必然失败
    mkdirSync(join(dir, 'blocked.jsonl'));
    const writer = new TraceFileWriter(join(dir, 'blocked.jsonl'));
    writer.append(JSON.stringify({ type: 'turn_started' }));
    // 直接刷写：失败显式抛给调用方，而不是静默丢失
    await assert.rejects(writer.flush());

    const sessionBus = new TypedEventBus<import('#agent/protocol/types.ts').AgentEvent<TestState>>();
    const detach = attachJsonlTraceListener(sessionBus, dir, 'blocked');
    sessionBus.emit({ type: 'run_started', sessionId: 'blocked', runId: 'r1', timestamp: 1 });
    await assert.rejects(detach());
    await assert.rejects(detach.flush());

    // 监听器级：会话写入失败被统一追踪，由 flush() 报告；注销触发的最终刷写不产生未处理拒绝
    const bus = new TypedEventBus<import('#agent/protocol/types.ts').AgentEventEnvelope<TestState>>();
    const handle = attachAgentTraceListener<TestState>(bus, dir);
    bus.emit({
      type: 'turn_started',
      sessionId: 'blocked',
      runId: 'r1',
      turnIndex: 0,
      eventId: 'e1',
      timestamp: Date.now(),
      cursor: 1,
    } as import('#agent/protocol/types.ts').AgentEventEnvelope<TestState>);
    handle.unsubscribe();
    await assert.rejects(handle.flush());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('@guardrail 旧协议名从消息、账目和事件读取时升级为协议名', async () => {
  const repo = new SqliteSessionRepository(':memory:');
  try {
    await repo.ensureSession('s', {});
    await repo.appendMessage({
      sessionId: 's',
      id: 'legacy-message',
      role: 'assistant',
      content: [{ type: 'text', text: 'legacy' }],
      protocol: 'openai-chat' as never,
      createdAt: 1,
    });
    assert.equal((await repo.getAllSessionMessages('s'))[0]?.protocol, 'chat');

    const message = (await repo.getAllSessionMessages('s'))[0]!;
    await repo.appendSessionEvent('s', {
      type: 'message_committed',
      message: { ...message, protocol: 'anthropic-messages' as never },
    });
    const committed = (await repo.getEventsAfter(0)).find((event) => event.type === 'message_committed');
    assert.equal(committed?.type === 'message_committed' ? committed.message.protocol : undefined, 'messages');

    await repo.appendSessionEvent('s', {
      type: 'model_call_finished',
      call: {
        id: 'call-1',
        runId: 'run-1',
        sessionId: 's',
        protocol: 'google-gemini' as never,
        model: 'legacy-model',
        startedAt: 1,
        finishedAt: 2,
        usageComplete: true,
      },
    } as never);
    assert.equal((await repo.queryModelCalls({ sessionId: 's' })).calls[0]?.protocol, 'gemini');
  } finally {
    await repo.close();
  }
});
