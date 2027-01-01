import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { z } from 'zod';
import { createTextGenerator } from '#agent/application/kernel/generate.ts';
import { createAgentKernel } from '#agent/application/kernel/kernel.ts';
import { BranchStateReducer, CatalogRegistry, ModeRegistry } from '#agent/governance/index.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import { InvalidModelRequest, loadSdkModule } from '#agent/model/adapters/shared.ts';
import { createMemoryModelResolver } from '#agent/model/resolve-target.ts';
import type { GovernanceDeltaPayload, InternalMessage, ModelRequest } from '#agent/protocol/types.ts';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import { defineTool } from '#agent/tools/define-tool.ts';
import { createGate } from '#tests/agent-fixtures.ts';

const modes = ['a', 'b'].map((id) => ({ id, name: id, description: id, rolePrompt: id }));
const usage = { inputTokens: 10, outputTokens: 2 };

test('单次生成无需内核，关闭时中止活动流并拒绝后续生成', { timeout: 3000 }, async () => {
  const entered = createGate();
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream({ signal }) {
      assert.ok(signal);
      entered.resolve();
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      signal.throwIfAborted();
    },
  };
  const resolve = createMemoryModelResolver([{ key: 'm', modelId: 'local', protocol: 'chat', adapter }]);
  assert.equal(resolve({ modelKey: 'm' }).adapter, adapter);
  const generator = createTextGenerator(resolve);
  const input = { modelKey: 'm', messages: [{ role: 'user' as const, text: 'start' }] };
  const pending = assert.rejects(generator.generate(input), /generator is closing/);
  await entered.promise;
  generator.close();
  await pending;
  await assert.rejects(generator.generate(input), /generator is closing/);
});

test('内置协议同步选模，首次加载时取消不发请求，预设不改变支持矩阵 @guardrail', async (t) => {
  const models = (['chat', 'responses', 'messages', 'gemini'] as const).map((protocol) => ({
    key: protocol,
    protocol,
    modelId: 'local',
    apiKey: 'offline',
    baseUrl: 'http://127.0.0.1:1',
  }));
  const resolve = createMemoryModelResolver(models);
  // 只替换传输边界；由四种实际 SDK 构造请求并处理一致的不可重试错误。
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        JSON.stringify({ error: { code: 400, type: 'invalid_request_error', message: 'offline-rejection' } }),
        { status: 400, headers: { 'content-type': 'application/json' } }
      )
  );
  for (const profile of ['minimal', 'full'] as const) {
    const kernel = await createAgentKernel({ profile, models });
    try {
      for (const { key } of models) {
        const { adapter } = resolve({ modelKey: key });
        assert.equal(adapter.protocol, key);
        const controller = new AbortController();
        const request: ModelRequest = {
          model: 'local',
          systemPrompts: [],
          messages: [],
          tools: [],
          signal: controller.signal,
        };
        if (key === 'messages') {
          assert.equal(adapter.defaultMaxTokens?.(request), 8192);
        }
        const calls = fetch.mock.callCount();
        const next = adapter.stream(request)[Symbol.asyncIterator]().next();
        controller.abort();
        const result = await next;
        assert.equal(result.value?.stopReason, 'aborted');
        assert.equal(result.value?.usageReported, false);
        assert.equal(fetch.mock.callCount(), calls);
        await assert.rejects(
          kernel.generate({ modelKey: key, messages: [{ role: 'user', text: 'offline' }] }),
          /offline-rejection/
        );
        assert.equal(fetch.mock.callCount(), calls + 1, `${profile}/${key}`);
      }
    } finally {
      await kernel.close();
    }
  }
  assert.equal(fetch.mock.callCount(), 8);
  const cause = new Error('missing module');
  await assert.rejects(
    loadSdkModule('test', async () => {
      throw cause;
    }),
    (error) => error instanceof InvalidModelRequest && error.cause === cause && !error.retryable
  );
});

test('无效任务组合在打开数据库前明确拒绝', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-capabilities-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(
    createAgentKernel({
      models: [],
      modes,
      dbPath: join(dir, 'agent.db'),
      backgroundTasks: { enabled: false },
      subagents: { modeId: 'a', toolNames: [] },
    }),
    /background tasks/
  );
  assert.deepEqual(readdirSync(dir), []);
});

test('极简直出写工具仍按最终目标审批，运行内只复用同一叶的治理视图', { timeout: 5000 }, async (t) => {
  const repo = new SqliteSessionRepository(':memory:');
  const requests: ModelRequest[] = [];
  const decisions: string[] = [];
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      requests.push(request);
      if (requests.length === 1) {
        yield { type: 'tool_call_done', name: 'save', id: 'call', input: {} };
        yield { type: 'done', stopReason: 'tool_use', usage };
        return;
      }
      yield { type: 'text_delta', delta: 'done' };
      yield { type: 'done', stopReason: 'end_turn', usage };
    },
  };
  const kernel = await createAgentKernel({
    repo,
    profile: 'minimal',
    modes: [modes[0]],
    defaultModeId: 'a',
    models: [{ key: 'm', protocol: 'chat', modelId: 'local', adapter }],
    tools: [
      defineTool({
        name: 'save',
        description: 'save',
        schema: z.object({}),
        readOnly: false,
        execute: () => {
          decisions.push('execute');
          return 'saved';
        },
      }),
    ],
  });
  t.after(async () => {
    await kernel.close();
    await repo.close();
  });
  const reduce = t.mock.method(BranchStateReducer.prototype, 'reduceFromBranch');
  const { service } = kernel;
  const { id } = await service.createSession('approval');
  await repo.updateSessionMeta(id, { approvalMode: 'always_ask' });
  service.events.on('tool_approval_requested', async (event) => {
    decisions.push('approve');
    await service.approveTool(event.runId, event.toolCallId, { decision: 'approve_once' });
  });
  const run = await service.startRun(id, { modelKey: 'm', input: 'save' });
  assert.equal((await run.completion).status, 'completed');
  assert.deepEqual(decisions, ['approve', 'execute']);
  assert.equal(requests.length, 2);
  assert.equal(
    requests[0].tools.some((tool) => tool.name === 'save'),
    true
  );
  assert.equal(
    requests[0].tools.some((tool) => /^(catalog_|task_)/.test(tool.name)),
    false
  );
  const results = (await repo.getActiveBranchMessages(id)).flatMap((message) =>
    message.content.filter((block) => block.type === 'tool_result')
  );
  assert.equal(results.length, 1);
  assert.equal(results[0].toolCallId, 'call');
  const leaves = reduce.mock.calls
    .filter(({ arguments: [, options] }) => options?.activeRunId === run.runId)
    .map(({ arguments: [messages] }) => messages.at(-1)?.id);
  assert.ok(leaves.length >= 2);
  assert.equal(new Set(leaves).size, leaves.length);
});

test('治理回放按最终模式过滤技能，切回后恢复；失败工具、锁定模式和运行计数独立', () => {
  const modeRegistry = new ModeRegistry(modes, 'a');
  const registry = new CatalogRegistry(modeRegistry);
  registry.registerSkill({
    name: 'guide',
    description: 'guide',
    instructions: 'body',
    allowedModes: ['a'],
    mutexGroup: 'group',
  });
  const reducer = new BranchStateReducer(registry, modeRegistry);
  const history: InternalMessage[] = [];
  function apply(delta: GovernanceDeltaPayload, isError = false) {
    const id = String(history.length);
    history.push({
      id,
      parentId: history.at(-1)?.id ?? null,
      sessionId: 's',
      runId: 'r',
      createdAt: 1,
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          toolCallId: id,
          toolName: delta.activeModeId ? 'switch_mode' : 'catalog_load',
          content: [],
          isError,
          governanceDelta: delta,
        },
      ],
    });
    return reducer.reduceFromBranch(history, { activeRunId: 'r' });
  }
  const first = apply({ loadedSkills: [{ name: 'guide', category: 'general' }] });
  assert.equal(first.mutexWinnerByMode.get('a')?.get('group'), 'guide');
  assert.deepEqual(apply({ activeModeId: 'b' }, true), first);
  assert.equal(
    apply({ loadedTools: ['read'] })
      .affinityByMode.get('a')
      ?.get('guide'),
    0.85
  );
  assert.equal(apply({ activeModeId: 'b' }).loadedSkills.size, 0);
  assert.ok(reducer.reduceFromBranch(history, { lockedModeId: 'a' }).loadedSkills.has('guide'));
  const restored = apply({ activeModeId: 'a' });
  assert.ok(restored.loadedSkills.has('guide'));
  assert.equal(restored.modeSwitchesInLatestRun, 2);
  assert.equal(reducer.reduceFromBranch(history, { activeRunId: 'next' }).modeSwitchesInLatestRun, 0);
  registry.summaryCache.dispose();
});

test('主会话工具轮后跨协议降级，账目区分失败与完成，备用请求不透传上游私有字段', { timeout: 5000 }, async (t) => {
  const wire: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    wire.push(String(init.body));
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: 24, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  let primaryCalls = 0;
  const primary: ModelAdapter = {
    protocol: 'responses',
    async *stream() {
      if (primaryCalls++ > 0) {
        throw Object.assign(new Error('quota_exhausted'), { status: 429 });
      }
      yield {
        type: 'thinking_done',
        thinking: 'reason',
        opaque: { protocol: 'responses', itemId: 'private-source-item' },
      };
      yield { type: 'tool_call_done', id: 'c', name: 'lookup', input: {} };
      yield { type: 'done', stopReason: 'tool_use', usage };
    },
  };
  const kernel = await createAgentKernel({
    profile: 'minimal',
    models: [
      { key: 'a', modelId: 'source', protocol: 'responses', adapter: primary, fallbackModel: { modelKey: 'b' } },
      { key: 'b', modelId: 'backup', protocol: 'messages', apiKey: 'offline', baseUrl: 'http://127.0.0.1:1' },
    ],
    tools: [
      defineTool({
        name: 'lookup',
        description: 'lookup',
        schema: z.object({}),
        readOnly: true,
        execute: () => 'tool-value',
      }),
    ],
  });
  t.after(() => kernel.close());
  const { service } = kernel;
  const { id } = await service.createSession('fallback');
  const calls: string[] = [];
  let fallbacks = 0;
  service.events.on('model_fallback', () => {
    fallbacks++;
  });
  service.events.on('model_call_finished', ({ call }) => {
    calls.push(`${call.protocol}:${call.status}:${call.usage?.inputTokens ?? 'unknown'}`);
  });
  const run = await service.startRun(id, { modelKey: 'a', input: 'user-query' });
  assert.equal((await run.completion).status, 'completed');
  assert.equal(fallbacks, 1);
  assert.deepEqual(calls, ['responses:completed:10', 'responses:failed:unknown', 'messages:completed:24']);
  assert.equal(wire.length, 1);
  assert.match(wire[0], /user-query/);
  assert.match(wire[0], /tool-value/);
  assert.doesNotMatch(wire[0], /private-source-item/);
  const { activeBranch } = await service.getSessionState(id);
  assert.match(JSON.stringify(activeBranch[1]), /private-source-item/);
  assert.equal(activeBranch.at(-1)?.model, 'backup');
  assert.equal(activeBranch.at(-1)?.protocol, 'messages');
});
