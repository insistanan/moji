import assert from 'node:assert/strict';
import test from 'node:test';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import { AgentService } from '#agent/application/service/agent-service.ts';
import { AgentServiceError } from '#agent/application/service/service-error.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import type { ModelStreamEvent, StartRunRequest } from '#agent/protocol/types.ts';
import { HttpAgentClient, AgentClientError } from '#agent/client/http-client.ts';
import {
  createGate,
  createServiceFixture,
  approvalAdapter,
  approvedIncrement,
  startHttpServer,
  closeHttpServer,
  type TestState,
} from '#tests/agent-fixtures.ts';

test('@guardrail 结束事件内重入的新运行不会被旧运行收尾释放', async () => {
  const entered = createGate();
  const release = createGate();
  let calls = 0;
  const { repo, service } = await createServiceFixture({
    protocol: 'chat',
    async *stream() {
      if (++calls === 2) {
        entered.resolve();
        await release.promise;
      }
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 0 } };
    },
  });
  let next: Awaited<ReturnType<typeof service.startRun>> | undefined;
  const off = service.events.on('run_finished', async () => {
    off();
    next = await service.startRun('service-test', { input: 'next' });
  });
  try {
    const first = await service.startRun('service-test', { input: 'first' });
    await entered.promise;
    await first.completion;
    assert.ok(next);
    await assert.rejects(async () => await service.startRun('service-test', { input: 'busy' }), {
      code: 'SESSION_BUSY',
    });
    release.resolve();
    assert.equal((await next.completion).status, 'completed');
  } finally {
    release.resolve();
    off();
    await service.close();
    await repo.close();
  }
});

test('进程内会话档位在创建和更新时校验，null 恢复默认', async () => {
  const { repo, service } = await createServiceFixture(approvalAdapter());
  const invalid = 'unknown' as never;
  try {
    await assert.rejects(
      async () => await service.createSession('Invalid', 'invalid-mode', { approvalMode: invalid }),
      {
        code: 'INVALID_APPROVAL_MODE',
        status: 400,
      }
    );
    assert.equal(await repo.getSession('invalid-mode'), null);
    const session = await service.createSession('Strict', 'strict', { approvalMode: 'always_ask' });
    assert.equal(session.approvalMode, 'always_ask');
    await assert.rejects(async () => await service.updateSession(session.id, { approvalMode: invalid }), {
      code: 'INVALID_APPROVAL_MODE',
    });
    assert.equal((await service.updateSession(session.id, { title: 'Renamed' })).approvalMode, 'always_ask');
    assert.equal((await service.updateSession(session.id, { approvalMode: null })).approvalMode, 'default');
  } finally {
    await service.close();
    await repo.close();
  }
});

test('服务构造失败不安装外部后台任务监听器', async (t) => {
  const { BackgroundTaskManager } = await import('#agent/runtime/tasks/background-tasks.ts');
  const taskManager = new BackgroundTaskManager();
  const added = t.mock.method(taskManager, 'addListener');
  const repo = new SqliteSessionRepository(':memory:');
  try {
    assert.throws(
      () =>
        new AgentService({
          repo,
          taskManager,
          approvalTimeoutMs: -1,
          createInitialState: () => ({}),
          resolveModel: () => {
            throw new Error('不应调用模型');
          },
          runtime: { tools: [], buildSystemPrompts: () => [] },
        })
    );
    assert.equal(added.mock.callCount(), 0);
    assert.deepEqual(await repo.listSessions(), []);
  } finally {
    await taskManager.close();
    await repo.close();
  }
});

test('最后一个会话允许删除，重新装配保持零会话和空模型目录', async () => {
  const { createAgentKernel } = await import('#agent/index.ts');
  const repo = new SqliteSessionRepository(':memory:');
  const kernel = await createAgentKernel({ repo, models: [] });
  try {
    assert.deepEqual(await kernel.service.listSessions(), []);
    const session = await kernel.service.createSession('唯一会话', 'only');
    await assert.rejects(
      async () => await kernel.service.createSession('重复', 'only'),
      (error) => error instanceof AgentServiceError && error.code === 'SESSION_EXISTS'
    );
    await kernel.service.deleteSession(session.id);
    assert.deepEqual(await kernel.service.listSessions(), []);
    await assert.rejects(
      async () => await kernel.service.startRun('missing', { input: '不会创建会话' }),
      (error) => error instanceof AgentServiceError && error.code === 'SESSION_NOT_FOUND'
    );
    await kernel.close();
    const restored = await createAgentKernel({ repo, models: [] });
    try {
      assert.deepEqual(await restored.service.listSessions(), []);
    } finally {
      await restored.close();
    }
  } finally {
    await repo.close();
  }
});

test('附件超过四张仍被接收，非法 MIME、base64 和引用明确失败', async () => {
  const { validateAttachments, saveAttachments } = await import('#agent/application/service/attachments.ts');
  const { BlobStore } = await import('#agent/storage/blob-store.ts');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'attachment-contract-'));
  const blobStore = new BlobStore(dir);
  const attachments = Array.from({ length: 6 }, () => ({
    mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  }));
  try {
    for (const store of [undefined, blobStore]) {
      const prepared = saveAttachments(await validateAttachments(attachments, store), store);
      assert.equal(prepared.length, 6);
      assert.equal(
        prepared.every((image) => (store ? Boolean(image.blobId && !image.data) : Boolean(image.data))),
        true
      );
      for (const attachment of [
        { mimeType: 'image/svg+xml', data: 'aGVsbG8=' },
        { mimeType: 'image/png', data: '!!!!' },
        { mimeType: 'image/png', data: 'iVBORw0KGgo=' },
        { mimeType: 'image/png', data: 'aGVsbG8=bad' },
        { mimeType: 'image/png', data: 'data:image/jpeg;base64,aGVsbG8=' },
        { mimeType: 'image/png', blobId: '../../outside.png' },
      ]) {
        await assert.rejects(
          validateAttachments([attachment], store),
          (error) => error instanceof AgentServiceError && error.code === 'INVALID_ATTACHMENTS'
        );
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('待送达插话可修改和撤回，运行只消费最新版本', async () => {
  const started = createGate();
  const finish = createGate();
  const seen: string[] = [];
  const { repo, service } = await createServiceFixture({
    protocol: 'chat',
    async *stream(request) {
      started.resolve();
      await finish.promise;
      seen.push(
        ...request.messages.flatMap((message) =>
          message.content.flatMap((block) => (block.type === 'text' ? [block.text] : []))
        )
      );
      yield { type: 'text_delta', delta: 'OK' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  });
  try {
    const sessionId = 'service-test';
    const run = await service.startRun(sessionId, { input: '初始任务' });
    await started.promise;
    const edit = (await service.steerRun(sessionId, { runId: run.runId, input: '旧内容' })).steeringId;
    const remove = (await service.steerRun(sessionId, { runId: run.runId, input: '应撤回' })).steeringId;
    await service.editQueuedSteering(sessionId, run.runId, edit, '更新后的内容');
    await service.removeQueuedSteering(sessionId, run.runId, remove);
    assert.deepEqual(
      (await service.getQueuedSteering(sessionId)).items.map((item) => item.text),
      ['更新后的内容']
    );
    finish.resolve();
    await run.completion;
    assert.ok(seen.includes('更新后的内容'));
    assert.ok(!seen.includes('旧内容') && !seen.includes('应撤回'));
    assert.deepEqual((await service.getQueuedSteering(sessionId)).items, []);
  } finally {
    finish.resolve();
    await service.close();
    await repo.close();
  }
});

test('@guardrail 中断并发送在旧运行收尾期间保持会话互斥，且拒绝过期运行标识', async (t) => {
  const { BlobStore } = await import('#agent/storage/blob-store.ts');
  const { mkdtempSync, readdirSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'interrupt-attachments-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const waiting = createGate();
  const interrupted = createGate();
  const cleanup = createGate();
  let calls = 0;
  const { repo, service } = await createServiceFixture(
    {
      protocol: 'chat',
      async *stream({ signal }) {
        if (++calls === 1) {
          signal!.addEventListener('abort', interrupted.resolve, { once: true });
          waiting.resolve();
          await cleanup.promise;
        }
        yield { type: 'text_delta', delta: '答复' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    },
    0,
    [],
    { blobStore: new BlobStore(dir) }
  );
  try {
    const sessionId = 'service-test';
    const first = await service.startRun(sessionId, { input: '初始任务' });
    await waiting.promise;
    await assert.rejects(
      service.interruptRun(sessionId, 'stale', { input: '不会执行' }),
      (error) => error instanceof AgentServiceError && error.status === 409
    );
    await assert.rejects(
      service.interruptRun(sessionId, first.runId, {
        input: '无效资料不能中断当前任务',
        references: [{ source: 'project', text: ' ' }],
      }),
      (error) => error instanceof AgentServiceError && error.code === 'INVALID_REFERENCES'
    );
    const leaf = (await repo.getSession(sessionId))?.activeLeafId;
    const image = {
      mimeType: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    };
    for (const [invalid, code] of [
      [{ outputSchema: { name: 'bad name', schema: {} } }, 'INVALID_OUTPUT_SCHEMA'],
      [{ attachments: [image, { mimeType: 'image/png', data: 'aGVsbG8=bad' }] }, 'INVALID_ATTACHMENTS'],
      [{ existingUserMessageId: 'missing', attachments: [image] }, 'INVALID_RETRY_TARGET'],
    ] satisfies [StartRunRequest, string][]) {
      await assert.rejects(service.interruptRun(sessionId, first.runId, { input: '替换', ...invalid }), { code });
    }
    assert.deepEqual(readdirSync(dir), []);
    assert.equal((await repo.getSession(sessionId))?.activeLeafId, leaf);
    assert.equal((await repo.getRuns(sessionId)).length, 1);
    assert.equal((await service.getSessionState(sessionId)).activeRunId, first.runId);
    const followup = service.interruptRun(sessionId, first.runId, {
      input: '优先处理新要求',
      references: [{ source: 'project', key: 'new:v1', text: '新任务资料' }],
    });
    await Promise.race([interrupted.promise, followup.then(() => assert.fail('未中止旧运行'))]);
    await assert.rejects(
      async () => await service.startRun(sessionId, { input: '并发启动' }),
      (error) => error instanceof AgentServiceError && error.code === 'SESSION_BUSY'
    );
    cleanup.resolve();
    const next = await followup;
    assert.equal((await first.completion).status, 'cancelled');
    assert.equal((await next.completion).status, 'completed');
    const replacement = (await service.getSnapshot(sessionId)).activeBranch.filter(
      (message) => message.runId === next.runId
    );
    assert.deepEqual(
      replacement.map((message) => message.reference?.key ?? message.role),
      ['new:v1', 'user', 'assistant']
    );
    assert.equal((await service.getRun(next.runId)).triggerMessageId, replacement[1]!.id);
  } finally {
    cleanup.resolve();
    await service.close();
    await repo.close();
  }
});

test('中断预检等待期间旧运行结束，后继运行仍持有会话', async () => {
  const checking = createGate();
  const checked = createGate();
  const firstTurn = createGate();
  const nextTurn = createGate();
  let turns = 0;
  const { repo, service } = await createServiceFixture({
    protocol: 'chat',
    async *stream() {
      await (++turns === 1 ? firstTurn : nextTurn).promise;
      yield { type: 'text_delta', delta: '完成' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  });
  const sessionId = 'service-test';
  try {
    const first = await service.startRun(sessionId, { input: '第一轮' });
    const read = repo.getAllSessionMessages.bind(repo);
    repo.getAllSessionMessages = async (id) => {
      checking.resolve();
      await checked.promise;
      return read(id);
    };
    const replacing = service.interruptRun(sessionId, first.runId, {
      input: '重试',
      existingUserMessageId: (await service.getRun(first.runId)).triggerMessageId!,
    });
    await checking.promise;
    firstTurn.resolve();
    assert.equal((await first.completion).status, 'completed');
    const next = await service.startRun(sessionId, { input: '第二轮' });
    checked.resolve();
    await assert.rejects(replacing, { code: 'NO_ACTIVE_RUN' });
    assert.equal((await service.getSessionState(sessionId)).activeRunId, next.runId);
    nextTurn.resolve();
    assert.equal((await next.completion).status, 'completed');
    assert.equal((await repo.getRuns(sessionId)).length, 2);
  } finally {
    firstTurn.resolve();
    nextTurn.resolve();
    checked.resolve();
    await service.close();
    await repo.close();
  }
});

test('重连能恢复重试序号和新草稿，失败内容不重复，终态清除草稿', async () => {
  const retrying = createGate();
  const resume = createGate();
  const streaming = createGate();
  const finish = createGate();
  let attempts = 0;
  const { repo, service } = await createServiceFixture({
    protocol: 'messages',
    async *stream() {
      if (++attempts === 1) {
        yield { type: 'thinking_delta', delta: '失败思考' };
        yield { type: 'text_delta', delta: '旧草稿' };
        return;
      }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 0 } };
      yield { type: 'text_delta', delta: '' };
      yield { type: 'thinking_done', thinking: '' };
      retrying.resolve();
      await resume.promise;
      yield { type: 'text_delta', delta: '新回答' };
      streaming.resolve();
      await finish.promise;
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  });
  try {
    const run = await service.startRun('service-test', { input: '继续' });
    await Promise.race([retrying.promise, run.completion]);
    const before = await service.getSnapshot('service-test');
    assert.equal(before.streamingDraft?.retryAttempt, 1);
    assert.equal(before.streamingDraft?.thinking, '');
    assert.equal(before.streamingDraft?.text, '');
    assert.equal(before.activeBranch.at(-1)?.modelOutcome, 'failed');
    resume.resolve();
    await Promise.race([streaming.promise, run.completion]);
    const during = await service.getSnapshot('service-test');
    assert.equal(during.streamingDraft?.retryAttempt, undefined);
    assert.equal(during.streamingDraft?.text, '新回答');
    finish.resolve();
    assert.equal((await run.completion).status, 'completed');
    assert.equal((await service.getSnapshot('service-test')).streamingDraft, null);
  } finally {
    resume.resolve();
    finish.resolve();
    await service.close();
    await repo.close();
  }
});

test('Live drafts recover while SQLite and JSONL exclude stream deltas @guardrail', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { attachAgentTraceListener } = await import('#agent/listeners/jsonl-trace-listener.ts');
  const { readSessionJsonlTraces } = await import('#agent/storage/trace-store.ts');
  const dir = mkdtempSync(join(tmpdir(), 'stream-trace-'));
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const streaming = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream() {
      yield { type: 'thinking_delta', delta: 'Working' };
      yield { type: 'text_delta', delta: 'Partial answer' };
      entered();
      await gate;
      yield { type: 'thinking_done', thinking: 'Working' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 3 } };
    },
  };
  const { repo, service } = await createServiceFixture(adapter);
  const trace = attachAgentTraceListener(service.events, dir);
  const live: Array<{ cursor: number | null; type: string }> = [];
  service.events.onAny((event) => {
    live.push({ cursor: event.cursor, type: event.type });
  });
  try {
    const started = await service.startRun('service-test', { input: 'Stream' });
    await streaming;
    const snapshot = await service.getSnapshot('service-test');
    assert.equal(snapshot.streamingDraft?.text, 'Partial answer');
    assert.equal(snapshot.streamingDraft?.thinking, 'Working');
    assert.equal(snapshot.activeRunId, started.runId);
    assert.equal(snapshot.activeOperation, 'run');
    assert.ok(live.some((event) => event.cursor === null));
    assert.equal(
      (await service.getEventsAfter(0)).some((event) => event.type === 'model_stream'),
      false
    );
    const cursor = snapshot.eventCursor;
    release();
    await started.completion;
    assert.equal((await service.getSnapshot('service-test')).activeRunId, null);
    const replay = await service.getEventsAfter(cursor);
    assert.ok(replay.some((event) => event.type === 'run_finished'));
    assert.ok(replay.every((event) => event.cursor! > cursor && event.eventId && event.sessionId === 'service-test'));
    const sequences = (await repo.getSessionEvents('service-test')).map((event) => event.seq);
    assert.deepEqual(
      sequences,
      sequences.map((_seq, index) => index + 1)
    );
    const storedStream = (await repo.getSessionEvents('service-test')).filter((event) => event.type === 'model_stream');
    assert.deepEqual(
      storedStream.map((event) => (event.payload as { event: { type: string } }).event.type),
      ['thinking_done', 'done']
    );
    await trace.flush();
    const lines = readSessionJsonlTraces(dir, 'service-test');
    assert.ok(lines.some((line) => line.includes('run_finished')));
    assert.equal(
      lines.some((line) => /text_delta|thinking_delta/.test(line)),
      false
    );
  } finally {
    release();
    await service.close();
    trace.unsubscribe();
    await trace.flush();
    await repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AgentService broadcasts approval timeout and cancellation without executing state writes', async () => {
  for (const cancelled of [false, true]) {
    const { repo, service } = await createServiceFixture(approvalAdapter(), 20, [approvedIncrement]);
    const decisions: string[] = [];
    service.events.on('tool_approval_resolved', (event) => {
      decisions.push(event.decision);
    });
    if (cancelled) {
      service.events.on('tool_approval_requested', async (event) => await service.abortRun(event.runId));
    }
    try {
      const started = await service.startRun('service-test', { input: 'Wait for approval' });
      const result = await started.completion;
      assert.equal(result.status, cancelled ? 'cancelled' : 'completed');
      assert.deepEqual(decisions, [cancelled ? 'cancelled' : 'timed_out']);
      assert.equal((await repo.getDomainState('service-test')).counter, 0);
      assert.equal((await service.getSnapshot('service-test')).pendingApproval, null);
      const tool = (await repo.getActiveBranchMessages('service-test')).find((message) => message.role === 'tool');
      assert.ok(tool?.content.every((block) => block.type === 'tool_result' && block.isError));
    } finally {
      await service.close();
      await repo.close();
    }
  }
});

test('AgentService journals session lifecycle and preserves cursor monotonicity after deletion and reopen', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = mkdtempSync(join(tmpdir(), 'agent-journal-'));
  const path = join(directory, 'sessions.db');
  let repo = new SqliteSessionRepository<TestState>(path);
  try {
    await repo.ensureSession('kept', { counter: 0 });
    await repo.ensureSession('deleted', { counter: 0 });
    const first = await repo.appendSessionEvent('deleted', {
      type: 'session_created',
      sessionId: 'deleted',
      session: (await repo.getSession('deleted'))!,
    });
    await repo.deleteSession('deleted');
    assert.equal(await repo.getEventCursor(), first.cursor);
    const deleted = await repo.appendSessionEvent('deleted', { type: 'session_deleted', sessionId: 'deleted' });
    assert.ok(deleted.cursor! > first.cursor!);
    assert.deepEqual(
      (await repo.getEventsAfter(0)).map((event) => event.type),
      ['session_deleted']
    );
    await repo.close();
    repo = new SqliteSessionRepository<TestState>(path);
    assert.equal(await repo.getEventCursor(), deleted.cursor);
    const next = await repo.appendSessionEvent('kept', {
      type: 'state_updated',
      sessionId: 'kept',
      state: { counter: 1 },
    });
    assert.ok(next.cursor! > deleted.cursor!);
  } finally {
    await repo.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('同批写入按最新档位执行：保留已挂起审批、放开排队调用、收紧后阻止旧批准', { timeout: 6000 }, async () => {
  const secondStarted = createGate();
  const releaseSecond = createGate();
  const firstPending = createGate();
  const thirdPending = createGate();
  const prompts: string[] = [];
  const executed: string[] = [];
  const ids = ['first', 'second', 'third', 'fourth'];
  const decisions: string[] = [];
  let turn = 0;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream() {
      if (++turn === 1) {
        for (const id of ids) {
          yield { type: 'tool_call_done', id, name: approvedIncrement.name, input: {} };
        }
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 4 } };
        return;
      }
      yield { type: 'text_delta', delta: 'Finished' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 4, outputTokens: 1 } };
    },
  };
  const { repo, service } = await createServiceFixture(adapter, 4000, [
    {
      ...approvedIncrement,
      async execute(input, ctx) {
        executed.push(ctx.toolCallId);
        if (ctx.toolCallId === 'second') {
          secondStarted.resolve();
          await releaseSecond.promise;
        }
        return approvedIncrement.execute(input, ctx);
      },
    },
  ]);
  const id = 'service-test';
  service.events.on('tool_approval_resolved', ({ decision }) => {
    decisions.push(decision);
  });
  service.events.on('tool_approval_requested', ({ toolCallId }) => {
    prompts.push(toolCallId);
    if (toolCallId === 'first') {
      firstPending.resolve();
    } else if (toolCallId === 'third') {
      thirdPending.resolve();
    }
  });
  try {
    const { runId, completion } = await service.startRun(id, { input: '执行四次写入' });
    await firstPending.promise;
    await service.updateSession(id, { approvalMode: 'auto_allow' });
    assert.equal((await service.getSnapshot(id)).pendingApproval?.toolCallId, 'first');
    await service.approveTool(runId, 'first', true);
    await secondStarted.promise;
    await service.updateSession(id, { approvalMode: null });
    releaseSecond.resolve();
    await thirdPending.promise;
    await service.updateSession(id, { approvalMode: 'read_only' });
    await service.approveTool(runId, 'third', { decision: 'approve_session' });
    assert.equal((await completion).status, 'completed');
    const snapshot = await service.getSnapshot(id);
    assert.deepEqual(prompts, ['first', 'third']);
    assert.deepEqual(decisions, ['approved', 'approved']);
    assert.deepEqual(executed, ['first', 'second']);
    assert.equal(snapshot.session.domainState.counter, 2);
    assert.equal(snapshot.session.approvalMode, 'read_only');
    assert.deepEqual(snapshot.session.autoApprovedTools, []);
    assert.equal(snapshot.pendingApproval, null);
  } finally {
    releaseSecond.resolve();
    await service.close();
    await repo.close();
  }
});

test('AgentService supports deny feedback injection and persistent approve_session allowlist', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'agent-approval-'));
  const dbPath = join(dir, 'sessions.db');

  let callSeq = 0;
  let modelTurn = 0;
  let sawFeedback = false;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(req): AsyncIterable<ModelStreamEvent> {
      modelTurn++;
      if (modelTurn === 1) {
        yield { type: 'tool_call_done', id: `tc_${++callSeq}`, name: 'approved_increment', input: {} };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 2, outputTokens: 2 } };
      } else if (modelTurn === 2) {
        const lastTool = req.messages.at(-1);
        sawFeedback = JSON.stringify(lastTool?.content ?? []).includes('请先确认再执行');
        yield { type: 'tool_call_done', id: `tc_${++callSeq}`, name: 'approved_increment', input: {} };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 2, outputTokens: 2 } };
      } else if (modelTurn === 3) {
        // 同一运行中的第三次工具调用应直接自动放行
        yield { type: 'tool_call_done', id: `tc_${++callSeq}`, name: 'approved_increment', input: {} };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 2, outputTokens: 2 } };
      } else if (modelTurn === 4) {
        yield { type: 'text_delta', delta: 'First run done' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 2 } };
      } else if (modelTurn === 5) {
        // 第二次运行（模拟进程重启后重建 AgentService）同样应自动放行
        yield { type: 'tool_call_done', id: `tc_${++callSeq}`, name: 'approved_increment', input: {} };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 2, outputTokens: 2 } };
      } else {
        yield { type: 'text_delta', delta: 'Second run done' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 2 } };
      }
    },
  };

  let repo = new SqliteSessionRepository<TestState>(dbPath);
  await repo.ensureSession('s-policy', { counter: 0 });
  let service = new AgentService({
    repo,
    createInitialState: () => ({ counter: 0 }),
    resolveModel: () => ({ adapter, model: 'test-model', reasoningEffort: 'off' }),
    runtime: { tools: [approvedIncrement], buildSystemPrompts: () => [{ text: 'sys' }] },
  });

  const approvalPrompts: string[] = [];
  const feedbacks: Array<string | undefined> = [];
  service.events.on('tool_approval_requested', async (ev) => {
    assert.equal((await service.getSnapshot('s-policy')).pendingApproval?.toolCallId, ev.toolCallId);
    await assert.rejects(
      async () => await service.approveTool(ev.runId, 'stale-tool-call', true),
      (error: unknown) => error instanceof AgentServiceError && error.status === 404
    );
    approvalPrompts.push(ev.toolCallId);
    if (approvalPrompts.length === 1) {
      await service.approveTool(ev.runId, ev.toolCallId, { decision: 'deny', feedback: '请先确认再执行' });
    } else {
      await service.approveTool(ev.runId, ev.toolCallId, { decision: 'approve_session' });
    }
  });
  service.events.on('tool_approval_resolved', (ev) => {
    feedbacks.push(ev.feedback);
  });

  try {
    const firstRun = await (await service.startRun('s-policy', { input: 'Run 1' })).completion;
    assert.equal(firstRun.status, 'completed');
    assert.equal((await service.getSnapshot('s-policy')).pendingApproval, null);
    await assert.rejects(async () => await service.approveTool(firstRun.runId, 'tc_2', true), AgentServiceError);
    assert.equal(sawFeedback, true);
    assert.deepEqual(feedbacks, ['请先确认再执行', undefined]);
    assert.deepEqual(approvalPrompts, ['tc_1', 'tc_2']); // tc_3 未再弹窗审批
    assert.equal((await repo.getDomainState('s-policy')).counter, 2); // tc_2 与 tc_3 执行
    assert.deepEqual((await repo.getSession('s-policy'))?.autoApprovedTools, ['approved_increment']);

    // 模拟重启服务实例，从磁盘重新打开 SQLite 验证持久化白名单生效
    await service.close();
    await repo.close();
    repo = new SqliteSessionRepository<TestState>(dbPath);
    service = new AgentService({
      repo,
      createInitialState: () => ({ counter: 0 }),
      resolveModel: () => ({ adapter, model: 'test-model', reasoningEffort: 'off' }),
      runtime: { tools: [approvedIncrement], buildSystemPrompts: () => [{ text: 'sys' }] },
    });

    const restartedPrompts: string[] = [];
    service.events.on('tool_approval_requested', (ev) => {
      restartedPrompts.push(ev.toolCallId);
    });
    const secondRun = await (await service.startRun('s-policy', { input: 'Run 2 after restart' })).completion;
    assert.equal(secondRun.status, 'completed');
    assert.deepEqual(restartedPrompts, []);
    assert.equal((await repo.getDomainState('s-policy')).counter, 3);

    // 清空白名单后验证 updateSession 写库与事件生效
    const cleared = await service.updateSession('s-policy', { autoApprovedTools: [] });
    assert.deepEqual(cleared.autoApprovedTools, []);
  } finally {
    await service.close();
    await repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP mid-run steering queues input during active run and injects it into the next turn @guardrail', {
  timeout: 8000,
}, async () => {
  const { default: express } = await import('express');
  const { tmpdir } = await import('node:os');
  const { createAgentRouter, agentErrorHandler } = await import('#server/agent-routes.ts');

  let releaseTurn1!: () => void;
  let enteredTurn1!: () => void;
  const turn1Gate = new Promise<void>((resolve) => {
    releaseTurn1 = resolve;
  });
  const turn1Started = new Promise<void>((resolve) => {
    enteredTurn1 = resolve;
  });
  let turn = 0;
  let seenSteerText = false;

  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(req): AsyncIterable<ModelStreamEvent> {
      turn++;
      if (turn === 1) {
        enteredTurn1();
        await turn1Gate;
        yield { type: 'text_delta', delta: 'Initial partial conclusion.' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 5 } };
      } else {
        seenSteerText = req.messages.some(
          (m) => m.role === 'user' && m.content.some((b) => b.type === 'text' && b.text === '请顺便加上总结')
        );
        yield { type: 'text_delta', delta: 'Summary appended.' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 6, outputTokens: 4 } };
      }
    },
  };

  const { repo, service } = await createServiceFixture(adapter);
  const app = express();
  app.use(express.json());
  app.use(createAgentRouter(service, tmpdir()));
  app.use(agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  const client = new HttpAgentClient<TestState>(`http://127.0.0.1:${address.port}`);

  try {
    // 空闲时调用 steer 必须返回 409
    await assert.rejects(
      client.steerRun('service-test', { input: 'Should fail when idle' }),
      (err: unknown) => err instanceof AgentClientError && err.status === 409
    );

    const started = await client.startRun('service-test', { input: 'Start task' });
    await turn1Started;

    // 运行中发起插话：返回 202 且快照可见排队项
    const steerAck = await client.steerRun('service-test', { input: '请顺便加上总结' });
    assert.equal(steerAck.ok, true);
    assert.equal(steerAck.runId, started.runId);
    assert.equal(steerAck.queuedCount, 1);
    assert.equal((await client.getSession('service-test')).queuedSteering?.length, 1);

    // 放行第一轮：运行时应在完成前消费插话、入库用户消息并执行第二轮
    releaseTurn1();
    const events = await new Promise<string[]>((resolve) => {
      const seen: string[] = [];
      const check = setInterval(async () => {
        const all = (await service.getEventsAfter(0)).map((e) => e.type);
        if (all.includes('run_finished')) {
          clearInterval(check);
          resolve(all);
        } else {
          seen.splice(0, seen.length, ...all);
        }
      }, 20);
    });

    assert.ok(events.includes('steering_queued'));
    assert.ok(events.includes('steering_applied'));
    assert.equal(seenSteerText, true);

    const finalSnap = await client.getSession('service-test');
    assert.equal(finalSnap.activeRunId, null);
    assert.equal(finalSnap.queuedSteering?.length ?? 0, 0);
    assert.deepEqual(
      finalSnap.activeBranch.map((m) => m.role),
      ['user', 'assistant', 'user', 'assistant']
    );
  } finally {
    releaseTurn1?.();
    await closeHttpServer(server);
    await service.close();
    await repo.close();
  }
});

test('Normal interactive runs default to unlimited duration, token budget, and approval wait', async () => {
  const { DEFAULT_MAX_RUN_DURATION_MS, DEFAULT_MAX_TOTAL_TOKENS, DEFAULT_MODEL_TIMEOUT_MS } = await import(
    '#agent/runtime/guards/resilience.ts'
  );
  const { ApprovalBroker } = await import('#agent/application/approval/approval-broker.ts');
  assert.equal(DEFAULT_MAX_RUN_DURATION_MS, 0);
  assert.equal(DEFAULT_MAX_TOTAL_TOKENS, 0);
  assert.equal(DEFAULT_MODEL_TIMEOUT_MS, 0);
  for (const ms of [-1, 2_147_483_648, 0.5, NaN, Infinity]) {
    assert.throws(() => new ApprovalBroker(ms, (_, decision) => decision), /Invalid approval timeout/);
  }
  assert.doesNotThrow(() => new ApprovalBroker(2_147_483_647, (_, decision) => decision));

  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('unlimited-chat', { counter: 0 });
  const service = new AgentService({
    repo,
    createInitialState: () => ({ counter: 0 }),
    resolveModel: () => ({ adapter: approvalAdapter(), model: 'test-model', reasoningEffort: 'off' }),
    runtime: { tools: [approvedIncrement], buildSystemPrompts: () => [{ text: 'Test' }] },
  });
  let requested: { runId: string; toolCallId: string } | undefined;
  const approvalRequested = new Promise<void>((resolve) => {
    service.events.on('tool_approval_requested', (event) => {
      requested = { runId: event.runId, toolCallId: event.toolCallId };
      resolve();
    });
  });
  try {
    const started = await service.startRun('unlimited-chat', { input: 'Run with approval' });
    await approvalRequested;
    const pending = (await service.getSnapshot('unlimited-chat')).pendingApproval;
    assert.ok(pending);
    assert.equal(pending.expiresAt, undefined);
    await service.approveTool(requested!.runId, requested!.toolCallId, true);
    const result = await started.completion;
    assert.equal(result.status, 'completed');
    assert.equal((await repo.getDomainState('unlimited-chat')).counter, 1);
  } finally {
    await service.close();
    await repo.close();
  }
});

test('跨重启持久审批（Durable HITL）：重启保留 waiting_approval，批准续跑不重跑前置工具、防重复提交，支持拒绝反馈与取消', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { z } = await import('zod');
  const { createAgentKernel, defineTool, toolResult } = await import('#agent/index.ts');

  const dir = mkdtempSync(join(tmpdir(), 'durable-hitl-'));
  const dbPath = join(dir, 'sessions.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let readCount = 0;
  let writeCount: number = 0;
  let lastDeniedFeedbackSeen = '';

  const readTool = defineTool({
    name: 'read_step',
    description: '前置只读查询',
    schema: z.object({ key: z.string() }),
    readOnly: true,
    requiresApproval: false,
    execute(input) {
      readCount++;
      return toolResult.text(`read:${input.key}#${readCount}`);
    },
  });

  let changedInput = false;
  const writeTool = defineTool({
    name: 'write_step',
    description: '需审批的写操作',
    schema: z.object({ value: z.string() }),
    readOnly: false,
    requiresApproval: true,
    execute(input) {
      writeCount++;
      return toolResult.text(`wrote:${input.value}#${writeCount}`);
    },
  });

  const makeAdapter = (mode: 'approve' | 'deny' | 'abort'): ModelAdapter => ({
    protocol: 'chat',
    async *stream(req) {
      const hasToolResult = req.messages.some((m) => m.role === 'tool');
      if (!hasToolResult) {
        if (mode === 'approve') {
          yield { type: 'tool_call_start', id: 'tc-read', name: 'read_step' };
          yield { type: 'tool_call_done', id: 'tc-read', name: 'read_step', input: { key: 'k1' } };
          yield { type: 'tool_call_start', id: 'tc-write', name: 'write_step' };
          yield { type: 'tool_call_done', id: 'tc-write', name: 'write_step', input: { value: 'v1' } };
        } else {
          yield { type: 'tool_call_start', id: 'tc-write', name: 'write_step' };
          yield { type: 'tool_call_done', id: 'tc-write', name: 'write_step', input: { value: mode } };
        }
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 6 } };
        return;
      }
      const toolTexts = req.messages
        .filter((m) => m.role === 'tool')
        .flatMap((m) => m.content)
        .filter((b) => b.type === 'tool_result')
        .flatMap((b) => b.content)
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('\n');
      if (mode === 'deny') {
        lastDeniedFeedbackSeen = toolTexts;
      }
      yield { type: 'text_delta', delta: `final:${toolTexts}` };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 8 } };
    },
  });

  const openKernel = async (mode: 'approve' | 'deny' | 'abort') =>
    await createAgentKernel({
      profile: 'minimal',
      dbPath,
      tools: [readTool, writeTool],
      hooks: {
        beforeToolExecute({ toolName }) {
          if (changedInput && toolName === 'write_step') {
            return { input: { value: 'changed' } };
          }
        },
      },
      models: (selection) => ({
        adapter: makeAdapter(mode),
        model: selection.model ?? selection.modelKey ?? 'm1',
        reasoningEffort: selection.reasoningEffort ?? 'off',
      }),
    });

  // === 场景 1：批准续跑 + 同批前置工具不重跑 + 幂等防重 + 敏感凭证不落盘 ===
  const k1 = await openKernel('approve');
  const s1 = await k1.service.createSession('durable-approve');
  const waited1 = new Promise<{ runId: string; toolCallId: string }>((resolve) => {
    k1.service.events.on('tool_approval_requested', (ev) => resolve({ runId: ev.runId, toolCallId: ev.toolCallId }));
  });
  const started1 = await k1.service.startRun(s1.id, {
    modelKey: 'm1',
    apiKey: 'sk-secret-must-not-persist',
    input: '先读后写',
  });
  const req1 = await waited1;
  assert.equal(readCount, 1);
  assert.equal(writeCount, 0);
  const { triggerMessageId } = await k1.service.getRun(req1.runId);
  assert.ok(triggerMessageId);
  const receipt = await k1.service.appendReferences(s1.id, {
    anchorMessageId: triggerMessageId,
    runId: req1.runId,
    references: [{ source: 'project', key: 'approval:v1', text: '审批期间返回的资料' }],
  });
  assert.deepEqual(receipt, { queued: 1, duplicates: 0 });

  // 优雅停机保留待审批快照，模拟进程重启
  await k1.close({ preservePendingApprovals: true });
  assert.equal((await started1.completion).status, 'waiting_approval');

  // 校验数据库中未落盘 apiKey
  const verifyRepo = new SqliteSessionRepository(dbPath);
  try {
    const durable = await verifyRepo.getPendingApproval(req1.runId);
    assert.ok(durable);
    assert.equal('apiKey' in durable.resumeContext.modelSelection, false);
    assert.ok(durable.resumeContext.elapsedRunMs !== undefined && durable.resumeContext.elapsedRunMs >= 0);
  } finally {
    await verifyRepo.close();
  }

  // 重启后的新内核实例：应直接保留 waiting_approval 与 PendingApproval
  const k2 = await openKernel('approve');
  try {
    const runState = await k2.service.getRunState(req1.runId);
    assert.equal(runState.run.status, 'waiting_approval');
    assert.equal(runState.pendingApproval?.toolCallId, 'tc-write');
    assert.equal(runState.pendingApproval?.toolName, 'write_step');
    const sessState = await k2.service.getSessionState(s1.id);
    assert.equal(sessState.pendingApproval?.toolCallId, 'tc-write');
    assert.equal(sessState.activeRunId, req1.runId);
    assert.deepEqual(
      sessState.activeBranch.map((message) => message.role),
      ['user', 'assistant']
    );
    assert.equal((await k2.service.getReferenceInboxStats(s1.id)).pending, 1);

    // 存在待审批运行时并发新跑必须 409 拒绝
    await assert.rejects(
      async () => await k2.service.startRun(s1.id, { modelKey: 'm1', input: 'conflict' }),
      (err: unknown) => err instanceof AgentServiceError && err.status === 409
    );

    const finished1 = new Promise<string>((resolve) => {
      k2.service.events.on('run_finished', (ev) => {
        if (ev.runId === req1.runId) {
          resolve(ev.status);
        }
      });
    });

    await k2.service.approveTool(req1.runId, 'tc-write', { decision: 'approve_session' });
    // 幂等防重复提交：再次提交立即报 404
    await assert.rejects(
      async () => await k2.service.approveTool(req1.runId, 'tc-write', true),
      (err: unknown) => err instanceof AgentServiceError && err.code === 'APPROVAL_NOT_FOUND'
    );

    assert.equal(await finished1, 'completed');
    assert.equal(readCount, 1, '前置只读工具不能被重跑');
    assert.equal(writeCount, 1);
    assert.equal((await k2.service.getRunState(req1.runId)).pendingApproval, null);
    assert.equal((await k2.service.getRunState(req1.runId)).run.status, 'completed');
    const resumed = await k2.service.getSessionState(s1.id);
    assert.deepEqual(resumed.session.autoApprovedTools, ['write_step']);
    assert.deepEqual(
      resumed.activeBranch.map((message) => message.reference?.key ?? message.role),
      ['user', 'assistant', 'tool', 'approval:v1', 'assistant']
    );
    assert.deepEqual(
      resumed.activeBranch[2]!.content.flatMap((block) => (block.type === 'tool_result' ? [block.toolCallId] : [])),
      ['tc-read', 'tc-write']
    );
    assert.equal((await k2.service.getReferenceInboxStats(s1.id)).counts.committed, 1);
  } finally {
    await k2.close();
  }

  // === 场景 2：重启后拒绝并注入纠偏反馈续跑 ===
  const k3 = await openKernel('deny');
  const s2 = await k3.service.createSession('durable-deny');
  const waited2 = new Promise<{ runId: string; toolCallId: string }>((resolve) => {
    k3.service.events.on('tool_approval_requested', (ev) => resolve({ runId: ev.runId, toolCallId: ev.toolCallId }));
  });
  await k3.service.startRun(s2.id, { modelKey: 'm1', input: '写入操作' });
  const req2 = await waited2;
  await k3.close({ preservePendingApprovals: true });

  const k4 = await openKernel('deny');
  try {
    const finished2 = new Promise<string>((resolve) => {
      k4.service.events.on('run_finished', (ev) => {
        if (ev.runId === req2.runId) {
          resolve(ev.status);
        }
      });
    });
    await k4.service.updateSession(s2.id, { approvalMode: 'auto_allow' });
    const waiting = await k4.service.getSessionState(s2.id);
    assert.equal(waiting.session.approvalMode, 'auto_allow');
    assert.equal(waiting.pendingApproval?.toolCallId, req2.toolCallId);
    await assert.rejects(k4.service.updateSession(s2.id, { autoApprovedTools: ['write_step'] }), {
      code: 'SESSION_BUSY',
    });
    await k4.service.approveTool(req2.runId, req2.toolCallId, { decision: 'deny', feedback: '请改为只读方案' });
    assert.equal(await finished2, 'completed');
    assert.equal(writeCount, 1, '被拒绝的写工具不能执行');
    assert.match(lastDeniedFeedbackSeen, /请改为只读方案/);
  } finally {
    await k4.close();
  }

  // === 场景 3：重启后直接中止持久待审批运行 ===
  const k5 = await openKernel('abort');
  const s3 = await k5.service.createSession('durable-abort');
  const waited3 = new Promise<{ runId: string; toolCallId: string }>((resolve) => {
    k5.service.events.on('tool_approval_requested', (ev) => resolve({ runId: ev.runId, toolCallId: ev.toolCallId }));
  });
  await k5.service.startRun(s3.id, { modelKey: 'm1', input: '取消待审批' });
  const req3 = await waited3;
  await k5.close({ preservePendingApprovals: true });

  const k6 = await openKernel('abort');
  try {
    await k6.service.abortRun(req3.runId);
    const state = await k6.service.getRunState(req3.runId);
    assert.equal(state.run.status, 'cancelled');
    assert.equal(state.pendingApproval, null);
    assert.equal((await k6.service.getSessionState(s3.id)).pendingApproval, null);
  } finally {
    await k6.close();
  }

  for (const approvalMode of ['always_ask', 'read_only'] as const) {
    const before = await openKernel('deny');
    const session = await before.service.createSession(`恢复后切换至 ${approvalMode}`);
    const pending = new Promise<void>((resolve) =>
      before.service.events.on('tool_approval_requested', () => resolve())
    );
    const run = await before.service.startRun(session.id, { input: '等待确认写入' });
    await pending;
    await before.close({ preservePendingApprovals: true });
    const after = await openKernel('deny');
    const previousWrites: number = writeCount;
    try {
      await after.service.updateSession(session.id, { approvalMode });
      const decisions: string[] = [];
      after.service.events.on('tool_approval_resolved', (event) => {
        decisions.push(event.decision);
      });
      const finished = new Promise<void>((resolve) => after.service.events.on('run_finished', () => resolve()));
      await after.service.approveTool(run.runId, 'tc-write', { decision: 'approve_session' });
      await finished;
      const state = await after.service.getSessionState(session.id);
      assert.deepEqual(decisions, ['approved']);
      assert.deepEqual(state.session.autoApprovedTools, []);
      assert.equal(state.pendingApproval, null);
      assert.equal(writeCount - previousWrites, approvalMode === 'read_only' ? 0 : 1);
    } finally {
      await after.close();
    }
  }

  const writesBeforeChange = writeCount;
  const first = await openKernel('deny');
  const session = await first.service.createSession('参数变化');
  const ready = new Promise<void>((resolve) => first.service.events.on('tool_approval_requested', () => resolve()));
  const { runId } = await first.service.startRun(session.id, { input: '等待审批' });
  await ready;
  await first.close({ preservePendingApprovals: true });
  changedInput = true;
  const resumed = await openKernel('deny');
  try {
    const finished = new Promise<void>((resolve) => resumed.service.events.on('run_finished', () => resolve()));
    await resumed.service.approveTool(runId, 'tc-write', { decision: 'approve_session' });
    await finished;
    assert.equal(writeCount, writesBeforeChange);
    assert.match(lastDeniedFeedbackSeen, /参数已变化/);
    assert.deepEqual((await resumed.service.getSessionState(session.id)).session.autoApprovedTools, []);
  } finally {
    await resumed.close();
  }
});
