import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setImmediate as yieldIo, setTimeout as delay } from 'node:timers/promises';
import express, { type Express } from 'express';
import { z } from 'zod';
import { createAgentKernel, SqliteSessionRepository, type ModelAdapter, type ToolDefinition } from '#agent/index.ts';
import { HttpAgentClient } from '#agent/client/index.ts';
import { BranchStateReducer, CatalogRegistry, CatalogSearch, ModeRegistry } from '#agent/governance/index.ts';
import { prepareCompaction } from '#agent/runtime/context/compaction.ts';
import { createEventsRouter } from '#server/routes/events.ts';
import { listenOnAvailablePort } from '#server/http-listener.ts';

const baseline = new URL('./baseline.json', import.meta.url);
const options = new Set(process.argv.slice(2));
if ([...options].some((arg) => arg !== '--save' && arg !== '--compare')) {
  throw new Error('Usage: npm run bench -- [--compare] [--save]');
}

type Metrics = Record<string, number>;
type Scenarios = Record<string, Metrics>;
const scenarios: Scenarios = {};
const root = mkdtempSync(join(tmpdir(), 'base-agent-bench-'));
const usage = { inputTokens: 10, outputTokens: 10 };
const fixtureAdapter: ModelAdapter = {
  protocol: 'chat',
  async *stream(request) {
    const round = request.messages.filter((message) => message.role === 'tool').length;
    for (let i = 0; i < 50; i++) {
      if (i % 5 === 0) {
        await yieldIo();
      }
      yield { type: 'text_delta', delta: 'benchmark token ' };
    }
    if (round < 2) {
      for (const key of ['a', 'b']) {
        yield { type: 'tool_call_done', id: `${round}-${key}`, name: 'lookup', input: { key: `${round}-${key}` } };
      }
    }
    yield { type: 'done', stopReason: round < 2 ? 'tool_use' : 'end_turn', usage };
  },
};

function percentile(sorted: number[], p: number) {
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)]!;
}

function latency(samples: number[]) {
  assert.ok(samples.length);
  const sorted = [...samples].sort((a, b) => a - b);
  return { p50Ms: percentile(sorted, 0.5), p95Ms: percentile(sorted, 0.95), p99Ms: percentile(sorted, 0.99) };
}

async function measure(count: number, fn: (i: number) => void | Promise<void>) {
  const samples: number[] = [];
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    await fn(i);
    samples.push(performance.now() - start);
  }
  return latency(samples);
}

async function seedBranch(repo: SqliteSessionRepository, sessionId: string, count: number) {
  for (let i = 0; i < count; i++) {
    const callId = `call-${Math.floor(i / 4)}`;
    const payload = `检索结果 / support issue ${i} `.repeat(6);
    const common = { id: `${sessionId}-${i}`, sessionId, createdAt: i };
    const phase = i % 4;
    if (phase === 0 || phase === 3) {
      await repo.appendMessage({
        ...common,
        role: phase === 0 ? 'user' : 'assistant',
        content: [{ type: 'text', text: payload }],
      });
    } else if (phase === 1) {
      await repo.appendMessage({
        ...common,
        role: 'assistant',
        content: [{ type: 'tool_call', id: callId, name: 'lookup', input: { key: payload } }],
      });
    } else {
      await repo.appendMessage({
        ...common,
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: callId,
            toolName: 'lookup',
            isError: false,
            content: [{ type: 'text', text: payload }],
          },
        ],
      });
    }
  }
}

async function branches() {
  const repo = new SqliteSessionRepository(join(root, 'branches.db'));
  const kernel = await createAgentKernel({ models: [], repo });
  try {
    for (const count of [100, 500, 2000]) {
      const { id } = await kernel.service.createSession(`branch ${count}`);
      await seedBranch(repo, id, count);
      assert.equal((await repo.getActiveBranchMessages(id)).length, count);
      await kernel.service.getSnapshot(id);
      let peakRss = process.memoryUsage.rss();
      const sampleRss = (i: number) => {
        if (i % 10 === 0) {
          peakRss = Math.max(peakRss, process.memoryUsage.rss());
        }
      };
      scenarios[`b1_branch_${count}_getActiveBranch`] = await measure(120, async (i) => {
        await repo.getActiveBranchMessages(id);
        sampleRss(i);
      });
      scenarios[`b1_branch_${count}_getSnapshot`] = await measure(120, async (i) => {
        await kernel.service.getSnapshot(id);
        sampleRss(i);
      });
      scenarios[`b1_branch_${count}_appendMessage`] = await measure(120, async (i) => {
        await repo.appendMessage({
          id: `${id}-append-${i}`,
          role: 'user',
          sessionId: id,
          createdAt: Date.now(),
          content: [{ type: 'text', text: 'next message' }],
        });
        sampleRss(i);
      });
      scenarios[`b1_branch_${count}_memory`] = { peakRssMb: peakRss / 2 ** 20 };
    }
  } finally {
    await kernel.close();
    await repo.close();
  }
}

async function listen(app: Express) {
  // 避开系统可能分配的 fetch 禁用端口，保持 HTTP 压测可重复运行。
  const { server } = await listenOnAvailablePort(app, 30_000 + Math.floor(Math.random() * 10_000), '127.0.0.1');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
}

async function streaming(concurrency: number) {
  const lookup: ToolDefinition = {
    name: 'lookup',
    description: 'Read data by key',
    inputSchema: z.object({ key: z.string() }),
    readOnly: true,
    concurrencySafe: true,
    async execute(input) {
      await yieldIo();
      return { content: [{ type: 'text', text: input.key }] };
    },
  };
  const kernel = await createAgentKernel({
    dbPath: join(root, `concurrency-${concurrency}.db`),
    models: [{ key: 'bench', modelId: 'bench', protocol: 'chat', adapter: fixtureAdapter }],
    tools: [lookup],
  });
  const app = express();
  app.use(createEventsRouter(kernel.service));
  const server = await listen(app);
  const client = new HttpAgentClient(server.url);
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
  const streams = await Promise.all(
    Array.from({ length: concurrency }, async (_, n) => {
      const { id } = await kernel.service.createSession(`stream ${n}`);
      return { id, stream: client.streamSession(id, signal) };
    })
  );
  const histogram = monitorEventLoopDelay({ resolution: 5 });
  let deltas = 0;
  let events = 0;
  try {
    await Promise.all(streams.map(async ({ stream }) => assert.equal((await stream.next()).value?.type, 'connected')));
    const received = Promise.all(
      streams.map(async ({ stream }) => {
        for await (const frame of stream) {
          if (frame.type !== 'agent_event') {
            continue;
          }
          events++;
          if (frame.event.type === 'model_stream' && frame.event.event.type === 'text_delta') {
            deltas++;
          }
          if (frame.event.type === 'run_finished') {
            return;
          }
        }
        throw new Error('Event stream closed without run_finished');
      })
    );
    histogram.enable();
    await delay(20);
    histogram.reset();
    const start = performance.now();
    await Promise.all([
      received,
      ...streams.map(async ({ id }) => {
        const result = await (await kernel.service.startRun(id, { input: 'Read twice', modelKey: 'bench' })).completion;
        assert.equal(result.status, 'completed', JSON.stringify((await kernel.service.getRun(result.runId)).error));
      }),
    ]);
    const elapsedMs = performance.now() - start;
    histogram.disable();
    assert.equal(deltas, concurrency * 3 * 50);
    assert.ok(histogram.count > 0);
    scenarios[`b2_concurrent_${concurrency}_eventLoopLag`] = {
      p50Ms: histogram.percentile(50) / 1e6,
      p95Ms: histogram.percentile(95) / 1e6,
      maxMs: histogram.max / 1e6,
    };
    scenarios[`b2_concurrent_${concurrency}_throughput`] = {
      elapsedMs,
      eventsPerSecond: (events * 1000) / elapsedMs,
      events,
    };
  } finally {
    histogram.disable();
    controller.abort();
    await server.close();
    await kernel.close();
  }
}

async function catalog() {
  for (const count of [200, 500]) {
    const modes = new ModeRegistry([]);
    const registry = new CatalogRegistry(modes);
    try {
      registry.registerTools(
        Array.from({ length: count }, (_, i) => ({
          name: `support_${i}`,
          description: `查询客户支持工单 Support search ${i}`,
          inputSchema: z.object({ key: z.string() }),
          catalog: { visibility: 'deferred' as const, category: 'support', tags: ['工单', '查询', 'customer'] },
          async execute() {
            throw new Error('Search benchmark does not invoke tools');
          },
        }))
      );
      const state = new BranchStateReducer(registry, modes).reduceFromBranch([]);
      const search = new CatalogSearch(registry, modes);
      search.search({ query: '客户 support', state });
      scenarios[`b3_catalog_${count}_search`] = await measure(200, (i) => {
        assert.ok(search.search({ query: `客户 support ${i % count}`, state }).items.length);
      });
    } finally {
      registry.summaryCache.dispose();
    }
  }
  const repo = new SqliteSessionRepository(join(root, 'compaction.db'));
  try {
    await repo.ensureSession('history', {});
    await seedBranch(repo, 'history', 500);
    const messages = await repo.getActiveBranchMessages('history');
    scenarios.b3_history_500_prepareCompaction = await measure(120, () => assert.ok(prepareCompaction(messages)));
  } finally {
    await repo.close();
  }
}

async function readPaths() {
  const repo = new SqliteSessionRepository(':memory:');
  const kernel = await createAgentKernel({ models: [], repo });
  const modes = new ModeRegistry([]);
  const catalog = new CatalogRegistry(modes);
  const reducer = new BranchStateReducer(catalog, modes);
  try {
    await repo.ensureSession('poll', {});
    await seedBranch(repo, 'poll', 2000);
    const expected = (await kernel.service.getSessionState('poll')).estimatedTokens;
    const poll = async () => {
      assert.equal((await kernel.service.getSessionState('poll')).estimatedTokens, expected);
    };
    scenarios.b5_state_2000_cached = await measure(200, poll);
    const samples: number[] = [];
    for (let i = 0; i < 60; i++) {
      await repo.setContextSummary('poll', i % 2 ? '' : null, null);
      const start = performance.now();
      await poll();
      samples.push(performance.now() - start);
    }
    scenarios.b5_state_2000_recalculate = latency(samples);
    await repo.deleteSession('poll');
    for (let i = 0; i < 1000; i++) {
      const id = 'mode-' + i;
      await repo.ensureSession(id, {});
      await seedBranch(repo, id, 4);
      if (i % 20 === 0) {
        await repo.appendMessage({
          id: id + '-mode',
          sessionId: id,
          role: 'tool',
          createdAt: 5,
          content: [
            {
              type: 'tool_result',
              toolCallId: 'switch',
              toolName: 'switch_mode',
              isError: false,
              content: [],
              governanceDelta: { activeModeId: 'custom' },
            },
          ],
        });
      }
    }
    scenarios.b5_mode_1000_replay = await measure(20, async () => {
      for (const s of await repo.listSessions()) {
        assert.notEqual(
          s.subagent?.modeId ?? reducer.getBranchModeId(await repo.getActiveBranchMessages(s.id)),
          'absent'
        );
      }
    });
    scenarios.b5_mode_1000_index = await measure(100, async () => {
      assert.equal(await repo.isModeInUse('absent', null), false);
    });
    assert.equal(await repo.isModeInUse('custom', null), true);
  } finally {
    catalog.summaryCache.dispose();
    await kernel.close();
    await repo.close();
  }
}

async function backpressure(slowCount: number) {
  const kernel = await createAgentKernel({ models: [], dbPath: join(root, `sse-${slowCount}.db`) });
  const { id } = await kernel.service.createSession('backpressure');
  const app = express();
  const closed = new Set<string>();
  app.use((req, res, next) => {
    const key = req.query.slow;
    if (typeof key === 'string') {
      res.once('close', () => closed.add(key));
    }
    next();
  });
  app.use(createEventsRouter(kernel.service, { slowClientTimeoutMs: 300 }));
  const server = await listen(app);
  const client = new HttpAgentClient(server.url);
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
  const slow = Array.from({ length: slowCount }, (_, i) => get(`${server.url}/api/sessions/${id}/events?slow=${i}`));
  const normal = Array.from({ length: 20 }, () => client.streamSession(id, signal));
  const samples: number[] = [];
  const lastFrame = 'bench-stop';
  const fixture = 'x'.repeat(4096);
  try {
    await Promise.all([
      ...slow.map(async (req) => {
        const [response] = await once(req, 'response', { signal });
        response.pause();
      }),
      ...normal.map(async (stream) => assert.equal((await stream.next()).value?.type, 'connected')),
    ]);
    const readers = Promise.all(
      normal.map(async (stream) => {
        let count = 0;
        for await (const frame of stream) {
          if (
            frame.type !== 'agent_event' ||
            frame.event.type !== 'model_stream' ||
            frame.event.event.type !== 'text_delta'
          ) {
            continue;
          }
          const { delta } = frame.event.event;
          if (delta === lastFrame) {
            return count;
          }
          samples.push(performance.now() - Number(delta.slice(0, delta.indexOf(':'))));
          count++;
        }
        throw new Error('Normal SSE client disconnected');
      })
    );
    const getHeap = () => process.memoryUsage().heapUsed / 2 ** 20;
    const heapStart = getHeap();
    let heapPeak = heapStart;
    let sent = 0;
    await Promise.all([
      readers,
      (async () => {
        const until = performance.now() + 10_000;
        const emit = async (delta: string) =>
          await kernel.service.notifyGovernanceEvent(id, {
            type: 'model_stream',
            runId: 'bench',
            turnIndex: 0,
            event: { type: 'text_delta', delta },
          });
        while (performance.now() < until) {
          for (let burst = 0; burst < 4; burst++) {
            await emit(`${performance.now()}:${fixture}`);
            sent++;
          }
          heapPeak = Math.max(heapPeak, getHeap());
          await delay(8);
        }
        await emit(lastFrame);
      })(),
    ]);
    assert.deepEqual(await readers, Array(20).fill(sent));
    assert.equal(closed.size, slowCount, 'all paused clients should be disconnected by the server');
    return {
      ...latency(samples),
      disconnectedSlowClients: closed.size,
      normalClients: normal.length,
      heapGrowthMb: getHeap() - heapStart,
      peakHeapGrowthMb: heapPeak - heapStart,
      eventsPerClient: sent,
    };
  } finally {
    controller.abort();
    for (const req of slow) {
      req.destroy();
    }
    await server.close();
    await kernel.close();
  }
}

try {
  console.log('B1: SQLite 长分支');
  await branches();
  console.log('B2: 并发流式与事件循环');
  for (const concurrency of [10, 30]) {
    await streaming(concurrency);
  }
  console.log('B3: 目录检索与压缩计划');
  await catalog();
  console.log('B4: SSE 慢客户端与正常客户端混跑');
  const fast = await backpressure(0);
  const mixed = await backpressure(10);
  scenarios.b4_normal = fast;
  scenarios.b4_mixed = { ...mixed, normalP95ChangePct: (mixed.p95Ms / fast.p95Ms - 1) * 100 };
  console.log('B5: 状态轮询与千会话模式占用');
  await readPaths();
  const result = {
    recordedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    scenarios,
  };
  const previousScenarios: Scenarios | undefined = options.has('--compare')
    ? JSON.parse(readFileSync(baseline, 'utf8')).scenarios
    : undefined;
  for (const [name, metrics] of Object.entries(scenarios)) {
    const previous = previousScenarios?.[name];
    const comparisons = Object.entries(metrics).map(([key, value]) => {
      const old = previous?.[key];
      const change = old !== undefined && old !== 0 ? (value / old - 1) * 100 : undefined;
      const warning = change !== undefined && change > 20 && /^(p[0-9]+Ms|maxMs|elapsedMs)$/.test(key) ? ' !' : '';
      return `${key}=${value.toFixed(3)}${change === undefined ? '' : ` (${change.toFixed(1)}%${warning})`}`;
    });
    console.log(`${name}: ${comparisons.join('  ')}`);
  }
  if (options.has('--save')) {
    writeFileSync(baseline, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
