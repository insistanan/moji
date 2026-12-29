import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import {
  createAgentKernel,
  HttpAgentClient,
  type AgentKernelExtensionContext,
  type ModelRequest,
} from '#agent/index.ts';
import { createRecallExtension } from '#examples/memory/in-process.ts';
import { syncCompletedInputs, type InputSink } from '#examples/memory/write-back.ts';
import { createAgentRouter } from '#server/agent-routes.ts';
import { closeHttpServer, createGate, recordingModel, startHttpServer } from '#tests/agent-fixtures.ts';

test('后台召回只处理真实输入，超时不阻塞对话也不写入历史', { timeout: 5000 }, async () => {
  const requests: ModelRequest[] = [];
  const inputs: string[] = [];
  const failures: unknown[] = [];
  const release = createGate();
  const timeout = new DOMException('后台召回超时', 'TimeoutError');
  const recall = createRecallExtension({
    acceptsSession: () => true,
    async recall(_id, input) {
      inputs.push(input);
      if (input === '第一问') {
        await release.promise;
        throw timeout;
      }
      return [];
    },
    reportFailure: (_id, _messageId, error) => failures.push(error),
  });
  const kernel = await createAgentKernel({
    profile: 'minimal',
    models: [recordingModel(requests)],
    extensions: [recall.extension],
  });
  try {
    const { service } = kernel;
    const { id } = await service.createSession('后台召回');
    const first = await service.startRun(id, {
      modelKey: 'main',
      input: '第一问',
      references: [{ source: 'project', text: '旧资料' }],
    });
    assert.equal((await first.completion).status, 'completed');
    assert.deepEqual(inputs, ['第一问']);
    release.resolve();
    await recall.drain();
    assert.deepEqual(failures, [timeout]);
    const second = await service.startRun(id, { modelKey: 'main', input: '第二问' });
    assert.equal((await second.completion).status, 'completed');
    await recall.drain();
    assert.deepEqual(inputs, ['第一问', '第二问']);
    assert.deepEqual(
      requests.map((request) => request.tools),
      [[], []]
    );
    assert.ok(!JSON.stringify(requests).includes(timeout.message));
    assert.ok(!JSON.stringify(await service.getSessionHistory(id)).includes(timeout.message));
    assert.equal((await service.getReferenceInboxStats(id)).pending, 0);
  } finally {
    release.resolve();
    await kernel.close();
  }
});

async function openHost(path: string) {
  let ctx!: AgentKernelExtensionContext;
  const kernel = await createAgentKernel<unknown>({
    profile: 'minimal',
    storage: { kind: 'sqlite', path },
    models: [recordingModel()],
    extensions: [
      {
        id: 'writer',
        setup(context) {
          ctx = context;
        },
      },
    ],
  });
  const app = express();
  app.use(express.json(), createAgentRouter(kernel.service));
  const { server, address } = await startHttpServer(app);
  return {
    client: new HttpAgentClient(`http://127.0.0.1:${address.port}`),
    ctx,
    async close() {
      await closeHttpServer(server);
      await kernel.close();
    },
  };
}

async function nextFinished(client: HttpAgentClient, sessionId: string, cursor: number) {
  for await (const frame of client.streamSessionState(sessionId, AbortSignal.timeout(5000), cursor)) {
    if (frame.type === 'agent_event' && frame.event.type === 'run_finished') {
      assert.equal(frame.event.status, 'completed');
      assert.ok(frame.event.cursor !== null);
      return frame.event;
    }
  }
  assert.fail('未收到运行结束事件');
}

test('写入后游标保存前中断，重开 SQLite 并重连 SSE 时按原消息 ID 重试，跳过旧资料', { timeout: 10000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'reference-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'sessions.db');
  const sessionId = 'write-back';
  const interrupted = new AbortController();
  let cursor = 0;
  // 保留每次写入尝试，直接核对宿主收到的幂等键和游标。
  const writes: Array<{ sessionId: string; messageId: string; text: string }> = [];
  const sink: InputSink = {
    async loadCursor() {
      return cursor;
    },
    async saveCursor(_id, next) {
      cursor = next;
    },
    async writeIfAllowed(input) {
      writes.push(input);
      if (writes.length === 1) {
        interrupted.abort();
      }
    },
  };
  const first = await openHost(path);
  let eventId: string;
  try {
    await first.client.createSession('写入恢复', sessionId);
    const run = await first.client.startRun(sessionId, {
      modelKey: 'main',
      input: '第一问',
      references: [{ source: 'project', text: '已保存的旧资料' }],
    });
    eventId = (await nextFinished(first.client, sessionId, 0)).eventId;
    await assert.rejects(syncCompletedInputs(first.ctx, sessionId, sink, interrupted.signal), { name: 'AbortError' });
    const messageId = (await first.client.getRun(run.runId)).triggerMessageId;
    assert.deepEqual(writes, [{ sessionId, messageId, text: '第一问' }]);
    assert.equal(cursor, 0);
  } finally {
    await first.close();
  }

  const recovered = await openHost(path);
  try {
    const { client, ctx } = recovered;
    const replay = await nextFinished(client, sessionId, cursor);
    assert.equal(replay.eventId, eventId);
    const sync = () => syncCompletedInputs(ctx, sessionId, sink, AbortSignal.timeout(5000));
    await sync();
    assert.equal(cursor, replay.cursor);
    assert.deepEqual(writes[1], writes[0]);
    const next = await client.startRun(sessionId, { modelKey: 'main', input: '第二问' });
    const event = await nextFinished(client, sessionId, cursor);
    assert.equal(event.runId, next.runId);
    await sync();
    await sync();
    assert.deepEqual(
      writes.map((input) => input.text),
      ['第一问', '第一问', '第二问']
    );
    assert.equal(writes[2]!.messageId, (await client.getRun(next.runId)).triggerMessageId);
    assert.equal(cursor, event.cursor);
  } finally {
    await recovered.close();
  }
});
