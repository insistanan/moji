import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import { AgentService } from '#agent/application/service/agent-service.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import type { ModelRequest, ModelSelection } from '#agent/protocol/types.ts';
import { HttpAgentClient } from '#agent/client/http-client.ts';
import { createGate, createServiceFixture, startHttpServer, closeHttpServer } from '#tests/agent-fixtures.ts';

test('BackgroundTaskManager enforces bounded buffer, session isolation, concurrency cap, timeout, and cancellation', async () => {
  const { BackgroundTaskManager } = await import('#agent/index.ts');
  const mgr = new BackgroundTaskManager({
    maxConcurrentPerSession: 2,
    maxRetainedPerSession: 4,
    maxOutputBufferChars: 1_200,
  });

  try {
    const ctxA = mgr.createToolContext({ sessionId: 'sess-a', runId: 'run-a', toolName: 'runner_a' });
    const ctxB = mgr.createToolContext({ sessionId: 'sess-b', runId: 'run-b', toolName: 'runner_b' });

    // 1. 有界环形输出缓冲区 & 逻辑偏移分片读取
    const h1 = ctxA.spawn({ title: 'Huge Log', kind: 'shell', wakeOnComplete: 'never' }, async (taskCtx) => {
      taskCtx.appendOutput('HEAD_DROPPED_'.repeat(120)); // ~1560 chars -> triggers head drop at 1200
      taskCtx.appendOutput('RETAINED_TAIL_END');
      return { summary: 'done-huge' };
    });
    const r1 = await h1.completion;
    assert.equal(r1.status, 'completed');
    assert.equal(r1.truncatedOutputHead, true);
    const sliceFromZero = ctxA.getOutput(h1.taskId, { offset: 0, limit: 500 });
    assert.ok(sliceFromZero);
    assert.equal(sliceFromZero.truncatedHead, true);
    assert.ok(sliceFromZero.offset > 0);
    const sliceTail = ctxA.getOutput(h1.taskId, { tailChars: 17 });
    assert.ok(sliceTail);
    assert.equal(sliceTail.content, 'RETAINED_TAIL_END');

    // 2. 会话隔离：sess-b 无法看到、读取或取消 sess-a 的任务
    assert.equal(ctxB.list().length, 0);
    assert.equal(ctxB.get(h1.taskId), undefined);
    assert.equal(ctxB.getOutput(h1.taskId), undefined);
    assert.equal(ctxB.cancel(h1.taskId), false);

    // 3. 超时自动失败
    const hTimeout = ctxA.spawn({ title: 'Slow Timeout', timeoutMs: 35, wakeOnComplete: 'never' }, async (taskCtx) => {
      await new Promise<void>((resolve) => {
        taskCtx.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    });
    const rTimeout = await hTimeout.completion;
    assert.equal(rTimeout.status, 'failed');
    assert.match(rTimeout.error ?? '', /timed out/i);
    // The cooperative runner exits after receiving its abort signal.
    await new Promise((resolve) => setImmediate(resolve));

    // 4. 并发上限 + 主动取消释放槽位
    let releaseWaiter!: () => void;
    const hRun1 = ctxA.spawn(
      { title: 'Hold 1', wakeOnComplete: 'never' },
      () =>
        new Promise<void>((res) => {
          releaseWaiter = res;
        })
    );
    const hRun2 = ctxA.spawn({ title: 'Hold 2', wakeOnComplete: 'never' }, async (taskCtx) => {
      await new Promise<void>((res) => {
        taskCtx.signal.addEventListener('abort', () => res(), { once: true });
      });
    });
    assert.throws(
      () => ctxA.spawn({ title: 'Hold 3', wakeOnComplete: 'never' }, async () => {}),
      /max concurrent background tasks/i
    );
    assert.equal(ctxA.cancel(hRun2.taskId, 'User stopped'), true);
    const rCancelled = await ctxA.wait(hRun2.taskId, 1000);
    assert.equal(rCancelled?.status, 'cancelled');
    assert.equal(rCancelled?.error, 'User stopped');
    releaseWaiter();
    await hRun1.completion;
  } finally {
    await mgr.close();
  }
});

test('后台任务等待人工输入时可取消，恢复后只消耗剩余时限，并行任务各自计时', async (t) => {
  const { BackgroundTaskManager, taskWaitHandler } = await import('#agent/runtime/tasks/background-tasks.ts');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  t.mock.method(performance, 'now', () => Date.now());
  const manager = new BackgroundTaskManager();
  t.after(() => manager.close());
  const spawn = async (title: string) => {
    const started = createGate();
    let taskSignal!: AbortSignal;
    const handle = manager.spawn(
      { sessionId: 's', runId: 'r', title, kind: 'subagent', timeoutMs: 100 },
      ({ signal }) => {
        taskSignal = signal;
        started.resolve();
        return new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      }
    );
    await started.promise;
    const setWaiting = taskWaitHandler(taskSignal);
    assert.ok(setWaiting);
    return { handle, setWaiting };
  };
  const first = await spawn('First');
  const second = await spawn('Second');
  const { setWaiting: pauseFirst } = first;
  const { setWaiting: pauseSecond } = second;
  let parentWaiting = false;
  const joined = manager.waitForRunTasks('r', 'subagent', new AbortController().signal, (waiting) => {
    parentWaiting = waiting;
  });
  t.mock.timers.tick(60);
  pauseFirst(true);
  assert.equal(parentWaiting, false);
  t.mock.timers.tick(30);
  pauseSecond(true);
  assert.equal(parentWaiting, true);
  t.mock.timers.tick(3_600_000);
  assert.equal(manager.cancelTask('s', second.handle.taskId), true);
  assert.equal((await second.handle.completion).status, 'cancelled');
  assert.equal(parentWaiting, true);
  pauseFirst(false);
  assert.equal(parentWaiting, false);
  t.mock.timers.tick(39);
  assert.equal(first.handle.status, 'running');
  t.mock.timers.tick(1);
  assert.match((await first.handle.completion).error ?? '', /timed out after 100ms/);
  await joined;
});

test('关闭后台任务时不挂载任务 HTTP 路由，单独隐藏元工具仍保留宿主管理接口', async () => {
  const { default: express } = await import('express');
  const { createAgentKernel } = await import('#agent/index.ts');
  const { createAgentRouter } = await import('#server/agent-routes.ts');
  for (const enabled of [false, true]) {
    const kernel = await createAgentKernel({
      models: [],
      backgroundTasks: { enabled },
      governance: { enableBackgroundTasks: false },
    });
    const session = await kernel.service.createSession('Tasks');
    const app = express();
    app.use(createAgentRouter(kernel.service));
    app.use((_req, res) => res.status(404).json({ code: 'ROUTE_NOT_MOUNTED' }));
    const { server, address } = await startHttpServer(app);
    try {
      const base = `http://127.0.0.1:${address.port}/api/sessions/${session.id}/tasks`;
      const listed = await fetch(base);
      assert.equal(listed.status, enabled ? 200 : 404);
      for (const [path, method] of [
        ['', 'GET'],
        ['/missing', 'GET'],
        ['/missing/cancel', 'POST'],
      ]) {
        if (enabled) {
          continue;
        }
        const response = await fetch(`${base}${path}`, { method });
        assert.equal(response.status, 404);
        assert.deepEqual(await response.json(), { code: 'ROUTE_NOT_MOUNTED' });
      }
    } finally {
      await closeHttpServer(server);
      await kernel.close();
    }
  }
});

test('task_* meta-tools, ephemeral task_progress vs durable events, and HTTP/HttpAgentClient task routes', async () => {
  const { default: express } = await import('express');
  const { tmpdir } = await import('node:os');
  const { createAgentKernel, defineTool } = await import('#agent/index.ts');
  const { agentErrorHandler, createAgentRouter } = await import('#server/agent-routes.ts');

  let releaseBg!: () => void;
  const bgDoneSignal = new Promise<void>((resolve) => {
    releaseBg = resolve;
  });

  const spawnJobTool = defineTool({
    name: 'spawn_job',
    description: 'Start an asynchronous background job and return immediately.',
    schema: z.object({ label: z.string() }),
    execute(input, ctx) {
      const handle = ctx.tasks.spawn(
        { title: input.label, kind: 'build', wakeOnComplete: 'never' },
        async (taskCtx) => {
          taskCtx.emitProgress('step-1', { pct: 50 });
          taskCtx.appendOutput('line1\n');
          await bgDoneSignal;
          taskCtx.appendOutput('line2\n');
          return { summary: `Build ${input.label} succeeded`, data: { ok: true } };
        }
      );
      return ctx.result.json({ taskId: handle.taskId, status: handle.status });
    },
  });

  let spawnedTaskId = '';
  let turnStage = 0;
  const kernel = await createAgentKernel({
    models: [
      {
        key: 'mock-bg',
        name: 'Mock BG',
        modelId: 'mock-bg-1',
        protocol: 'chat',
        adapter: {
          protocol: 'chat',
          async *stream(req) {
            turnStage++;
            if (turnStage === 1) {
              // 首轮：调用宿主异步工具 spawn_job
              yield {
                type: 'tool_call_done',
                id: 'call_spawn',
                name: 'spawn_job',
                input: { label: 'nightly-build' },
              };
              yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } };
              return;
            }
            if (turnStage === 2) {
              // 第二轮：工具立即返回 taskId 后，调用 task_list 与 task_output(waitMs)
              const lastToolMsg = req.messages.filter((m) => m.role === 'tool').at(-1);
              const firstPart = lastToolMsg?.content[0];
              const txt =
                firstPart?.type === 'tool_result' && firstPart.content[0]?.type === 'text'
                  ? firstPart.content[0].text
                  : '{}';
              spawnedTaskId = (JSON.parse(txt) as { taskId: string }).taskId;
              // 放出后台任务完成信号
              setTimeout(() => releaseBg(), 15);
              yield { type: 'tool_call_done', id: 'call_list', name: 'task_list', input: {} };
              yield {
                type: 'tool_call_done',
                id: 'call_out',
                name: 'task_output',
                input: { taskId: spawnedTaskId, waitMs: 2000, offset: 0, limit: 500 },
              };
              yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 15, outputTokens: 8 } };
              return;
            }
            yield { type: 'text_delta', delta: `Verified task ${spawnedTaskId}` };
            yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 6 } };
          },
        },
      },
    ],
    tools: [spawnJobTool],
  });

  const session = await kernel.service.createSession('Phase 2 HTTP Session', 'p2-http');
  const observedEvents: Array<{ type: string; cursor: number | null }> = [];
  const unsub = kernel.service.events.onAny((ev) => {
    if (ev.sessionId === session.id) {
      observedEvents.push({ type: ev.type, cursor: ev.cursor });
    }
  });

  const app = express();
  app.use(express.json());
  app.use(createAgentRouter(kernel.service, tmpdir()));
  app.use(agentErrorHandler);
  const { server, address } = await startHttpServer(app);

  try {
    const client = new HttpAgentClient(`http://127.0.0.1:${address.port}`);

    const res = await (
      await kernel.service.startRun(session.id, {
        input: 'Start async build and verify output',
        modelKey: 'mock-bg',
      })
    ).completion;
    assert.equal(res.status, 'completed');
    assert.ok(spawnedTaskId.startsWith('task-'));

    // 校验 ephemeral task_progress 不落库 (cursor=null)，而 task_spawned / task_completed 持久落库 (cursor!==null)
    const progressEvs = observedEvents.filter((e) => e.type === 'task_progress');
    assert.ok(progressEvs.length >= 1);
    assert.ok(progressEvs.every((e) => e.cursor === null));
    const spawnedEv = observedEvents.find((e) => e.type === 'task_spawned');
    const completedEv = observedEvents.find((e) => e.type === 'task_completed');
    assert.ok(spawnedEv && spawnedEv.cursor !== null);
    assert.ok(completedEv && completedEv.cursor !== null);

    // 校验 HTTP Client 查询、快照与取消路由
    const snapshot = await client.getSession(session.id);
    assert.equal(snapshot.backgroundTasks?.length, 1);
    assert.equal(snapshot.backgroundTasks?.[0]?.status, 'completed');

    const listed = await client.listTasks(session.id, 'completed');
    assert.equal(listed.tasks.length, 1);

    const outSlice = await client.getTaskOutput(session.id, spawnedTaskId, { offset: 0, limit: 100 });
    assert.equal(outSlice.content, 'line1\nline2\n');
    assert.deepEqual(outSlice.task.resultData, { ok: true });
    assert.equal('resultData' in listed.tasks[0]!, false);
    assert.equal('progressData' in snapshot.backgroundTasks![0]!, false);
    const durableTask = (await kernel.service.getEventsAfter(0)).find((event) => event.type === 'task_completed');
    assert.ok(durableTask?.type === 'task_completed');
    assert.equal('resultData' in durableTask.task, false);

    // 已完成任务再次调用 cancel 返回 cancelled=false
    const cancelRes = await client.cancelTask(session.id, spawnedTaskId, 'too late');
    assert.equal(cancelRes.cancelled, false);
    assert.equal(cancelRes.task.status, 'completed');
  } finally {
    unsub();
    await closeHttpServer(server);
    await kernel.close();
  }
});

test('background task timeout and cancel settle once, with bounded shutdown for an uncooperative runner', async () => {
  const { BackgroundTaskManager } = await import('#agent/index.ts');
  const terminal: string[] = [];
  const manager = new BackgroundTaskManager({
    maxConcurrentPerSession: 1,
    shutdownGraceMs: 15,
    listener: {
      onFinished: ({ task }) => {
        terminal.push(task.status);
      },
    },
  });
  let leave!: () => void;
  const gate = new Promise<void>((resolve) => {
    leave = resolve;
  });
  const first = manager.spawn({ sessionId: 'a', title: 'Timeout', timeoutMs: 5 }, () => gate);
  const second = manager.spawn({ sessionId: 'b', title: 'Cancel' }, () => gate);
  try {
    assert.equal(manager.cancelTask('b', second.taskId), true);
    assert.equal((await second.completion).status, 'cancelled');
    assert.equal((await first.completion).status, 'failed');
    assert.equal((await manager.waitForTask('a', first.taskId))?.status, 'failed');
    assert.throws(
      () => manager.spawn({ sessionId: 'a', title: 'No second live runner' }, async () => {}),
      /max concurrent/
    );
    await assert.rejects(manager.close(), /did not exit within 15ms/);
  } finally {
    leave();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(terminal, ['cancelled', 'failed']);
});

test('AgentService shuts down a foreground model and a dependent background runner together', {
  timeout: 3000,
}, async () => {
  const modelStarted = createGate();
  const modelAborted = createGate();
  const runnerStarted = createGate();
  let runnerExited = false;
  const { repo, service } = await createServiceFixture({
    protocol: 'chat',
    async *stream({ signal }) {
      assert.ok(signal);
      const onAbort = () => modelAborted.resolve();
      signal.addEventListener('abort', onAbort, { once: true });
      modelStarted.resolve();
      await modelAborted.promise;
      signal.removeEventListener('abort', onAbort);
      signal.throwIfAborted();
    },
  });
  try {
    const task = service.getTaskManager().spawn(
      {
        sessionId: 'service-test',
        title: 'Wait for model abort',
        wakeOnComplete: 'never',
      },
      async ({ signal }) => {
        runnerStarted.resolve();
        await modelAborted.promise;
        assert.equal(signal.aborted, true);
        runnerExited = true;
      }
    );
    const run = await service.startRun('service-test', { input: 'Start foreground model' });
    await Promise.all([modelStarted.promise, runnerStarted.promise]);
    await service.close();
    assert.equal(runnerExited, true);
    assert.equal((await run.completion).status, 'cancelled');
    assert.equal((await task.completion).status, 'cancelled');
  } finally {
    modelAborted.resolve();
    try {
      await service.close();
    } finally {
      await repo.close();
    }
  }
});

test('background outputs bound the read, progress frames, and completion metadata independently', async () => {
  const { BackgroundTaskManager } = await import('#agent/index.ts');
  const outputFrames: string[] = [];
  const manager = new BackgroundTaskManager({
    maxOutputBufferChars: 1024,
    listener: {
      onProgress: (event) => {
        if (event.outputDelta) {
          outputFrames.push(event.outputDelta);
        }
      },
    },
  });
  try {
    const large = 'x'.repeat(100_000);
    const task = manager.spawn({ sessionId: 'a', title: 'Large result' }, async (ctx) => {
      ctx.emitProgress(large, { large });
      ctx.appendOutput(large + 'tail');
      return { summary: large, data: { large } };
    });
    const result = await task.completion;
    assert.equal(result.status, 'completed');
    assert.equal(result.resultDataTruncated, true);
    assert.equal(result.progressDataTruncated, true);
    assert.ok((result.resultText?.length ?? Infinity) <= 1500);
    assert.ok(outputFrames[0]!.length <= 8000);
    const slice = manager.getOutput('a', task.taskId, { tailChars: 4 });
    assert.equal(slice?.content, 'tail');
    assert.equal(slice?.nextOffset, 100_004);
    assert.equal(slice?.totalBufferedChars, 1024);
    assert.ok(JSON.stringify(slice).length < 4000);
    const invalid = manager.spawn({ sessionId: 'a', title: 'Unserializable payload' }, async () => ({
      data: { value: 1n },
    }));
    assert.equal((await invalid.completion).status, 'failed');
  } finally {
    await manager.close();
  }
});

test('background wake waits for its source branch and retries a failed model resolution without writing user history', async () => {
  const requests: ModelRequest[] = [];
  const selections: ModelSelection[] = [];
  let resolverOffline = false;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      requests.push(request);
      yield { type: 'text_delta', delta: 'Reply' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const repo = new SqliteSessionRepository(':memory:');
  const service = new AgentService({
    repo,
    createInitialState: () => ({}),
    autoCompact: { enabled: false },
    resolveModel: (selection) => {
      if (resolverOffline) {
        throw new Error('Resolver unavailable');
      }
      selections.push(selection);
      return { adapter, model: 'test', reasoningEffort: 'off' };
    },
    runtime: { tools: [], buildSystemPrompts: () => [] },
  });
  let finishTask!: () => void;
  const gate = new Promise<void>((resolve) => {
    finishTask = resolve;
  });
  try {
    const { id } = await service.createSession('Wake branches');
    await (await service.startRun(id, { input: 'Source branch', modelKey: 'first' })).completion;
    const source = (await service.getSnapshot(id)).session.activeLeafId!;
    const task = service.getTaskManager().spawn({ sessionId: id, title: 'Source job' }, async () => {
      await gate;
      return 'Result from source';
    });
    await service.switchBranch(id, null);
    const latestSelection = { modelKey: 'latest', firstTokenTimeoutMs: 0, streamIdleTimeoutMs: 240_000 };
    await (await service.startRun(id, { input: 'Other branch', ...latestSelection })).completion;
    finishTask();
    await task.completion;
    let events = await service.getEventsAfter(0);
    assert.ok(
      events.some(
        (event) => event.type === 'task_wake_deferred' && event.reason === 'branch' && event.taskId === task.taskId
      )
    );
    assert.equal(requests.length, 2);
    resolverOffline = true;
    await service.switchBranch(id, source);
    events = await service.getEventsAfter(0);
    assert.ok(
      events.some(
        (event) =>
          event.type === 'task_wake_failed' && event.taskId === task.taskId && event.error === 'Resolver unavailable'
      )
    );
    resolverOffline = false;
    const delivered = new Promise<string>((resolve) => {
      const off = service.events.on('task_wake_delivered', (event) => {
        if (event.taskId === task.taskId) {
          off();
          resolve(event.runId);
        }
      });
    });
    await service.switchBranch(id, source);
    const wakeRunId = await delivered;
    assert.deepEqual(selections.at(-1), latestSelection);
    assert.ok(
      requests
        .at(-1)
        ?.messages.some(
          (message) =>
            message.id.startsWith('background-task-notifications-') &&
            message.content.some((block) => block.type === 'text' && block.text.includes('Result from source'))
        )
    );
    assert.equal(
      (await service.getSnapshot(id)).allMessages.some(
        (message) => message.role === 'user' && message.runId === wakeRunId
      ),
      false
    );
  } finally {
    finishTask();
    await service.close();
    await repo.close();
  }
});

test('后台通知随续写取消或流中断时留在队列，下次输入成功后只确认一次', async () => {
  for (const stop of ['cancel', 'incomplete']) {
    const started = createGate();
    const release = createGate();
    const continuing = createGate();
    const finish = createGate();
    const requests: string[] = [];
    const { repo, service } = await createServiceFixture(
      {
        protocol: 'chat',
        async *stream(request) {
          requests.push(JSON.stringify(request.messages));
          const turn = requests.length;
          if (turn === 1) {
            started.resolve();
            await release.promise;
          }
          yield { type: 'text_delta', delta: '答复' };
          if (turn === 3 && stop === 'cancel') {
            continuing.resolve();
            await finish.promise;
          }
          const stopReason = turn === 2 ? 'max_tokens' : turn === 3 ? 'incomplete' : 'end_turn';
          yield { type: 'done', stopReason, usage: { inputTokens: 2, outputTokens: 1 } };
        },
      },
      1000,
      [],
      { runtime: { maxModelRetries: 0 } }
    );
    const sessionId = 'service-test';
    const delivered: string[] = [];
    service.events.on('task_wake_delivered', (event) => {
      delivered.push(event.taskId);
    });
    try {
      const first = await service.startRun(sessionId, { input: '查询' });
      await started.promise;
      const task = service.getTaskManager().spawn({ sessionId, title: '查询' }, async () => '后台查询结果');
      await task.completion;
      release.resolve();
      if (stop === 'cancel') {
        await Promise.race([continuing.promise, first.completion.then(() => assert.fail('续写前运行已结束'))]);
        await service.abortRun(first.runId);
        finish.resolve();
      }
      assert.equal((await first.completion).status, stop === 'cancel' ? 'cancelled' : 'failed');
      assert.deepEqual(delivered, []);
      const next = await service.startRun(sessionId, { input: '继续' });
      assert.equal((await next.completion).status, 'completed');
      assert.deepEqual(
        requests.map((text) => text.includes('后台查询结果')),
        [false, true, true, true]
      );
      assert.deepEqual(delivered, [task.taskId]);
    } finally {
      release.resolve();
      finish.resolve();
      await service.close();
      await repo.close();
    }
  }
});

test('宿主过滤多批通知时不反复唤醒，后续对话仍可分批确认', async () => {
  const started = createGate();
  const release = createGate();
  const requests: ModelRequest[] = [];
  const filtered: string[] = [];
  let filter = true;
  const { repo, service } = await createServiceFixture(
    {
      protocol: 'chat',
      async *stream(request) {
        requests.push(request);
        if (requests.length === 1) {
          started.resolve();
          await release.promise;
        }
        if (filter && requests.length > 3) {
          throw new Error('重复唤醒');
        }
        yield { type: 'text_delta', delta: '收到' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 1 } };
      },
    },
    0,
    [],
    {
      hooks: {
        beforeModelRequest({ request }) {
          const notice = request.messages.find((m) => m.id.startsWith('background-task-notifications-'));
          if (!filter || !notice) {
            return;
          }
          filtered.push(JSON.stringify(notice.content));
          if (filtered.length === 1) {
            return { ...request, messages: request.messages.filter((m) => m !== notice) };
          }
          notice.content = [{ type: 'text', text: '已过滤' }];
        },
      },
    }
  );
  const sessionId = 'service-test';
  const ids: string[] = [];
  const delivered: string[] = [];
  service.events.on('task_wake_delivered', (event) => {
    delivered.push(event.taskId);
  });
  try {
    const first = await service.startRun(sessionId, { input: '查询' });
    await started.promise;
    for (let i = 0; i < 9; i++) {
      const task = service.getTaskManager().spawn({ sessionId, title: '查询' }, async () => `后台结果-${i}`);
      ids.push(task.taskId);
      await task.completion;
    }
    release.resolve();
    // completion 包含运行结束后的自动唤醒检查，单独等待 run_finished 会漏掉多开的运行。
    assert.equal((await first.completion).status, 'completed');
    assert.equal((await repo.getRuns(sessionId)).length, 1);
    assert.equal(filtered.length, 2);
    assert.doesNotMatch(filtered[0], /后台结果-8/);
    assert.match(filtered[1], /后台结果-8/);
    assert.doesNotMatch(JSON.stringify(requests), /后台结果/);
    assert.deepEqual(delivered, []);
    filter = false;
    for (const input of ['继续', '还有吗']) {
      const run = await service.startRun(sessionId, { input });
      assert.equal((await run.completion).status, 'completed');
    }
    assert.equal(requests.length, 5);
    assert.match(JSON.stringify(requests[3].messages), /后台结果-7/);
    assert.match(JSON.stringify(requests[4].messages), /后台结果-8/);
    assert.deepEqual(delivered, ids);
  } finally {
    release.resolve();
    await service.close();
    await repo.close();
  }
});

test('dual-channel self-wake notifies the active run, starts a wake run when idle, and defers across compaction', async () => {
  const { createAgentKernel, defineTool } = await import('#agent/index.ts');

  const hookEvents: string[] = [];
  const usedModels: string[] = [];
  const receivedPrompts: string[] = [];

  let releaseSlowForeground!: () => void;
  const slowForegroundGate = new Promise<void>((resolve) => {
    releaseSlowForeground = resolve;
  });

  let finishSteerBg!: () => void;
  const steerBgGate = new Promise<void>((resolve) => {
    finishSteerBg = resolve;
  });

  let finishIdleBg!: () => void;
  const idleBgGate = new Promise<void>((resolve) => {
    finishIdleBg = resolve;
  });

  let finishCompactBg!: () => void;
  const compactBgGate = new Promise<void>((resolve) => {
    finishCompactBg = resolve;
  });

  let scenario = 'steer-while-running';
  let step = 0;

  const spawnWakeJob = defineTool({
    name: 'spawn_wake_job',
    description: 'Spawn background task for self-wake test.',
    schema: z.object({ mode: z.enum(['steer', 'idle', 'compact']), title: z.string() }),
    execute(input, ctx) {
      const gate = input.mode === 'steer' ? steerBgGate : input.mode === 'idle' ? idleBgGate : compactBgGate;
      const handle = ctx.tasks.spawn({ title: input.title, kind: 'worker' }, async () => {
        await gate;
        return { summary: `Payload from ${input.title}` };
      });
      return { taskId: handle.taskId, status: handle.status };
    },
  });

  const waitForegroundTool = defineTool({
    name: 'wait_foreground',
    description: 'Hold active run until released.',
    schema: z.object({}),
    async execute(_input, ctx) {
      await slowForegroundGate;
      return ctx.result.text('foreground done');
    },
  });

  let releaseCompactionStream!: () => void;
  const compactionGate = new Promise<void>((resolve) => {
    releaseCompactionStream = resolve;
  });

  const makeMockAdapter = (modelName: string) => ({
    protocol: 'chat' as const,
    async *stream(req: {
      systemPrompts: Array<{ text: string }>;
      messages: Array<{ id?: string; role: string; content: Array<{ type: string; text?: string }> }>;
    }) {
      const sys = req.systemPrompts.map((s) => s.text).join('\n');
      if (sys.includes('对话压缩引擎')) {
        await compactionGate;
        yield { type: 'text_delta' as const, delta: '## 目标\nCompacted during bg task' };
        yield { type: 'done' as const, stopReason: 'end_turn' as const, usage: { inputTokens: 10, outputTokens: 5 } };
        return;
      }

      usedModels.push(modelName);
      const persistentMessages = req.messages.filter((m) => !m.id?.startsWith('ephemeral-tail-'));
      const lastUser = [...persistentMessages].reverse().find((m) => m.role === 'user');
      const lastUserText = lastUser?.content.find((c) => c.type === 'text')?.text ?? '';
      const lastMsgRole = persistentMessages.at(-1)?.role;
      receivedPrompts.push(lastUserText);
      step++;

      if (scenario === 'steer-while-running') {
        if (step === 1) {
          yield {
            type: 'tool_call_done' as const,
            id: 'tc_bg1',
            name: 'spawn_wake_job',
            input: { mode: 'steer', title: 'SteerJob' },
          };
          yield { type: 'tool_call_done' as const, id: 'tc_fg1', name: 'wait_foreground', input: {} };
          yield { type: 'done' as const, stopReason: 'tool_use' as const, usage: { inputTokens: 10, outputTokens: 5 } };
          return;
        }
        if (step === 2) {
          // 后台通知只进入下一次模型请求的临时尾消息。
          assert.match(lastUserText, /\[Background Task Completed\] "SteerJob"/);
          yield { type: 'text_delta' as const, delta: 'Steer wake handled inside active run' };
          yield { type: 'done' as const, stopReason: 'end_turn' as const, usage: { inputTokens: 10, outputTokens: 5 } };
          return;
        }
      }

      if (scenario === 'idle-new-run') {
        if (lastUserText.includes('Start idle job') && lastMsgRole !== 'tool') {
          yield {
            type: 'tool_call_done' as const,
            id: 'tc_idle',
            name: 'spawn_wake_job',
            input: { mode: 'idle', title: 'IdleJob' },
          };
          yield { type: 'done' as const, stopReason: 'tool_use' as const, usage: { inputTokens: 10, outputTokens: 5 } };
          return;
        }
        if (lastMsgRole === 'tool' && !lastUserText.includes('[Background Task Completed]')) {
          // 先直接结束回合，让会话回到 idle
          yield { type: 'text_delta' as const, delta: 'Dispatched IdleJob, standing by.' };
          yield { type: 'done' as const, stopReason: 'end_turn' as const, usage: { inputTokens: 10, outputTokens: 5 } };
          return;
        }
        yield { type: 'text_delta' as const, delta: 'Woken from idle and summarized IdleJob.' };
        yield { type: 'done' as const, stopReason: 'end_turn' as const, usage: { inputTokens: 10, outputTokens: 5 } };
        return;
      }

      if (scenario === 'compact-defer') {
        if (lastUserText.includes('Start compact job') && lastMsgRole !== 'tool') {
          yield {
            type: 'tool_call_done' as const,
            id: 'tc_cmp',
            name: 'spawn_wake_job',
            input: { mode: 'compact', title: 'CompactJob' },
          };
          yield { type: 'done' as const, stopReason: 'tool_use' as const, usage: { inputTokens: 10, outputTokens: 5 } };
          return;
        }
        if (!lastUserText.includes('[Background Task Completed]')) {
          yield { type: 'text_delta' as const, delta: 'CompactJob dispatched.' };
          yield { type: 'done' as const, stopReason: 'end_turn' as const, usage: { inputTokens: 10, outputTokens: 5 } };
          return;
        }
        yield { type: 'text_delta' as const, delta: 'Drained after compaction.' };
        yield { type: 'done' as const, stopReason: 'end_turn' as const, usage: { inputTokens: 10, outputTokens: 5 } };
        return;
      }

      yield { type: 'text_delta' as const, delta: 'ok' };
      yield { type: 'done' as const, stopReason: 'end_turn' as const, usage: { inputTokens: 5, outputTokens: 2 } };
    },
  });

  const kernel = await createAgentKernel({
    models: [
      {
        key: 'default-m',
        name: 'Default M',
        modelId: 'model-default',
        protocol: 'chat',
        adapter: makeMockAdapter('model-default'),
      },
      {
        key: 'special-m',
        name: 'Special M',
        modelId: 'model-special',
        protocol: 'chat',
        adapter: makeMockAdapter('model-special'),
      },
    ],
    tools: [spawnWakeJob, waitForegroundTool],
    hooks: {
      onBackgroundTaskEvent: ({ event, task }) => {
        hookEvents.push(`${event}:${task.title}`);
        // 观察者修改收到的对象也不能抑制已经安排的唤醒。
        if (event === 'completed') {
          task.wakeOnComplete = 'never';
        }
      },
    },
  });

  const wakeModes: Array<{ taskId: string; mode: string; runId?: string }> = [];
  const unsubWake = kernel.service.events.on('task_wake_queued', (ev) => {
    wakeModes.push({ taskId: ev.taskId, mode: ev.mode, runId: ev.runId });
  });

  try {
    // 1. 运行中在下一轮通知模型，不触发 409
    const s1 = await kernel.service.createSession('Wake Steer', 'wake-steer');
    const run1 = await kernel.service.startRun(s1.id, { input: 'Run slow fg + bg steer', modelKey: 'special-m' });
    // 等待 tool_started('wait_foreground') 后先完成 SteerJob，再释放 wait_foreground
    await new Promise<void>((resolve) => {
      const off = kernel.service.events.on('tool_started', (ev) => {
        if (ev.runId === run1.runId && ev.toolName === 'wait_foreground') {
          off();
          resolve();
        }
      });
    });
    finishSteerBg();
    // 让 SteerJob 异步微任务完成并投递 task_wake_queued
    await new Promise((resolve) => setTimeout(resolve, 25));
    releaseSlowForeground();

    const r1Res = await run1.completion;
    assert.equal(r1Res.status, 'completed');
    assert.ok(wakeModes.some((w) => w.mode === 'steer' && w.runId === run1.runId));

    // 2. 会话空闲时自动拉起新唤醒回合，并继承原会话的 special-m 模型选择
    scenario = 'idle-new-run';
    const s2 = await kernel.service.createSession('Wake Idle', 'wake-idle');
    const wakeRunStarted = new Promise<string>((resolve) => {
      const off = kernel.service.events.on('task_wake_queued', (ev) => {
        if (ev.sessionId === s2.id && ev.mode === 'new_run' && ev.runId) {
          off();
          resolve(ev.runId);
        }
      });
    });
    const run2 = await (await kernel.service.startRun(s2.id, { input: 'Start idle job', modelKey: 'special-m' }))
      .completion;
    assert.equal(run2.status, 'completed');
    assert.equal((await kernel.service.getSnapshot(s2.id)).activeOperation, null);

    const wakeRunFinished = new Promise<string>((resolve) => {
      const off = kernel.service.events.on('run_finished', (ev) => {
        if (ev.sessionId === s2.id && ev.runId !== run2.runId) {
          off();
          resolve(ev.runId);
        }
      });
    });

    const callsBeforeIdleWake = usedModels.length;
    finishIdleBg();
    const wakeRunId = await wakeRunStarted;
    const finishedWakeRunId = await wakeRunFinished;
    assert.equal(finishedWakeRunId, wakeRunId);
    assert.equal(usedModels[callsBeforeIdleWake], 'model-special');
    assert.match(receivedPrompts.at(-1) ?? '', /Payload from IdleJob/);

    // 3. 压缩期间完成的任务安全暂存并在压缩完成后立即排空唤醒，不触发 409
    scenario = 'compact-defer';
    const s3 = await kernel.service.createSession('Wake Compact Defer', 'wake-compact');
    // 先铺垫第 1 轮历史，保证至少 2 轮可压缩
    await (await kernel.service.startRun(s3.id, { input: 'Earlier warmup turn', modelKey: 'default-m' })).completion;
    await (await kernel.service.startRun(s3.id, { input: 'Start compact job', modelKey: 'special-m' })).completion;

    const wakeAfterCompactPromise = new Promise<string>((resolve) => {
      const off = kernel.service.events.on('run_finished', (ev) => {
        if (ev.sessionId === s3.id) {
          off();
          resolve(ev.runId);
        }
      });
    });

    const compactionStartedPromise = new Promise<void>((resolve) => {
      const off = kernel.service.events.on('compaction_started', (ev) => {
        if (ev.sessionId === s3.id) {
          off();
          resolve();
        }
      });
    });

    const compactPromise = kernel.service.compact(s3.id, { modelKey: 'default-m' });
    // 等进入 compaction_started 后触发后台任务完成
    await compactionStartedPromise;
    finishCompactBg();
    await new Promise((resolve) => setTimeout(resolve, 25));
    // 压缩结束并排空唤醒
    releaseCompactionStream();
    await compactPromise;
    await wakeAfterCompactPromise;
    assert.match(receivedPrompts.at(-1) ?? '', /Payload from CompactJob/);
    assert.ok(hookEvents.includes('spawned:IdleJob'));
    assert.ok(hookEvents.includes('completed:CompactJob'));

    // 4. 删除会话会中止该会话中仍在运行的后台任务
    let bgSignalAborted = false;
    const s4 = await kernel.service.createSession('Delete Cancels BG', 'wake-delete');
    kernel.service
      .getTaskManager()
      .spawn({ sessionId: s4.id, title: 'Orphaned on delete', wakeOnComplete: 'always' }, async (taskCtx) => {
        await new Promise<void>((resolve) => {
          taskCtx.signal.addEventListener(
            'abort',
            () => {
              bgSignalAborted = true;
              resolve();
            },
            { once: true }
          );
        });
      });
    await kernel.service.deleteSession(s4.id);
    assert.equal(bgSignalAborted, true);
  } finally {
    unsubWake();
    await kernel.close();
  }
});
