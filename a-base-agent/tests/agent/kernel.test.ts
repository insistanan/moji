import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { z } from 'zod';
import { createAgentKernel, defineTool, JsonModeStore, type AgentKernelExtensionContext } from '#agent/index.ts';
import { createAgentKernelWithInternals } from '#agent/application/kernel/kernel.ts';
import { AgentServiceError } from '#agent/application/service/service-error.ts';
import { DomainSummaryCache } from '#agent/governance/index.ts';
import { createBuiltinModes } from '#agent/governance/modes/builtin-modes.ts';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import type { CreateModeRequest, ModelRequest, ModelStreamEvent } from '#agent/protocol/types.ts';
import { createGate, type TestState } from '#tests/agent-fixtures.ts';

test('扩展会话互斥、上下文贡献与审批前授权 @guardrail', async () => {
  let extensionContext!: AgentKernelExtensionContext<Record<string, unknown>>;
  const requests: ModelRequest[] = [];
  let calls = 0;
  let executed = 0;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      requests.push(request);
      if (calls++ === 0) {
        yield { type: 'tool_call_done', id: 'gate', name: 'private_read', input: {} };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
      } else {
        yield { type: 'text_delta', delta: 'ok' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      }
    },
  };
  const kernel = await createAgentKernel({
    models: [{ key: 'm', modelId: 'test', protocol: 'chat', adapter }],
    extensions: [
      {
        id: 'test',
        setup(ctx) {
          extensionContext = ctx;
          ctx.tools.upsertSource('test', [
            defineTool({
              name: 'private_read',
              description: 'read',
              schema: z.object({}),
              readOnly: true,
              requiresApproval: true,
              catalog: { visibility: 'hidden', sessionGated: true },
              execute: () => {
                executed++;
                return 'ok';
              },
            }),
          ]);
          ctx.registerToolAuthorizer(({ tool }) =>
            tool.name === 'private_read' ? { earlyError: 'extension denied' } : undefined
          );
          ctx.registerContextContributor(() => [
            { id: 'index', placement: 'system_prefix', kind: 'instruction', text: 'stable index' },
            { id: 'tail', placement: 'ephemeral_tail', kind: 'reference_data', text: 'temporary reference' },
          ]);
        },
      },
    ],
  });
  try {
    const session = await kernel.service.createSession('original');
    const copy = (await extensionContext.sessions.getSession(session.id))!;
    (copy as { title: string }).title = 'changed';
    assert.equal((await extensionContext.sessions.getSession(session.id))!.title, 'original');
    const gate = createGate();
    const lock = extensionContext.sessions.runWhileSessionIdle(session.id, () => gate.promise);
    await assert.rejects(
      async () => await kernel.service.startRun(session.id, { input: 'busy', modelKey: 'm' }),
      /正在/
    );
    await assert.rejects(async () => await kernel.service.deleteSession(session.id), /正在/);
    await assert.rejects(
      extensionContext.sessions.runWhileSessionIdle(session.id, () => {}),
      /正在/
    );
    gate.resolve();
    await lock;
    await assert.rejects(
      extensionContext.sessions.runWhileSessionIdle(session.id, () => {
        throw new Error('write failed');
      }),
      /write failed/
    );
    const result = await (await kernel.service.startRun(session.id, { input: 'run', modelKey: 'm' })).completion;
    assert.equal(result.status, 'completed');
    assert.equal(executed, 0);
    assert.equal(requests.length, 2);
    for (const request of requests) {
      assert.match(JSON.stringify(request.systemPrompts), /stable index/);
      assert.equal(request.messages.filter((message) => message.id.startsWith('ephemeral-ext-')).length, 1);
    }
    const snapshot = await kernel.service.getSnapshot(session.id);
    assert.doesNotMatch(JSON.stringify(snapshot.activeBranch), /temporary reference/);
    assert.match(JSON.stringify(snapshot.activeBranch), /extension denied/);
    // 扩展只能拿到副本，用于按分支与游标增量消费；拿不到内部数组，也读不到临时增量事件。
    const branch = await extensionContext.sessions.getActiveBranch(session.id);
    assert.deepEqual(branch, snapshot.activeBranch);
    (branch as { length: number }).length = 0;
    assert.deepEqual(await extensionContext.sessions.getActiveBranch(session.id), snapshot.activeBranch);
    const page = await extensionContext.queryEvents({ sessionId: session.id });
    assert.ok(
      page.events.every((event, i) => event.cursor !== null && event.cursor > (page.events[i - 1]?.cursor ?? 0))
    );
    assert.deepEqual(
      page.events.flatMap((event) => (event.type === 'message_committed' ? [event.message.id] : [])),
      snapshot.activeBranch.map((message) => message.id)
    );
    await kernel.service.switchBranch(session.id, snapshot.activeBranch[0]!.id);
    const after = await extensionContext.queryEvents({ sessionId: session.id, after: page.nextCursor });
    assert.deepEqual(
      after.events.map((event) => event.type),
      ['branch_switched']
    );
    assert.deepEqual(await extensionContext.sessions.getActiveBranch(session.id), snapshot.activeBranch.slice(0, 1));
  } finally {
    await kernel.close();
  }
});

test('自定义模式持久化恢复、来源限制和写入失败一致性', async () => {
  const createAgentKernel = createAgentKernelWithInternals;
  const dir = mkdtempSync(join(tmpdir(), 'kernel-modes-'));
  const modeStore = new JsonModeStore(join(dir, 'modes.json'));
  const mode = (id: string) => ({ id, name: id, description: id, rolePrompt: `规约 ${id}` });
  const models = () => ({
    model: 'test',
    reasoningEffort: 'off' as const,
    adapter: { protocol: 'chat' as const, async *stream() {} },
  });
  const config = { models, builtinModes: [mode('builtin')], modes: [mode('host')], modeStore };
  const kernel = await createAgentKernel(config);
  try {
    const custom = kernel.modeManager.create({ ...mode('custom'), modelOverride: { modelKey: 'model' } });
    assert.equal(custom.source, 'custom');
    assert.equal(custom.editable, true);
    assert.equal(kernel.modeManager.get('builtin').source, 'host');
    assert.equal(kernel.modeManager.get('host').source, 'host');
    for (const id of ['builtin', 'host', 'custom']) {
      assert.throws(() => kernel.modeManager.create(mode(id)));
    }
    for (const id of ['builtin', 'host']) {
      assert.equal(kernel.modeManager.get(id).editable, false);
      assert.throws(() => kernel.modeManager.update(id, { rolePrompt: '覆盖' }), /不可/);
      await assert.rejects(async () => await kernel.modeManager.delete(id), /不可/);
    }
    assert.throws(() =>
      kernel.modeManager.create({
        ...mode('function'),
        approvalPolicy: { mode: 'custom', resolve: () => true },
      } as unknown as CreateModeRequest)
    );
    assert.throws(() =>
      kernel.modeManager.create({ ...mode('secret'), modelOverride: { modelKey: 'model', ...{ apiKey: 'secret' } } })
    );
    kernel.modeManager.update('custom', { rolePrompt: '新规约', modelOverride: null });
    assert.equal(kernel.modeManager.get('custom').modelOverride, undefined);
    const version = kernel.registry.summaryCache.getVersion();
    const original = readFileSync(modeStore.filePath, 'utf8');
    const save = modeStore.save;
    modeStore.save = () => {
      throw new Error('持久化失败');
    };
    try {
      assert.throws(() => kernel.modeManager.update('custom', { rolePrompt: '不会提交' }), /持久化失败/);
      assert.throws(() => kernel.modeManager.create(mode('not-committed')), /持久化失败/);
      await assert.rejects(async () => await kernel.modeManager.delete('custom'), /持久化失败/);
      assert.equal(kernel.modeManager.get('custom').rolePrompt, '新规约');
      assert.equal(kernel.modeRegistry.has('not-committed'), false);
      assert.equal(kernel.registry.summaryCache.getVersion(), version);
      assert.equal(readFileSync(modeStore.filePath, 'utf8'), original);
    } finally {
      modeStore.save = save;
    }
    const restored = await createAgentKernel(config);
    try {
      assert.equal(restored.modeManager.get('custom').rolePrompt, '新规约');
    } finally {
      await restored.close();
    }
    await kernel.modeManager.delete('custom');
    assert.deepEqual(modeStore.list(), []);
    writeFileSync(modeStore.filePath, '{invalid', 'utf8');
    await assert.rejects(async () => await createAgentKernel(config), /配置文件无效/);
    assert.equal(readFileSync(modeStore.filePath, 'utf8'), '{invalid');
  } finally {
    await kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('模式写入受运行互斥约束，新旧会话目录和动态权限同步', { timeout: 5000 }, async () => {
  const createAgentKernel = createAgentKernelWithInternals;
  let gate: { entered: ReturnType<typeof createGate>; release: ReturnType<typeof createGate> } | undefined;
  let invoke = false;
  let executions = 0;
  const requests: ModelRequest[] = [];
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      requests.push(structuredClone(request));
      if (gate) {
        gate.entered.resolve();
        await gate.release.promise;
      }
      if (invoke) {
        invoke = false;
        yield { type: 'tool_call_done', id: 'restricted-call', name: 'write', input: {} };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
        return;
      }
      yield { type: 'text_delta', delta: '完成' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const mode = { id: 'custom', name: '自定义', description: '模式', rolePrompt: '初始规约' };
  let saved: CreateModeRequest[] = [];
  const kernel = await createAgentKernel({
    models: [{ key: 'm', modelId: 'test', protocol: 'chat', adapter }],
    remoteTools: true,
    modes: [{ id: 'base', name: '基础', description: '基础', rolePrompt: '基础规约' }],
    modeStore: {
      list: () => saved,
      save: (modes) => {
        saved = structuredClone(modes);
      },
    },
    tools: [
      defineTool({
        name: 'write',
        description: '写入',
        schema: z.object({}),
        execute: () => {
          executions++;
          return '写入';
        },
      }),
    ],
  });
  const old = await kernel.service.createSession('旧会话');
  const selectMode = async (sessionId: string, modeId: string) =>
    await kernel.repo.appendMessage({
      id: `switch-${sessionId}-${modeId}`,
      sessionId,
      role: 'tool',
      createdAt: Date.now(),
      content: [
        {
          type: 'tool_result',
          toolName: 'switch_mode',
          toolCallId: 'switch',
          isError: false,
          governanceDelta: { activeModeId: modeId },
          content: [{ type: 'text', text: '切换' }],
        },
      ],
    });
  try {
    await (await kernel.service.startRun(old.id, { input: '初始', modelKey: 'm' })).completion;
    const initialPrefix = requests.at(-1)!.systemPrompts;
    kernel.remoteTools.register({
      hostId: 'host',
      registrationKey: '1'.repeat(64),
      tools: [
        {
          name: 'lookup',
          description: '查询',
          inputSchema: { type: 'object' },
          readOnly: true,
          requiresApproval: false,
        },
      ],
    });
    await (await kernel.service.startRun(old.id, { input: '工具目录变化', modelKey: 'm' })).completion;
    const toolChange = JSON.stringify(requests.at(-1)!.messages);
    assert.match(toolChange, /编目变更/);
    assert.doesNotMatch(toolChange, /可用模式（初始模式/);
    kernel.modeManager.create(mode);
    const customBranch = await selectMode(old.id, 'custom');
    kernel.modeManager.update('custom', { rolePrompt: '最新规约', toolPolicy: { denyTools: ['write'] } });
    await assert.rejects(async () => await kernel.modeManager.delete('custom'), /仍被/);
    invoke = true;
    await (await kernel.service.startRun(old.id, { input: '尝试写入', modelKey: 'm' })).completion;
    assert.equal(executions, 0);
    assert.deepEqual(requests.at(-1)!.systemPrompts, initialPrefix);
    assert.match(JSON.stringify(requests.at(-1)!.messages), /最新规约/);
    assert.match(JSON.stringify(requests.at(-1)!.messages), /可用模式（初始模式/);
    const fresh = await kernel.service.createSession('新会话');
    await (await kernel.service.startRun(fresh.id, { input: '查询', modelKey: 'm' })).completion;
    assert.match(JSON.stringify(requests.at(-1)!.systemPrompts), /自定义/);
    gate = { entered: createGate(), release: createGate() };
    const run = await kernel.service.startRun(fresh.id, { input: '等待', modelKey: 'm' });
    await gate.entered.promise;
    for (const action of [
      () => kernel.modeManager.create({ ...mode, id: 'busy' }),
      () => kernel.modeManager.update('custom', { rolePrompt: '忙碌覆盖' }),
      async () => await kernel.modeManager.delete('custom'),
    ]) {
      await assert.rejects(
        async () => action(),
        (error) => error instanceof AgentServiceError && error.status === 409
      );
    }
    gate.release.resolve();
    await run.completion;
    gate = { entered: createGate(), release: createGate() };
    const compact = kernel.service.compact(fresh.id, { modelKey: 'm' });
    await Promise.race([gate.entered.promise, compact]);
    assert.throws(
      () => kernel.modeManager.update('custom', { rolePrompt: '压缩中' }),
      (error) => error instanceof AgentServiceError && error.code === 'CONFIGURATION_BUSY'
    );
    gate.release.resolve();
    await compact;
    gate = undefined;
    await selectMode(old.id, 'base');
    await kernel.modeManager.delete('custom');
    assert.equal((await kernel.getBranchGovernanceState(old.id)).activeModeId, 'base');
    await kernel.service.switchBranch(old.id, customBranch.id);
    await assert.rejects(async () => await kernel.getBranchGovernanceState(old.id), /不存在/);
    const requestCount = requests.length;
    const invalid = await kernel.service.startRun(old.id, { input: '缺失模式的历史分支', modelKey: 'm' });
    assert.equal((await invalid.completion).status, 'failed');
    assert.match((await kernel.service.getRun(invalid.runId)).error?.message ?? '', /模式.*不存在/);
    assert.equal(requests.length, requestCount);
  } finally {
    gate?.release.resolve();
    await kernel.close();
  }
});

test('内核配置预校验不打开数据库，后续装配失败只关闭自建仓储并取消缓存定时器', async (t) => {
  const createAgentKernel = createAgentKernelWithInternals;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const models = () => ({
    model: 'test',
    reasoningEffort: 'off' as const,
    adapter: { protocol: 'chat' as const, async *stream() {} },
  });
  const close = SqliteSessionRepository.prototype.close;
  const closed: SqliteSessionRepository[] = [];
  const closeMock = t.mock.method(SqliteSessionRepository.prototype, 'close', function (this: SqliteSessionRepository) {
    closed.push(this);
    close.call(this);
  });
  const disposeMock = t.mock.method(DomainSummaryCache.prototype, 'dispose');
  const recomputeMock = t.mock.method(DomainSummaryCache.prototype, 'recomputeNow');
  await assert.rejects(
    async () => await createAgentKernel({ models, defaultModeId: 'missing' }),
    /unknown default mode/
  );
  assert.equal(closeMock.mock.callCount(), 0);
  const invalidTool = defineTool({
    name: 'invalid',
    description: '无法公开 Schema',
    schema: z.object({ value: z.string().transform((value) => value.length) }),
    execute: () => '完成',
  });
  const invalidConfigs = [
    { tools: [invalidTool] },
    { subagents: { modeId: 'missing', toolNames: [] } },
    { approvalTimeoutMs: -1 },
  ];
  for (const invalid of invalidConfigs) {
    const before = closeMock.mock.callCount();
    await assert.rejects(
      async () =>
        await createAgentKernel({
          models,
          skills: [{ name: 'skill', description: '技能', instructions: '只读' }],
          ...invalid,
        })
    );
    assert.equal(closeMock.mock.callCount(), before + 1);
    await assert.rejects(async () => await closed.at(-1)!.listSessions(), /closed|not open|database/i);
  }
  assert.equal(disposeMock.mock.callCount(), invalidConfigs.length);
  const recomputes = recomputeMock.mock.callCount();
  t.mock.timers.tick(300);
  assert.equal(recomputeMock.mock.callCount(), recomputes);
  const repo = new SqliteSessionRepository(':memory:');
  try {
    await assert.rejects(async () => await createAgentKernel({ models, repo, tools: [invalidTool] }), /transform/i);
    assert.equal(closeMock.mock.callCount(), invalidConfigs.length);
    assert.deepEqual(await repo.listSessions(), []);
    const kernel = await createAgentKernel({ models, repo });
    await kernel.close();
    assert.equal(closeMock.mock.callCount(), invalidConfigs.length);
    assert.deepEqual(await repo.listSessions(), []);
  } finally {
    await repo.close();
  }
});

test('仓储清理失败保留装配失败原因，且不吞掉关闭错误', async (t) => {
  const createAgentKernel = createAgentKernelWithInternals;
  const originalClose = SqliteSessionRepository.prototype.close;
  const cleanupError = new Error('关闭失败');
  t.mock.method(SqliteSessionRepository.prototype, 'close', function (this: SqliteSessionRepository) {
    originalClose.call(this);
    throw cleanupError;
  });
  await assert.rejects(
    async () =>
      await createAgentKernel({
        models: () => ({
          model: 'test',
          reasoningEffort: 'off',
          adapter: { protocol: 'chat', async *stream() {} },
        }),
        subagents: { modeId: 'missing', toolNames: [] },
      }),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.errors[0].message, /Unknown subagent mode/);
      assert.equal(error.cause, error.errors[0]);
      assert.equal(error.errors[1], cleanupError);
      return true;
    }
  );
});

test('隐藏工具允许合法 Zod 转换，编目和内核运行不向模型公开其 Schema', async () => {
  const createAgentKernel = createAgentKernelWithInternals;
  const requests: ModelRequest[] = [];
  const hidden = defineTool({
    name: 'hidden_transform',
    description: '内部辅助',
    schema: z.object({ value: z.string().transform((value) => value.length) }),
    catalog: { visibility: 'hidden' },
    execute: (input) => String(input.value),
  });
  const kernel = await createAgentKernel({
    tools: [hidden],
    models: () => ({
      model: 'test',
      reasoningEffort: 'off',
      adapter: {
        protocol: 'chat',
        async *stream(request) {
          requests.push(request);
          yield { type: 'text_delta', delta: '完成' };
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
        },
      },
    }),
  });
  try {
    assert.equal(kernel.registry.getTool(hidden.name)?.execute, hidden.execute);
    const entry = kernel.registry.listEntries().find((entry) => entry.name === hidden.name)!;
    assert.equal(entry.visibility, 'hidden');
    assert.deepEqual(entry.schemaKeys, []);
    assert.deepEqual(hidden.inputSchema.parse({ value: 'abc' }), { value: 3 });
    const session = await kernel.service.createSession('隐藏工具');
    assert.equal((await (await kernel.service.startRun(session.id, { input: '解释' })).completion).status, 'completed');
    assert.equal(
      requests[0].tools.some((tool) => tool.name === hidden.name),
      false
    );
    for (const visibility of ['direct', 'deferred'] as const) {
      assert.throws(() => kernel.registry.registerTool({ ...hidden, catalog: { visibility } }), /transform/i);
      assert.equal(kernel.registry.getTool(hidden.name)?.execute, hidden.execute);
    }
  } finally {
    await kernel.close();
  }
});

test('运行中冻结直出工具，实时发现延迟工具，并让下线前开始的调用完成', { timeout: 5000 }, async () => {
  const entered = createGate();
  const release = createGate();
  const requests: ModelRequest[] = [];
  const notices: number[] = [];
  const tool = (name: string, visibility: 'direct' | 'deferred') =>
    defineTool({
      name,
      description: name,
      schema: z.object({}),
      readOnly: true,
      catalog: { visibility, category: 'plugin' },
      execute: () => name,
    });
  const usage = { inputTokens: 1, outputTokens: 1 };
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      requests.push(request);
      const call = (id: string, name: string, input: Record<string, unknown>): ModelStreamEvent => ({
        type: 'tool_call_done',
        id,
        name,
        input,
      });
      switch (requests.length) {
        case 1:
          yield call('load', 'catalog_load', { names: ['old_plugin'] });
          break;
        case 2:
          yield call('first', 'call_loaded_tool', { name: 'old_plugin' });
          break;
        case 3:
          yield call('second', 'call_loaded_tool', { name: 'old_plugin' });
          yield call('search', 'catalog_search', { kind: 'tool', query: 'new_plugin' });
          yield call('old-direct', 'old_direct', {});
          break;
      }
      yield { type: 'done', stopReason: requests.length <= 3 ? 'tool_use' : 'end_turn', usage };
    },
  };
  const kernel = await createAgentKernel({
    models: () => ({ adapter, model: 'test', reasoningEffort: 'off' }),
    hooks: {
      onCatalogDelta: ({ toVersion }) => {
        notices.push(toVersion);
      },
    },
  });
  kernel.tools.upsertSource('plugin:old', [
    tool('old_direct', 'direct'),
    {
      ...tool('old_plugin', 'deferred'),
      async execute() {
        entered.resolve();
        await release.promise;
        return { content: [{ type: 'text', text: 'finished before replacement' }] };
      },
    },
  ]);
  const { id } = await kernel.service.createSession('热插拔');
  const run = await kernel.service.startRun(id, { input: '调用工具' });
  try {
    await entered.promise;
    kernel.tools.removeSource('plugin:old');
    const delta = kernel.tools.upsertSource('plugin:new', [
      tool('new_direct', 'direct'),
      tool('new_plugin', 'deferred'),
    ]);
    release.resolve();
    assert.equal((await run.completion).status, 'completed');
    assert.equal(requests.length, 4);
    for (const request of requests) {
      assert.deepEqual(request.systemPrompts, requests[0].systemPrompts);
      assert.deepEqual(request.tools, requests[0].tools);
    }
    assert.ok(requests[0].tools.some((entry) => entry.name === 'old_direct'));
    assert.match(JSON.stringify(requests[2].messages), /编目变更/);
    assert.doesNotMatch(JSON.stringify(requests[2].messages.at(-1)), /old_plugin/);
    assert.deepEqual(notices, [delta.catalogVersion]);
    const results = (await kernel.service.getSnapshot(id)).activeBranch
      .flatMap((message) => message.content)
      .flatMap((block) => (block.type === 'tool_result' ? [block] : []));
    assert.match(
      JSON.stringify(results.find((result) => result.toolCallId === 'first')),
      /finished before replacement/
    );
    for (const id of ['second', 'old-direct']) {
      const result = results.find((entry) => entry.toolCallId === id);
      assert.equal(result?.isError, true);
      assert.match(JSON.stringify(result?.content), /已下线/);
    }
    assert.match(JSON.stringify(results.find((entry) => entry.toolCallId === 'search')?.content), /new_plugin/);
    assert.equal((await (await kernel.service.startRun(id, { input: '再运行' })).completion).status, 'completed');
    assert.ok(requests[4].tools.some((entry) => entry.name === 'new_direct'));
    assert.ok(!requests[4].tools.some((entry) => entry.name === 'old_direct'));
  } finally {
    release.resolve();
    await kernel.close();
  }
});

test('极简内核只暴露业务直出工具，扩展可注册工具、事件及钩子并统一关闭', async () => {
  const steps: string[] = [];
  let request: ModelRequest | undefined;
  const tool = (name: string) => defineTool({ name, description: name, schema: z.object({}), execute: () => name });
  const kernel = await createAgentKernel({
    tools: [tool('lookup')],
    governance: { enableCatalogTools: false, enableBackgroundTasks: false },
    extensions: [
      {
        id: 'business',
        setup({ tools, registerHooks, events }) {
          steps.push('setup');
          tools.upsertSource('extension:business', [tool('lookup_extra')]);
          registerHooks({
            beforeModelRequest: () => {
              steps.push('hook');
            },
          });
          const detach = events.on('run_finished', () => {
            steps.push('event');
          });
          this.close = () => {
            detach();
            steps.push('close');
          };
        },
      },
    ],
    models: () => ({
      model: 'test',
      reasoningEffort: 'off',
      adapter: {
        protocol: 'chat',
        async *stream(input) {
          request = input;
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
        },
      },
    }),
  });
  try {
    for (const internal of ['repo', 'registry', 'modeRegistry']) {
      assert.equal(internal in kernel, false);
    }
    assert.deepEqual(kernel.listModes(), []);
    assert.equal(kernel.remoteTools, undefined);
    const { id } = await kernel.service.createSession('极简');
    assert.equal((await (await kernel.service.startRun(id, { input: '查询' })).completion).status, 'completed');
    assert.deepEqual(
      request?.tools.map(({ name }) => name),
      ['lookup', 'lookup_extra']
    );
    assert.doesNotMatch(JSON.stringify(request?.systemPrompts), /编目|catalog_|task_|后台|子代理|memory_/);
  } finally {
    await Promise.all([kernel.close(), kernel.close()]);
  }
  assert.deepEqual(steps, ['setup', 'hook', 'event', 'close']);
});

test('来源新增工具保留当前运行中未修改的直出工具', async () => {
  let executions = 0;
  let turns = 0;
  const original = defineTool({
    name: 'lookup',
    description: '查询',
    schema: z.object({}),
    readOnly: true,
    execute: () => {
      executions++;
      return '完成';
    },
  });
  const added = defineTool({
    name: 'extra',
    description: '新增',
    schema: z.object({}),
    readOnly: true,
    execute: () => '新增',
  });
  const kernel = await createAgentKernel({
    models: () => ({
      model: 'test',
      reasoningEffort: 'off',
      adapter: {
        protocol: 'chat',
        async *stream(request): AsyncGenerator<ModelStreamEvent> {
          if (++turns === 1) {
            const delta = kernel.tools.upsertSource('extension:lookup', [original, added]);
            assert.deepEqual(delta.added, ['extra']);
            assert.deepEqual(delta.updated, []);
            assert.ok(!request.tools.some(({ name }) => name === 'extra'));
            yield { type: 'tool_call_done', id: 'lookup', name: 'lookup', input: {} };
          }
          yield {
            type: 'done',
            stopReason: turns === 1 ? 'tool_use' : 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        },
      },
    }),
  });
  try {
    kernel.tools.upsertSource('extension:lookup', [original]);
    const { id } = await kernel.service.createSession('来源扩展');
    assert.equal((await (await kernel.service.startRun(id, { input: '查询' })).completion).status, 'completed');
    assert.equal(executions, 1);
  } finally {
    await kernel.close();
  }
});

test('扩展工具参与子代理白名单装配，非法扩展工具仍拒绝并清理', async () => {
  for (const readOnly of [true, false]) {
    const steps: string[] = [];
    const build = async () =>
      await createAgentKernel({
        modes: [{ id: 'reader', name: '只读', description: '', rolePrompt: '', toolPolicy: { readOnlyOnly: true } }],
        subagents: { modeId: 'reader', toolNames: ['extension_lookup'] },
        extensions: [
          {
            id: 'lookup',
            setup({ tools }) {
              steps.push('setup');
              tools.upsertSource('extension:lookup', [
                defineTool({
                  name: 'extension_lookup',
                  description: '查询',
                  schema: z.object({}),
                  readOnly,
                  execute: () => '完成',
                }),
              ]);
            },
            close() {
              steps.push('close');
            },
          },
        ],
        models: () => ({
          model: 'test',
          reasoningEffort: 'off',
          adapter: {
            protocol: 'chat',
            async *stream() {},
          },
        }),
      });
    if (readOnly) {
      const kernel = await build();
      try {
        assert.deepEqual(kernel.listSubagents()[0].toolNames, ['extension_lookup']);
      } finally {
        await kernel.close();
      }
    } else {
      await assert.rejects(build, /not an allowed read-only subagent tool/);
      // 装配失败时异步释放扩展资源，允许清理链完成。
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(steps, ['setup', 'close']);
  }
});

test('Generic service registers only core governance tools when no host tools are configured', async () => {
  const createAgentKernel = createAgentKernelWithInternals;
  const repo = new SqliteSessionRepository<Record<string, unknown>>(':memory:');
  const kernel = await createAgentKernel({
    repo,
    modes: createBuiltinModes(),
    defaultModeId: 'ask',
    subagents: { modeId: 'ask', toolNames: [], maxDepth: 2 },
    models: () => ({
      model: 'test',
      reasoningEffort: 'off',
      adapter: {
        protocol: 'chat',
        async *stream() {
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
        },
      },
    }),
  });
  try {
    assert.ok(kernel.repo);
    assert.ok(kernel.registry);
    assert.ok(kernel.modeRegistry);
    assert.equal(
      kernel.registry.listEntries().some((entry) => entry.kind === 'skill'),
      false
    );
    assert.deepEqual(
      kernel.registry
        .listEntries()
        .filter((entry) => entry.kind === 'tool')
        .map((entry) => entry.name)
        .sort(),
      [
        'call_loaded_tool',
        'catalog_load',
        'catalog_search',
        'skill_import',
        'spawn_subagent',
        'switch_mode',
        'task_cancel',
        'task_list',
        'task_output',
      ].sort()
    );
    assert.deepEqual(await kernel.service.listSessions(), []);
    assert.equal(kernel.remoteTools, undefined);
    assert.deepEqual(
      kernel.modeRegistry.list().map((mode) => mode.id),
      ['ask', 'code', 'debug', 'plan']
    );
    const session = await kernel.service.createSession('会话');
    assert.deepEqual(session.domainState, {});
  } finally {
    await kernel.close();
    await repo.close();
  }
});

test('Kernel keeps static request prefixes stable while state changes through tools', async () => {
  const createAgentKernel = createAgentKernelWithInternals;

  const capturedRequests: ModelRequest[] = [];
  let turn = 0;

  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(req): AsyncIterable<ModelStreamEvent> {
      capturedRequests.push(structuredClone(req));
      turn++;
      if (turn === 1) {
        yield { type: 'tool_call_done', id: 'tc_bump', name: 'bump_counter', input: {} };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } };
      } else {
        yield { type: 'text_delta', delta: 'Counter bumped without breaking Layer-1 cache' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 6 } };
      }
    },
  };

  const bumpSchema = z.object({});
  const bumpTool = defineTool<typeof bumpSchema, TestState>({
    name: 'bump_counter',
    description: 'Increments mutable state',
    schema: bumpSchema,
    concurrencySafe: false,
    requiresApproval: false,
    catalog: { visibility: 'direct', category: 'state' },
    async execute(_input, ctx) {
      ctx.emitProgress!('start', { step: 1 });
      await ctx.updateState((prev) => ({ counter: prev.counter + 1 }));
      ctx.emitProgress!('done', { step: 2 });
      return { ok: true };
    },
  });

  const kernel = await createAgentKernel<TestState>({
    models: [{ key: 'in-mem', protocol: 'chat', modelId: 'gpt-cache-test', adapter }],
    createInitialState: () => ({ counter: 0 }),
    tools: [bumpTool],
    buildDynamicContext: (state) => `Mutable Counter: ${state.counter}`,
  });

  const progress: Array<{ toolName: string; message: string; cursor: number | null }> = [];
  kernel.service.events.on('tool_progress', (event) => {
    progress.push(event);
  });
  try {
    await kernel.service.createSession('Cache Session', 'cache-s1');
    const result = await (await kernel.service.startRun('cache-s1', { input: 'Bump once', modelKey: 'in-mem' }))
      .completion;
    assert.equal(result.status, 'completed');

    assert.equal(capturedRequests.length, 2);
    assert.equal(capturedRequests[0]!.sessionId, 'cache-s1');
    assert.equal(capturedRequests[1]!.sessionId, 'cache-s1');
    // 第 1 层 systemPrompts 与顶层 tools 在 DomainState 变更前后必须字节级完全一致
    assert.deepEqual(capturedRequests[0]!.systemPrompts, capturedRequests[1]!.systemPrompts);
    assert.deepEqual(capturedRequests[0]!.tools, capturedRequests[1]!.tools);

    // 第 3 层动态上下文应放在 messages 最末尾（ephemeral，不写入 SQLite）
    const tail0 = capturedRequests[0]!.messages.at(-1);
    const tail1 = capturedRequests[1]!.messages.at(-1);
    assert.equal(tail0?.id.startsWith('ephemeral-tail-'), true);
    assert.match(JSON.stringify(tail0?.content), /Mutable Counter: 0/);
    assert.match(JSON.stringify(tail1?.content), /Mutable Counter: 1/);

    const persisted = await kernel.repo.getActiveBranchMessages('cache-s1');
    assert.equal(
      persisted.some((m) => m.id.startsWith('ephemeral-tail-')),
      false
    );
    assert.equal((await kernel.repo.getDomainState('cache-s1')).counter, 1);
    assert.deepEqual(
      progress.map((event) => [event.toolName, event.message, event.cursor]),
      [
        ['bump_counter', 'start', null],
        ['bump_counter', 'done', null],
      ]
    );
    assert.equal(
      (await kernel.service.getEventsAfter(0)).some((event) => event.type === 'tool_progress'),
      false
    );
    const toolResult = persisted.flatMap((message) => message.content).find((block) => block.type === 'tool_result');
    assert.ok(toolResult?.type === 'tool_result' && toolResult.content[0].type === 'text');
    assert.deepEqual(JSON.parse(toolResult.content[0].text), { ok: true });
  } finally {
    await kernel.close();
  }
});

test('结束事件追加失败也释放技能快照，并唤醒收尾时完成的后台任务', async (t) => {
  const skill = { name: 'guide', description: '说明', instructions: '旧规程' };
  const requests: string[] = [];
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      requests.push(JSON.stringify(request.messages));
      yield { type: 'text_delta', delta: '完成' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 1 } };
    },
  };
  const kernel = await createAgentKernelWithInternals({
    skills: [skill],
    models: () => ({ adapter, model: 'test', reasoningEffort: 'off' }),
  });
  const { repo, registry, service } = kernel;
  const append = repo.appendRunEventWithSessionEvent.bind(repo);
  let interrupted: string | undefined;
  let pinned: string | undefined;
  const finished: string[] = [];
  service.events.on('run_finished', ({ runId }) => {
    finished.push(runId);
  });
  repo.appendRunEventWithSessionEvent = async (sessionId, runId, event) => {
    if (event.type === 'run_finished' && !interrupted) {
      interrupted = runId;
      registry.getSkill(skill.name, runId);
      registry.registerSkill({ ...skill, instructions: '新规程' });
      pinned = registry.getSkill(skill.name, runId)?.instructions;
      const task = service.getTaskManager().spawn({ sessionId, title: '收尾' }, async () => '收尾任务结果');
      await task.completion;
      throw new Error('追加失败');
    }
    return append(sessionId, runId, event);
  };
  try {
    const session = await service.createSession('收尾');
    const run = await service.startRun(session.id, { input: '执行' });
    assert.equal((await run.completion).status, 'completed');
    assert.equal(interrupted, run.runId);
    assert.equal(pinned, '旧规程');
    assert.equal(registry.getSkill(skill.name, run.runId)?.instructions, '新规程');
    await t.waitFor(() => assert.equal(finished.length, 1));
    assert.notEqual(finished[0], run.runId);
    assert.equal(requests.length, 2);
    assert.match(requests[1], /收尾任务结果/);
  } finally {
    await kernel.close();
  }
});

test('目录内技能改名后，旧名称从已启用列表和持久记录中移除', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'skill-rename-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'guide'));
  const file = join(root, 'guide', 'SKILL.md');
  const text = (name: string) => `---\nname: ${name}\ndescription: 说明\n---\n整理文档`;
  writeFileSync(file, text('original'));
  const repo = new SqliteSessionRepository(':memory:');
  const kernel = await createAgentKernel({ repo, models: [], skillRoots: [root], skillScanIntervalMs: 0 });
  try {
    await kernel.skills.sync();
    await kernel.skills.update(['original'], { enabled: true });
    writeFileSync(file, text('renamed'));
    await kernel.skills.sync();
    assert.deepEqual(
      kernel.skills.list().items.map((item) => item.name),
      ['renamed']
    );
    assert.deepEqual(
      (await repo.listImportedSkills()).map((item) => item.definition.name),
      ['renamed']
    );
    assert.ok(!kernel.skills.enabled(null).some((item) => item.name === 'original'));
  } finally {
    await kernel.close();
    await repo.close();
  }
});

test('修改技能导入回执和查询结果不会改写已提交的技能或来源', async (t) => {
  const kernel = await createAgentKernel({ models: [] });
  t.after(() => kernel.close());
  const text = '---\nname: guide\ndescription: 说明\n---\n整理文档';
  const [receipt] = await kernel.skills.uploadWithResults({ 'SKILL.md': Buffer.from(text).toString('base64') });
  receipt.candidate.definition.instructions = '修改回执';
  receipt.library.sources.length = 0;
  await kernel.skills.update(['guide'], { enabled: true });
  kernel.skills.list().items[0].sources.length = 0;
  kernel.skills.enabled(null)[0].instructions = '修改查询结果';
  const current = kernel.skills.get('guide');
  assert.equal(current.definition.instructions, '整理文档');
  assert.equal(current.library.sources.length, 1);
  assert.equal(kernel.skills.enabled(null)[0].instructions, '整理文档');
});

test('技能目录更新后可新增同版来源，缺少删除能力时保留最后来源并报告同步错误', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'skill-sync-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'guide');
  const packageText = (name: string, body: string) => `---\nname: ${name}\ndescription: 说明\n---\n${body}`;
  mkdirSync(folder);
  writeFileSync(join(folder, 'SKILL.md'), packageText('guide', '旧版本'));
  const repo = new SqliteSessionRepository(':memory:');
  Object.defineProperty(repo, 'deleteImportedSkill', { value: undefined });
  const kernel = await createAgentKernel({ repo, models: [], skillRoots: [root], skillScanIntervalMs: 0 });
  try {
    await kernel.skills.sync();
    assert.equal(kernel.skills.get('guide').definition.instructions, '旧版本');
    const updated = packageText('guide', '新版本');
    writeFileSync(join(folder, 'SKILL.md'), updated);
    await kernel.skills.sync();
    assert.equal(kernel.skills.get('guide').definition.instructions, '新版本');
    rmSync(join(folder, 'SKILL.md'));
    await kernel.skills.sync();
    assert.match(Object.values(kernel.skills.list().errors).join(' '), /不支持删除/);
    assert.equal(kernel.skills.get('guide').library.sources.length, 1);
    assert.equal((await repo.listImportedSkills()).length, 1);
    const [result] = await kernel.skills.uploadWithResults({ 'SKILL.md': Buffer.from(updated).toString('base64') });
    assert.equal(result.outcome, 'source_added');
    assert.equal(result.library.sources.length, 2);
    await kernel.skills.sync();
    assert.deepEqual(kernel.skills.list().errors, {});
    assert.equal(kernel.skills.get('guide').library.sources.length, 1);
    assert.match(kernel.skills.get('guide').library.sources[0], /^manual:/);
  } finally {
    await kernel.close();
    await repo.close();
  }
});

test('已启用技能失去最后一个目录来源后保留冲突候选，换版后须重新启用', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'skill-conflict-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'guide');
  mkdirSync(folder);
  const file = join(folder, 'SKILL.md');
  const header = '---\nname: guide\ndescription: 说明\n---\n';
  writeFileSync(file, header + '目录版');
  const repo = new SqliteSessionRepository(':memory:');
  const kernel = await createAgentKernel({ repo, models: [], skillRoots: [root], skillScanIntervalMs: 0 });
  try {
    await kernel.skills.sync();
    await kernel.skills.update(['guide'], { enabled: true });
    const [candidate] = await kernel.skills.uploadWithResults({
      'SKILL.md': Buffer.from(header + '上传版').toString('base64'),
    });
    assert.equal(candidate.outcome, 'conflict');
    assert.equal(kernel.skills.enabled(null).find((skill) => skill.name === 'guide')?.instructions, '目录版');
    rmSync(file);
    await kernel.skills.sync();
    assert.deepEqual(kernel.skills.list().errors, {});
    const current = kernel.skills.get('guide');
    assert.equal(current.definition.instructions, '上传版');
    assert.equal(current.library.enabled, false);
    assert.equal(
      kernel.skills.enabled(null).some((skill) => skill.name === 'guide'),
      false
    );
    assert.equal((await repo.listImportedSkills())[0].definition.instructions, '上传版');
  } finally {
    await kernel.close();
    await repo.close();
  }
});

test('requireSkillPersistence 在仓储缺少技能存储能力时装配明确失败', async () => {
  const createAgentKernel = createAgentKernelWithInternals;
  const repo = new SqliteSessionRepository(':memory:');
  // 类方法位于原型上，用 undefined 遮蔽实例属性以模拟不支持技能存储的仓储。
  Object.defineProperty(repo, 'saveImportedSkill', { value: undefined });
  Object.defineProperty(repo, 'listImportedSkills', { value: undefined });
  try {
    for (const profile of ['full', 'minimal'] as const) {
      await assert.rejects(
        createAgentKernel({ models: [], repo, profile, governance: { requireSkillPersistence: true } }),
        /requireSkillPersistence/
      );
    }
    const kernel = await createAgentKernel({ models: [], repo });
    try {
      await kernel.skills.importSkill({ name: 'memory', description: '说明', instructions: '整理文档' });
      assert.equal(kernel.skills.get('memory').definition.instructions, '整理文档');
    } finally {
      await kernel.close();
    }
  } finally {
    await repo.close();
  }
});

test('profile: minimal 按需装配，跳过导入技能扫描且默认关闭编目与后台任务，支持显式覆盖', async () => {
  const repo = new SqliteSessionRepository(':memory:');
  let skillListCalls = 0;
  const originalListSkills = repo.listImportedSkills.bind(repo);
  repo.listImportedSkills = async () => {
    skillListCalls++;
    return await originalListSkills();
  };

  let captured: ModelRequest | undefined;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(req) {
      captured = req;
      yield { type: 'text_delta', delta: 'ok' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const lookup = defineTool({
    name: 'lookup_item',
    description: '查询业务项',
    schema: z.object({ id: z.string() }),
    readOnly: true,
    execute: ({ id }) => id,
  });

  const minimalKernel = await createAgentKernel({
    profile: 'minimal',
    repo,
    tools: [lookup],
    models: [{ key: 'm', modelId: 'test', protocol: 'chat', adapter }],
  });
  try {
    assert.equal(skillListCalls, 0);
    assert.equal(minimalKernel.service.isBackgroundTasksEnabled(), false);
    const session = await minimalKernel.service.createSession('极简预设');
    const result = await (await minimalKernel.service.startRun(session.id, { modelKey: 'm', input: 'hello' }))
      .completion;
    assert.equal(result.status, 'completed');
    assert.deepEqual(
      captured?.tools.map((t) => t.name),
      ['lookup_item']
    );
    assert.doesNotMatch(JSON.stringify(captured?.systemPrompts), /编目|catalog_|task_|后台|子代理/);
  } finally {
    await minimalKernel.close();
  }

  // 显式开启编目或后台任务时按覆盖生效
  const overridden = await createAgentKernel({
    profile: 'minimal',
    repo,
    tools: [lookup],
    governance: { enableCatalogTools: true },
    backgroundTasks: { enabled: true },
    models: [{ key: 'm', modelId: 'test', protocol: 'chat', adapter }],
  });
  try {
    assert.equal(skillListCalls, 1);
    assert.equal(overridden.service.isBackgroundTasksEnabled(), true);
    const session = await overridden.service.createSession('显式覆盖');
    const result = await (await overridden.service.startRun(session.id, { modelKey: 'm', input: 'hello' })).completion;
    assert.equal(result.status, 'completed');
    const names = captured?.tools.map((t) => t.name) ?? [];
    assert.ok(names.includes('catalog_search'));
    assert.ok(names.includes('lookup_item'));
    assert.ok(!names.includes('skill_import'));
  } finally {
    await overridden.close();
    await repo.close();
  }
});

test('主会话支持请求/条目/内核三级 fallbackModel 优先级，且有备胎时主模型快速降级', async () => {
  let primary503Calls = 0;
  let entryBackupCalls = 0;
  let kernelBackupCalls = 0;
  let reqBackupCalls = 0;
  const makeOkAdapter = (tag: string, onCall: () => void): ModelAdapter => ({
    protocol: 'chat',
    async *stream() {
      onCall();
      yield { type: 'text_delta', delta: tag };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  });
  const failingPrimary: ModelAdapter = {
    protocol: 'chat',
    stream() {
      primary503Calls++;
      const err = Object.assign(new Error('503 overloaded'), { status: 503 });
      return {
        [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(err) }),
      };
    },
  };

  const kernel = await createAgentKernel({
    profile: 'minimal',
    fallbackModel: { modelKey: 'kernel-backup' },
    runtimeOptions: { sleepFn: async () => {} },
    models: [
      {
        key: 'primary-with-entry-backup',
        modelId: 'primary-a',
        protocol: 'chat',
        adapter: failingPrimary,
        fallbackModel: { modelKey: 'entry-backup' },
      },
      { key: 'primary-plain', modelId: 'primary-b', protocol: 'chat', adapter: failingPrimary },
      {
        key: 'entry-backup',
        modelId: 'backup-entry',
        protocol: 'chat',
        adapter: makeOkAdapter('entry', () => entryBackupCalls++),
      },
      {
        key: 'kernel-backup',
        modelId: 'backup-kernel',
        protocol: 'chat',
        adapter: makeOkAdapter('kernel', () => kernelBackupCalls++),
      },
      {
        key: 'req-backup',
        modelId: 'backup-req',
        protocol: 'chat',
        adapter: makeOkAdapter('req', () => reqBackupCalls++),
      },
    ],
  });
  try {
    const s = await kernel.service.createSession('主会话备胎');
    // 1. 条目级 fallback 优先于内核级，且有备胎时主模型默认只重试 1 次（共 2 次尝试）即降级
    const r1 = await (await kernel.service.startRun(s.id, { modelKey: 'primary-with-entry-backup', input: '1' }))
      .completion;
    assert.equal(r1.status, 'completed');
    assert.equal(primary503Calls, 2);
    assert.equal(entryBackupCalls, 1);

    // 2. 请求级 fallback 优先于条目级和内核级
    const r2 = await (
      await kernel.service.startRun(s.id, {
        modelKey: 'primary-with-entry-backup',
        fallbackModel: { modelKey: 'req-backup' },
        input: '2',
      })
    ).completion;
    assert.equal(r2.status, 'completed');
    assert.equal(reqBackupCalls, 1);

    // 3. 无请求级/条目级时回退到内核级 fallback
    const r3 = await (await kernel.service.startRun(s.id, { modelKey: 'primary-plain', input: '3' })).completion;
    assert.equal(r3.status, 'completed');
    assert.equal(kernelBackupCalls, 1);

    const fallbackEvents = (await kernel.service.getEventsAfter(0)).filter((ev) => ev.type === 'model_fallback');
    assert.deepEqual(
      fallbackEvents.map((ev) => `${ev.fromModel}->${ev.toModel}`),
      ['primary-a->backup-entry', 'primary-a->backup-req', 'primary-b->backup-kernel']
    );
  } finally {
    await kernel.close();
  }
});
