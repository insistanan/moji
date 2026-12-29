import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { createAgentKernelWithInternals as createAgentKernel } from '#agent/application/kernel/kernel.ts';
import { HttpAgentClient, AgentClientError } from '#agent/client/index.ts';
import { AgentServiceError } from '#agent/application/service/service-error.ts';
import { compileRemoteToolSchema } from '#agent/application/remote-tools/remote-tool-schemas.ts';
import { ToolExecutor } from '#agent/runtime/tools/tool-executor.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import type { RemoteToolDefinition, RemoteToolHostFrame } from '#agent/protocol/types.ts';
import { createAgentRouter, agentErrorHandler } from '#server/agent-routes.ts';
import { createToolHostRouter } from '#server/tool-host-routes.ts';
import { closeHttpServer, createGate, startHttpServer } from '#tests/agent-fixtures.ts';

const declaration: RemoteToolDefinition = {
  name: 'host_lookup',
  description: '查询宿主数据',
  readOnly: true,
  concurrencySafe: false,
  requiresApproval: false,
  inputSchema: {
    type: 'object',
    properties: { key: { type: 'string', minLength: 1 } },
    required: ['key'],
    additionalProperties: false,
  },
};
const registrationKey = '1'.repeat(64);

test('宿主只用公共内核工厂即可取得工具通道并注册工具', async (t) => {
  const { createAgentKernel } = await import('#agent/index.ts');
  const kernel = await createAgentKernel({ models: [], remoteTools: true });
  t.after(() => kernel.close());
  const channel: import('#agent/index.ts').RemoteToolChannel = kernel.remoteTools;
  const host = channel.register({ hostId: 'fixture', registrationKey, tools: [declaration] });
  assert.deepEqual(host.tools, ['host_lookup']);
  channel.unregister(host.hostId, host.token);
});

test('@guardrail 未领取调用不可提交，下线和关闭均结算未完成调用', async () => {
  for (const claimed of [false, true]) {
    const kernel = await createAgentKernel({ models: [], remoteTools: true });
    const host = kernel.remoteTools.register({ hostId: 'go', registrationKey, tools: [declaration] });
    const session = await kernel.service.createSession('结算');
    const frames: RemoteToolHostFrame[] = [];
    const delivered = createGate();
    const detach = kernel.remoteTools.subscribe(host.hostId, host.token, (frame) => {
      frames.push(frame);
      if (frame.type === 'tool_requested') {
        delivered.resolve();
      }
    });
    try {
      const tool = kernel.registry.getTool(declaration.name)!;
      const execution = new ToolExecutor({
        repo: kernel.repo,
        toolsByName: new Map([[tool.name, tool]]),
        hooksList: [],
      }).executeToolCalls({
        sessionId: session.id,
        runId: 'r',
        turnIndex: 0,
        signal: new AbortController().signal,
        emit: () => {},
        toolCalls: [{ type: 'tool_call', id: 'c', name: tool.name, input: { key: 'answer' } }],
      });
      await delivered.promise;
      const requested = frames.find((frame) => frame.type === 'tool_requested');
      assert.ok(requested?.type === 'tool_requested');
      const identity = { runId: 'r', toolCallId: 'c' };
      assert.throws(
        () =>
          kernel.remoteTools.submit(host.hostId, host.token, requested.call.callId, {
            ...identity,
            output: { content: [] },
          }),
        (error: unknown) => error instanceof AgentServiceError && error.code === 'TOOL_CALL_NOT_CLAIMED'
      );
      if (claimed) {
        kernel.remoteTools.claim(host.hostId, host.token, requested.call.callId, identity);
        await kernel.close();
      } else {
        kernel.remoteTools.unregister(host.hostId, host.token);
        assert.throws(
          () => kernel.remoteTools.subscribe(host.hostId, host.token, () => {}),
          (error: unknown) => error instanceof AgentServiceError && error.code === 'TOOL_HOST_UNAUTHORIZED'
        );
      }
      assert.equal((await execution)[0].isError, true);
    } finally {
      detach();
      await kernel.close();
    }
  }
});

test('远程工具 Schema 保留基础约束并拒绝未开放的关键词', () => {
  const compiled = compileRemoteToolSchema({
    type: 'object',
    properties: {
      amounts: { type: 'array', items: { type: 'integer', minimum: 3, maximum: 5 }, minItems: 1 },
    },
    required: ['amounts'],
    additionalProperties: false,
  });
  assert.equal(compiled.safeParse({ amounts: [4] }).success, true);
  for (const input of [{}, { amounts: [] }, { amounts: [2] }, { amounts: [6] }, { amounts: [4], extra: true }]) {
    assert.equal(compiled.safeParse(input).success, false);
  }
  for (const schema of [
    { enum: [1] },
    { const: 1 },
    { anyOf: [{ type: 'number' }] },
    { allOf: [{ type: 'number' }] },
  ]) {
    assert.throws(
      () => compileRemoteToolSchema({ type: 'object', properties: { value: schema } }),
      (error: unknown) => error instanceof AgentServiceError && error.code === 'INVALID_TOOL_SCHEMA'
    );
  }
});

async function createRemoteFixture(requiresApproval = false) {
  let turn = 0;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream() {
      if (++turn === 1) {
        yield { type: 'tool_call_done', id: 'load', name: 'catalog_load', input: { names: ['host_lookup'] } };
      } else if (turn === 2) {
        yield {
          type: 'tool_call_done',
          id: 'lookup',
          name: 'call_loaded_tool',
          input: { name: 'host_lookup', arguments: { key: 'answer' } },
        };
      } else {
        yield { type: 'text_delta', delta: '查询完成' };
      }
      yield {
        type: 'done',
        stopReason: turn < 3 ? 'tool_use' : 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  };
  const kernel = await createAgentKernel({
    models: () => ({ adapter, model: 'fixture', reasoningEffort: 'off' }),
    remoteTools: true,
    modes: [{ id: 'ask', name: '问答', description: '只读', rolePrompt: '查询', toolPolicy: { readOnlyOnly: true } }],
    defaultModeId: 'ask',
    approvalTimeoutMs: 2000,
  });
  const registered = kernel.remoteTools.register({
    hostId: 'go',
    registrationKey,
    tools: [{ ...declaration, requiresApproval }],
  });
  const session = await kernel.service.createSession('远程工具');
  return { kernel, registered, session };
}

test('Remote tool registration validates the whole batch and never overwrites existing tools', async () => {
  const { kernel, registered } = await createRemoteFixture();
  try {
    assert.throws(
      () =>
        kernel.remoteTools.register({
          hostId: 'rust',
          registrationKey,
          tools: [
            { ...declaration, name: 'valid' },
            { ...declaration, name: 'bad', inputSchema: { type: 'object', if: {} } },
          ],
        }),
      (error: unknown) => error instanceof AgentServiceError && error.code === 'INVALID_TOOL_SCHEMA'
    );
    assert.equal(kernel.registry.getTool('valid'), undefined);
    assert.throws(
      () => kernel.remoteTools.register({ hostId: 'rust', registrationKey, tools: [declaration] }),
      (error: unknown) => error instanceof AgentServiceError && error.status === 409
    );
    assert.throws(
      () => kernel.remoteTools.subscribe('go', 'wrong', () => {}),
      (error: unknown) => error instanceof AgentServiceError && error.status === 401
    );
    const other = kernel.remoteTools.register({
      hostId: 'java',
      registrationKey,
      tools: [{ ...declaration, name: 'java_lookup' }],
    });
    assert.throws(
      () => kernel.remoteTools.subscribe('go', other.token, () => {}),
      (error: unknown) => error instanceof AgentServiceError && error.status === 401
    );
    assert.equal(kernel.registry.getTool('host_lookup')?.readOnly, true);
    assert.equal(kernel.registry.getTool('host_lookup')?.catalog?.visibility, 'deferred');
    assert.equal(
      JSON.stringify(await kernel.service.getSnapshot((await kernel.service.listSessions())[0].id)).includes(
        registered.token
      ),
      false
    );
  } finally {
    await kernel.close();
  }
});

test('Registration retries recover the original token only with the original key and declarations', async () => {
  const { kernel, registered } = await createRemoteFixture();
  try {
    const request = { hostId: 'go', registrationKey, tools: [structuredClone(declaration)] };
    const version = kernel.registry.summaryCache.getVersion();
    const recovered = kernel.remoteTools.register(request);
    assert.deepEqual(recovered, registered);
    assert.equal(kernel.registry.summaryCache.getVersion(), version);
    assert.throws(
      () => kernel.remoteTools.register({ ...request, registrationKey: '2'.repeat(64) }),
      (error: unknown) => error instanceof AgentServiceError && error.code === 'TOOL_HOST_EXISTS'
    );
    assert.throws(
      () => kernel.remoteTools.register({ ...request, tools: [{ ...declaration, requiresApproval: true }] }),
      (error: unknown) => error instanceof AgentServiceError && error.code === 'TOOL_HOST_REGISTRATION_CONFLICT'
    );
    recovered.tools.push('mutated-response');
    assert.deepEqual(kernel.remoteTools.register(request).tools, ['host_lookup']);
    assert.equal(
      JSON.stringify(await kernel.service.getSnapshot((await kernel.service.listSessions())[0].id)).includes(
        registrationKey
      ),
      false
    );
  } finally {
    await kernel.close();
  }
});

test('远程工具批量注册与删除各刷新一次摘要，重试和失败不改变目录版本', async () => {
  const { kernel } = await createRemoteFixture();
  const cache = kernel.registry.summaryCache;
  const recompute = cache.recomputeNow.bind(cache);
  let refreshes = 0;
  cache.recomputeNow = (entries) => {
    refreshes++;
    return recompute(entries);
  };
  const before = cache.getVersion();
  const request = {
    hostId: 'batch',
    registrationKey,
    tools: Array.from({ length: 20 }, (_, index) => ({ ...declaration, name: `batch_${index}` })),
  };
  try {
    assert.throws(() => kernel.remoteTools.register({ ...request, tools: [request.tools[0], declaration] }), /已注册/);
    assert.equal(refreshes, 0);
    assert.equal(cache.getVersion(), before);
    assert.equal(kernel.registry.getTool('batch_0'), undefined);
    const registered = kernel.remoteTools.register(request);
    assert.equal(refreshes, 1);
    assert.equal(cache.getVersion(), before + 1);
    assert.deepEqual(kernel.remoteTools.register(request), registered);
    assert.equal(refreshes, 1);
    kernel.remoteTools.unregister(registered.hostId, registered.token);
    assert.equal(refreshes, 2);
    assert.equal(cache.getVersion(), before + 2);
    assert.equal(
      kernel.registry.listEntries().some((entry) => entry.name.startsWith('batch_')),
      false
    );
  } finally {
    cache.recomputeNow = recompute;
    await kernel.close();
  }
});

test('A lost HTTP registration response can be retried and the recovered token opens the tool channel', {
  timeout: 5000,
}, async () => {
  const { kernel } = await createRemoteFixture();
  const app = express();
  app.use(express.json());
  let discardResponse = true;
  let originalToken: string | undefined;
  app.post('/api/tool-hosts', (req, res, next) => {
    if (!discardResponse) {
      next();
      return;
    }
    discardResponse = false;
    originalToken = kernel.remoteTools.register(req.body).token;
    res.destroy();
  });
  app.use(createToolHostRouter(kernel.remoteTools));
  app.use(agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  const client = new HttpAgentClient(`http://127.0.0.1:${address.port}`);
  const request = {
    hostId: 'recover',
    registrationKey: '2'.repeat(64),
    tools: [{ ...declaration, name: 'recover_lookup' }],
  };
  const controller = new AbortController();
  let stream: AsyncGenerator<RemoteToolHostFrame> | undefined;
  try {
    await assert.rejects(client.registerToolHost(request));
    const recovered = await client.registerToolHost(request);
    assert.equal(recovered.token, originalToken);
    stream = client.streamToolHost(recovered.hostId, recovered.token, controller.signal);
    assert.equal((await stream.next()).value?.type, 'host_snapshot');
    await assert.rejects(
      client.registerToolHost({ ...request, registrationKey: '3'.repeat(64) }),
      (error: unknown) => error instanceof AgentClientError && error.status === 409
    );
  } finally {
    controller.abort();
    await stream?.return(undefined);
    await closeHttpServer(server);
    await kernel.close();
  }
});

test('Remote registration rejects skill name collisions atomically and the registry blocks the reverse collision', async () => {
  const { kernel } = await createRemoteFixture();
  try {
    kernel.registry.registerSkill({ name: 'existing_skill', description: '已有技能', instructions: '读取数据' });
    assert.throws(
      () =>
        kernel.remoteTools.register({
          hostId: 'collision',
          registrationKey,
          tools: [
            { ...declaration, name: 'valid_lookup' },
            { ...declaration, name: 'existing_skill' },
          ],
        }),
      (error: unknown) => error instanceof AgentServiceError && error.code === 'TOOL_NAME_CONFLICT'
    );
    assert.equal(kernel.registry.getTool('valid_lookup'), undefined);
    assert.equal(kernel.registry.getTool('existing_skill'), undefined);
    assert.throws(
      () => kernel.registry.registerSkill({ name: 'host_lookup', description: '冲突技能', instructions: '读取数据' }),
      /重名/
    );
    assert.equal(kernel.registry.getSkill('host_lookup'), undefined);
    assert.throws(
      () => kernel.registry.registerTool({ ...kernel.registry.getTool('host_lookup')!, name: 'existing_skill' }),
      /重名/
    );
    assert.equal(kernel.registry.getSkill('existing_skill')?.description, '已有技能');
  } finally {
    await kernel.close();
  }
});

test('Remote registration validates the timer upper bound before committing tools', async () => {
  const { kernel } = await createRemoteFixture();
  try {
    assert.throws(
      () =>
        kernel.remoteTools.register({
          hostId: 'overflow',
          registrationKey,
          tools: [
            { ...declaration, name: 'before_overflow' },
            { ...declaration, name: 'overflow_tool', timeoutMs: 2_147_483_648 },
          ],
        }),
      /timeoutMs/
    );
    assert.equal(kernel.registry.getTool('before_overflow'), undefined);
    kernel.remoteTools.register({
      hostId: 'boundary',
      registrationKey,
      tools: [{ ...declaration, name: 'boundary_tool', timeoutMs: 2_147_483_647 }],
    });
    assert.equal(kernel.registry.getTool('boundary_tool')?.timeoutMs, 2_147_483_647);
  } finally {
    await kernel.close();
  }
});

test('HTTP host channel executes through catalog and approval, with progress and authoritative run query', {
  timeout: 5000,
}, async () => {
  const { kernel, registered, session } = await createRemoteFixture(true);
  const app = express();
  app.use(express.json());
  app.use(createAgentRouter(kernel.service));
  const disconnected = createGate();
  app.get('/api/tool-hosts/:hostId/events', (_req, res, next) => {
    res.once('close', () => disconnected.resolve());
    next();
  });
  app.use(createToolHostRouter(kernel.remoteTools));
  app.use(agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  const client = new HttpAgentClient(`http://127.0.0.1:${address.port}`);
  const controller = new AbortController();
  const stream = client.streamToolHost('go', registered.token, controller.signal);
  const approval = createGate();
  const completed = createGate();
  kernel.service.events.on('run_finished', () => completed.resolve());
  const unsubscribe = kernel.service.events.on('tool_approval_requested', () => approval.resolve());
  const progress: string[] = [];
  kernel.service.events.on('tool_progress', (event) => {
    progress.push(event.message);
  });
  try {
    assert.equal((await stream.next()).value?.type, 'host_snapshot');
    const started = await client.startRun(session.id, { input: '查询', model: 'fixture' });
    await approval.promise;
    const rust = await client.registerToolHost({
      hostId: 'rust',
      registrationKey,
      tools: [{ ...declaration, name: 'rust_lookup' }],
    });
    await assert.rejects(
      client.updateToolHostTools('rust', registered.token, []),
      (error: unknown) => error instanceof AgentClientError && error.status === 401
    );
    await assert.rejects(
      client.updateToolHostTools('rust', rust.token, [declaration]),
      (error: unknown) => error instanceof AgentClientError && error.status === 409
    );
    assert.ok(kernel.registry.getTool('rust_lookup'));
    assert.deepEqual(await client.updateToolHostTools('rust', rust.token, [{ ...declaration, name: 'rust_extra' }]), {
      tools: ['rust_extra'],
    });
    assert.equal(kernel.registry.getTool('rust_lookup'), undefined);
    assert.ok(kernel.registry.getTool('rust_extra'));
    await client.unregisterToolHost('rust', rust.token);
    assert.equal(kernel.registry.getTool('rust_extra'), undefined);
    assert.equal((await kernel.service.getSnapshot(session.id)).pendingApproval?.toolName, 'host_lookup');
    assert.deepEqual(
      await client.registerToolHost({
        hostId: 'go',
        registrationKey,
        tools: [{ ...declaration, requiresApproval: true }],
      }),
      registered
    );
    // 审批前没有向宿主分派调用，重连快照仍为空。
    controller.abort();
    await stream.return(undefined);
    await disconnected.promise;
    const reconnect = new AbortController();
    const connected = client.streamToolHost('go', registered.token, reconnect.signal);
    try {
      const snapshot = (await connected.next()).value;
      assert.ok(snapshot?.type === 'host_snapshot');
      assert.deepEqual(snapshot.calls, []);
      await client.approveTool(started.runId, 'lookup', 'approve_once');
      const request = (await connected.next()).value;
      assert.ok(request?.type === 'tool_requested');
      const call = request.call;
      assert.equal(call.toolName, 'host_lookup');
      assert.equal(call.toolCallId, 'lookup');
      const identity = { runId: call.runId, toolCallId: call.toolCallId };
      await client.claimToolCall('go', registered.token, call.callId, identity);
      assert.deepEqual(await client.updateToolHostTools('go', registered.token, []), { tools: [] });
      assert.equal(kernel.registry.getTool('host_lookup'), undefined);
      await client.unregisterToolHost('go', registered.token);
      await client.reportToolProgress('go', registered.token, call.callId, { ...identity, message: '正在查询' });
      await client.submitToolResult('go', registered.token, call.callId, {
        ...identity,
        output: { content: [{ type: 'text', text: '42' }] },
      });
      await completed.promise;
      assert.equal((await client.getRun(started.runId)).status, 'completed');
      assert.deepEqual(progress, ['正在查询']);
      const result = (await kernel.repo.getActiveBranchMessages(session.id))
        .flatMap((message) => message.content)
        .find((block) => block.type === 'tool_result' && block.toolCallId === 'lookup');
      assert.ok(result?.type === 'tool_result');
      assert.equal(result.isError, false);
      assert.deepEqual(result.content, [{ type: 'text', text: '42' }]);
      await assert.rejects(
        client.submitToolResult('go', registered.token, call.callId, { ...identity, output: { content: [] } }),
        (error: unknown) => error instanceof AgentClientError && error.status === 401
      );
      assert.equal((await connected.next()).done, true);
    } finally {
      reconnect.abort();
      await connected.return(undefined);
    }
  } finally {
    unsubscribe();
    controller.abort();
    await stream.return(undefined);
    await closeHttpServer(server);
    await kernel.close();
  }
});

test('A failed delivery retains the queued call for reconnection and one-time claim', { timeout: 2000 }, async () => {
  const { kernel, registered, session } = await createRemoteFixture();
  const failed = createGate();
  let failedCallId: string | undefined;
  const detach = kernel.remoteTools.subscribe('go', registered.token, (frame) => {
    if (frame.type === 'tool_requested') {
      failedCallId = frame.call.callId;
      failed.resolve();
      throw new Error('模拟通道断开');
    }
  });
  const tool = kernel.registry.getTool('host_lookup')!;
  const controller = new AbortController();
  const executor = new ToolExecutor({ repo: kernel.repo, toolsByName: new Map([[tool.name, tool]]), hooksList: [] });
  const execution = executor.executeToolCalls({
    sessionId: session.id,
    runId: 'r',
    turnIndex: 0,
    signal: controller.signal,
    emit: () => {},
    toolCalls: [{ type: 'tool_call', id: 'c', name: tool.name, input: { key: 'answer' } }],
  });
  const frames: RemoteToolHostFrame[] = [];
  await failed.promise;
  const reconnect = kernel.remoteTools.subscribe('go', registered.token, (frame) => frames.push(frame));
  try {
    const snapshot = frames[0];
    assert.ok(snapshot.type === 'host_snapshot');
    assert.equal(snapshot.calls.length, 1);
    assert.equal(snapshot.calls[0].callId, failedCallId);
    assert.equal(snapshot.calls[0].status, 'queued');
    const identity = { runId: 'r', toolCallId: 'c' };
    kernel.remoteTools.claim('go', registered.token, snapshot.calls[0].callId, identity);
    kernel.remoteTools.submit('go', registered.token, snapshot.calls[0].callId, {
      ...identity,
      output: { content: [{ type: 'text', text: '恢复成功' }] },
    });
    const result = (await execution)[0];
    assert.ok(result.type === 'tool_result');
    assert.equal(result.isError, false);
  } finally {
    controller.abort();
    await execution;
    detach();
    reconnect();
    await kernel.close();
  }
});

test('Claim survives reconnection and prevents duplicate execution; mismatched results are rejected', {
  timeout: 2000,
}, async () => {
  const { kernel, registered, session } = await createRemoteFixture();
  const frames: RemoteToolHostFrame[] = [];
  const delivered = createGate();
  let detach = kernel.remoteTools.subscribe('go', registered.token, (frame) => {
    frames.push(frame);
    if (frame.type === 'tool_requested') {
      delivered.resolve();
    }
  });
  const tool = kernel.registry.getTool('host_lookup')!;
  const executor = new ToolExecutor({ repo: kernel.repo, toolsByName: new Map([[tool.name, tool]]), hooksList: [] });
  try {
    const executing = executor.executeToolCalls({
      sessionId: session.id,
      runId: 'r',
      turnIndex: 0,
      signal: new AbortController().signal,
      emit: () => {},
      toolCalls: [{ type: 'tool_call', id: 'c', name: tool.name, input: { key: 'answer' } }],
    });
    await delivered.promise;
    const requested = frames.find((frame) => frame.type === 'tool_requested');
    assert.ok(requested?.type === 'tool_requested');
    const call = requested.call;
    const identity = { runId: 'r', toolCallId: 'c' };
    kernel.remoteTools.claim('go', registered.token, call.callId, identity);
    detach();
    detach = kernel.remoteTools.subscribe('go', registered.token, (frame) => frames.push(frame));
    const snapshot = frames.at(-1);
    assert.ok(snapshot?.type === 'host_snapshot');
    assert.equal(snapshot.calls[0].status, 'claimed');
    assert.throws(
      () => kernel.remoteTools.claim('go', registered.token, call.callId, identity),
      (error: unknown) => error instanceof AgentServiceError && error.code === 'TOOL_CALL_CLAIMED'
    );
    assert.throws(
      () =>
        kernel.remoteTools.submit('go', registered.token, call.callId, {
          runId: 'other',
          toolCallId: 'c',
          output: { content: [] },
        }),
      (error: unknown) => error instanceof AgentServiceError && error.code === 'TOOL_CALL_MISMATCH'
    );
    kernel.remoteTools.submit('go', registered.token, call.callId, {
      ...identity,
      output: { content: [{ type: 'text', text: 'done' }] },
    });
    const result = (await executing)[0];
    assert.ok(result.type === 'tool_result');
    assert.equal(result.isError, false);
    assert.throws(
      () => kernel.remoteTools.claim('go', registered.token, call.callId, identity),
      (error: unknown) => error instanceof AgentServiceError && error.status === 404
    );
  } finally {
    detach();
    await kernel.close();
  }
});

test('Tool cancellation and timeout notify hosts and reject late results', { timeout: 2000 }, async () => {
  for (const reason of ['cancel', 'timeout'] as const) {
    const { kernel, registered, session } = await createRemoteFixture();
    const frames: RemoteToolHostFrame[] = [];
    const delivered = createGate();
    const detach = kernel.remoteTools.subscribe('go', registered.token, (frame) => {
      frames.push(frame);
      if (frame.type === 'tool_requested') {
        delivered.resolve();
      }
    });
    const tool = kernel.registry.getTool('host_lookup')!;
    const controller = new AbortController();
    const executor = new ToolExecutor({
      repo: kernel.repo,
      toolsByName: new Map([[tool.name, { ...tool, timeoutMs: 20 }]]),
      hooksList: [],
    });
    try {
      const executing = executor.executeToolCalls({
        sessionId: session.id,
        runId: 'r',
        turnIndex: 0,
        signal: controller.signal,
        emit: () => {},
        toolCalls: [{ type: 'tool_call', id: 'c', name: tool.name, input: { key: 'answer' } }],
      });
      await delivered.promise;
      if (reason === 'cancel') {
        controller.abort();
      }
      const result = (await executing)[0];
      assert.ok(result.type === 'tool_result');
      assert.equal(result.isError, true);
      const cancelled = frames.find((frame) => frame.type === 'tool_cancelled');
      assert.ok(cancelled?.type === 'tool_cancelled');
      assert.throws(
        () =>
          kernel.remoteTools.submit('go', registered.token, cancelled.call.callId, {
            runId: 'r',
            toolCallId: 'c',
            output: { content: [] },
          }),
        (error: unknown) => error instanceof AgentServiceError && error.status === 404
      );
    } finally {
      detach();
      await kernel.close();
    }
  }
});
