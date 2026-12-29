import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { BlobStore, createAgentKernel, JsonModeStore, ModeManager, ModelsStore } from '#agent/index.ts';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import { AgentService } from '#agent/application/service/agent-service.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import { sleepWithAbort } from '#agent/runtime/guards/resilience.ts';
import { HttpAgentClient, AgentClientError } from '#agent/client/http-client.ts';
import type { AgentTransportFrame } from '#agent/client/http-client.ts';
import { agentErrorHandler, createAgentRouter } from '#server/agent-routes.ts';
import { createModeRouter } from '#server/mode-routes.ts';
import { registerModelRoutes } from '#server/model-routes.ts';
import { createSkillRouter } from '#server/routes/skills.ts';
import {
  isLoopbackHost,
  listenOnAvailablePort,
  readJsonBodyLimit,
  readServerHost,
  readServerPort,
} from '#server/http-listener.ts';
import {
  createGate,
  createServiceFixture,
  appendFixtureTurn,
  approvalAdapter,
  approvedIncrement,
  startHttpServer,
  closeHttpServer,
  runCliCommand,
  type TestState,
} from '#tests/agent-fixtures.ts';

test('健康信息只展示主存储类型，迁移来源与连接凭证不进入响应', async (t) => {
  const { readServerStorage } = await import('#server/storage-config.ts');
  const dir = mkdtempSync(join(tmpdir(), 'storage-health-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new ModelsStore(join(dir, 'models.json'));
  const postgres = { AGENT_POSTGRES_URL: 'postgres://demo:test-password@host/db' };
  for (const [env, expected] of [
    [{}, 'node:sqlite'],
    [{ AGENT_DB_PATH: 'primary.db' }, 'node:sqlite'],
    [postgres, 'postgres'],
    [{ ...postgres, AGENT_LEGACY_DB_PATH: 'legacy.db' }, 'postgres'],
  ] satisfies [NodeJS.ProcessEnv, string][]) {
    const app = express();
    const { storage } = readServerStorage(env);
    registerModelRoutes(app, store, storage.kind);
    const { server, address } = await startHttpServer(app);
    try {
      const health = await new HttpAgentClient(`http://127.0.0.1:${address.port}`).getHealth();
      assert.equal(health.storage, expected);
      assert.doesNotMatch(JSON.stringify(health), /test-password|postgres:\/\/|primary\.db|legacy\.db/);
    } finally {
      await closeHttpServer(server);
    }
  }
});

test('技能详情缺少名称时客户端和 CLI 都在联网前拒绝', async () => {
  const baseURL = 'http://127.0.0.1:1';
  const client = new HttpAgentClient(baseURL);
  for (const name of [undefined, '  ']) {
    assert.throws(() => client.skills('get', name), /技能名称/);
    const args = name === undefined ? [] : [name];
    const result = await runCliCommand(['skills', 'get', ...args, '--server', baseURL]);
    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /名称/);
    assert.equal(result.stdout, '');
  }
});

test('技能上传区分重复与冲突，分析决定需要配对字段并返回稳定错误', async () => {
  const kernel = await createAgentKernel({ models: [], skillRoots: [] });
  const app = express();
  app.use(express.json(), createSkillRouter(kernel.skills), agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  const client = new HttpAgentClient(`http://127.0.0.1:${address.port}`);
  const upload = (category: string) => {
    const text = `---\nname: guide\ndescription: 说明\ncategory: ${category}\n---\n使用 ${category} 规范`;
    return { 'SKILL.md': Buffer.from(text).toString('base64') };
  };
  try {
    assert.deepEqual(await kernel.skills.upload(upload('first')), ['guide']);
    for (const [category, outcome, applied, changed] of [
      ['first', 'duplicate', true, false],
      ['second', 'conflict', false, true],
      ['second', 'conflict', false, false],
    ] as const) {
      const result = (await client.skills('import', undefined, { files: upload(category) })) as {
        imported: string[];
        results: Array<{ category: string; outcome: string; applied: boolean; changed: boolean }>;
      };
      assert.deepEqual(result.imported, ['guide']);
      const candidate = result.results[0];
      assert.deepEqual(
        [candidate.category, candidate.outcome, candidate.applied, candidate.changed],
        [category, outcome, applied, changed]
      );
      assert.equal(kernel.skills.get('guide').definition.category, 'first');
    }
    await assert.rejects(client.skills('get', 'missing'), { status: 404, code: 'SKILL_NOT_FOUND' });
    const analysis = (body: Record<string, unknown>) => client.skills('analysis', undefined, body);
    for (const body of [
      { id: 'x' },
      { approve: false },
      { id: ' ', approve: true },
      { model: { maxOutputTokens: 0 } },
    ]) {
      await assert.rejects(analysis(body), { status: 400, code: 'INVALID_REQUEST' });
    }
    await assert.rejects(analysis({ id: 'stale', approve: false, model: { apiKey: 'test-credential' } }), (error) => {
      assert.ok(error instanceof AgentClientError);
      assert.equal(error.status, 409);
      assert.equal(error.code, 'SKILL_BATCH_CHANGED');
      assert.doesNotMatch(error.message, /test-credential/);
      return true;
    });
    await kernel.skills.update(['guide'], { enabled: true });
    const proposal = (await analysis({})) as { id: string; limit: number };
    assert.equal(proposal.limit, 1);
    await analysis({ id: proposal.id, approve: false });
    assert.equal(kernel.skills.get('guide').library.status, 'declined');
  } finally {
    await closeHttpServer(server);
    await kernel.close();
  }
});

test('技能分析区分存储失败和并发决定，失败后原提案仍可提交', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const repo = new SqliteSessionRepository(':memory:');
  const save = repo.saveImportedSkill.bind(repo);
  const saving = createGate();
  const release = createGate();
  let fail = true;
  repo.saveImportedSkill = async (row) => {
    if (row.library?.status === 'declined') {
      if (fail) {
        throw Object.assign(new Error('写入技能失败 test-credential'), { status: 403 });
      }
      saving.resolve();
      await release.promise;
    }
    await save(row);
  };
  const kernel = await createAgentKernel({ repo, models: [] });
  const app = express();
  app.use(express.json(), createSkillRouter(kernel.skills), agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  const client = new HttpAgentClient(`http://127.0.0.1:${address.port}`);
  const model = { apiKey: 'test-credential' };
  const analysis = (body: Record<string, unknown> = {}) => client.skills('analysis', undefined, { model, ...body });
  try {
    const text = '---\nname: guide\ndescription: 说明\n---\n使用规范';
    await kernel.skills.upload({ 'SKILL.md': Buffer.from(text).toString('base64') });
    await kernel.skills.update(['guide'], { enabled: true });
    const { id } = (await analysis()) as { id: string };
    await assert.rejects(analysis({ id, approve: false }), (error) => {
      assert.ok(error instanceof AgentClientError);
      assert.equal(error.status, 500);
      assert.equal(error.code, 'INTERNAL_ERROR');
      assert.doesNotMatch(error.message, /test-credential/);
      return true;
    });
    assert.ok(log.mock.callCount() > 0);
    assert.doesNotMatch(log.mock.calls.map((call) => call.arguments.join(' ')).join('\n'), /test-credential/);
    assert.equal(kernel.skills.get('guide').library.status, 'pending');
    fail = false;
    const decision = analysis({ id, approve: false });
    try {
      await Promise.race([saving.promise, decision.then(() => assert.fail('存储完成前已返回决定'))]);
      const proposal = (await analysis()) as { running: boolean };
      assert.equal(proposal.running, true);
      await assert.rejects(analysis({ id, approve: true }), { status: 409, code: 'SKILL_ANALYSIS_RUNNING' });
    } finally {
      release.resolve();
      await decision;
    }
    assert.equal(kernel.skills.get('guide').library.status, 'declined');
  } finally {
    await closeHttpServer(server);
    await kernel.close();
    await repo.close();
  }
});

test('后台技能分析失败时不在详情、列表或持久记录中回显模型凭证', async (t) => {
  const repo = new SqliteSessionRepository(':memory:');
  const kernel = await createAgentKernel({
    repo,
    models(selection) {
      throw new Error(`模型调用失败 ${selection.apiKey}`);
    },
  });
  try {
    const text = '---\nname: guide\ndescription: 说明\n---\n使用规范';
    await kernel.skills.upload({ 'SKILL.md': Buffer.from(text).toString('base64') });
    await kernel.skills.update(['guide'], { enabled: true });
    const model = { apiKey: 'test-credential' };
    const { id } = kernel.skills.proposal(model);
    await kernel.skills.decide(model, id, true);
    await t.waitFor(() => assert.equal(kernel.skills.proposal(model).running, false));
    const entry = kernel.skills.get('guide');
    assert.equal(entry.library.status, 'failed');
    assert.ok(entry.library.error);
    assert.doesNotMatch(
      JSON.stringify([entry, kernel.skills.list(), await repo.listImportedSkills()]),
      /test-credential/
    );
  } finally {
    await kernel.close();
    await repo.close();
  }
});

test('HTTP 起始端口被占用时自动递增，并返回实际监听端口', { timeout: 5000 }, async () => {
  const { createServer } = await import('node:http');
  // 占用端口须与 listenOnAvailablePort 绑定同一地址：Windows 允许 0.0.0.0 与 127.0.0.1 重复绑定同一端口。
  const occupied = createServer();
  occupied.listen(0, '0.0.0.0');
  await once(occupied, 'listening');
  const occupiedAddress = occupied.address();
  assert.ok(occupiedAddress && typeof occupiedAddress === 'object');
  const app = express();
  app.get('/ping', (_req, res) => res.json({ ok: true }));
  let listening: Awaited<ReturnType<typeof listenOnAvailablePort>> | undefined;
  try {
    listening = await listenOnAvailablePort(app, occupiedAddress.port);
    assert.ok(listening.port > occupiedAddress.port);
    const address = listening.server.address();
    assert.ok(address && typeof address === 'object');
    assert.equal(address.port, listening.port);
    const response = await fetch(`http://127.0.0.1:${listening.port}/ping`);
    assert.deepEqual(await response.json(), { ok: true });
  } finally {
    try {
      if (listening) {
        await closeHttpServer(listening.server);
      }
    } finally {
      await closeHttpServer(occupied);
    }
  }
});

test('非法端口配置明确失败，非端口占用错误不触发递增重试', async () => {
  for (const value of ['', ' ', '0', '65536', '3000.5', '0xBB8', 'invalid']) {
    assert.throws(() => readServerPort(value), /PORT 必须/);
  }
  assert.equal(readServerPort(' 3000 '), 3000);
  await assert.rejects(listenOnAvailablePort(express(), -1), { code: 'ERR_SOCKET_BAD_PORT' });
});

test('SDK 与脚本 CLI 管理模型、协议和自定义模式，返回值与错误均不回显凭证', { timeout: 25000 }, async () => {
  // 公共 API 边界回归：公共入口不得暴露内部可变原语（CatalogRegistry/ModeRegistry/ToolRouter 等），
  // 公共 createAgentKernel 返回对象上也不得携带内部引用，防止边界随重构悄悄回退。
  const publicApi = await import('#agent/index.ts');
  for (const forbidden of [
    'CatalogRegistry',
    'ModeRegistry',
    'ToolRouter',
    'BranchStateReducer',
    'CatalogSearch',
    'RemoteToolBroker',
  ]) {
    assert.equal(forbidden in publicApi, false, `公共入口不应导出内部原语 ${forbidden}`);
  }
  const dir = mkdtempSync(join(tmpdir(), 'configuration-api-'));
  const store = new ModelsStore(join(dir, 'models.json'));
  const kernel = await createAgentKernel({
    models: [],
    modeStore: new JsonModeStore(join(dir, 'modes.json')),
    builtinModes: [
      { id: 'ask', name: '问答', description: '只读', rolePrompt: '回答', toolPolicy: { readOnlyOnly: true } },
    ],
    subagents: { id: 'explore', modeId: 'ask', toolNames: [], allowDelegation: false },
  });
  const app = express();
  app.use(express.json({ limit: Infinity }));
  registerModelRoutes(app, store);
  app.use(createModeRouter(kernel.modeManager));
  // 子代理查询已迁移到 Agent 路由，需通过 options.listSubagents 传入回调
  app.use(createAgentRouter(kernel.service, undefined, { listSubagents: () => kernel.listSubagents() }));
  app.use(agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  const baseURL = `http://127.0.0.1:${address.port}`;
  const client = new HttpAgentClient(baseURL);
  const cli = async (args: string[], body?: unknown, expected = 0) => {
    const result = await runCliCommand([...args, '--server', baseURL, ...(body ? ['--body', '-'] : [])], body);
    assert.equal(result.exitCode, expected, result.stderr);
    assert.ok(!result.stdout.includes('configuration-secret') && !result.stderr.includes('configuration-secret'));
    return JSON.parse(expected === 0 ? result.stdout : result.stderr);
  };
  try {
    assert.deepEqual((await client.getModels()).models, []);
    assert.equal('defaultModel' in (await client.getHealth()).protocols.chat, false);
    assert.equal(
      (await cli(['sessions', 'create'], { id: 'cli-mode', title: 'CLI', approvalMode: 'auto_allow' })).session
        .approvalMode,
      'auto_allow'
    );
    assert.equal(
      (await cli(['sessions', 'update', 'cli-mode'], { approvalMode: null })).session.approvalMode,
      'default'
    );
    const model = await client.createModel({
      key: 'sdk',
      name: 'SDK',
      modelId: 'mock',
      protocol: 'chat',
      apiKey: 'configuration-secret',
    });
    assert.equal('apiKey' in model.entry, false);
    await client.updateModel('sdk', { name: '更新' });
    assert.equal(store.resolveCredentials('chat', 'sdk').apiKey, 'configuration-secret');
    await client.updateModel('sdk', { apiKey: null });
    await client.updateProtocol('chat', { apiKey: 'configuration-secret' });
    assert.equal(store.resolveCredentials('chat', 'sdk').apiKey, 'configuration-secret');
    await client.deleteModel('sdk');
    const mode = await client.createMode({ id: 'custom', name: '自定义', description: '工具策略', rolePrompt: '查询' });
    assert.equal(mode.source, 'custom');
    assert.equal(mode.editable, true);
    await client.updateMode('custom', { rolePrompt: '最新', toolPolicy: { denyTools: ['write'] } });
    assert.equal((await client.getMode('custom')).rolePrompt, '最新');
    assert.equal((await client.listSubagents()).subagents[0].allowDelegation, false);
    await assert.rejects(
      client.updateMode('ask', { rolePrompt: '覆盖' }),
      (error) => error instanceof AgentClientError && error.status === 403
    );
    await assert.rejects(
      client.getMode('missing'),
      (error) => error instanceof AgentClientError && error.status === 404
    );
    await client.deleteMode('custom');
    assert.equal(
      (
        await cli(['models', 'create'], {
          key: 'cli',
          name: 'CLI',
          modelId: 'mock',
          protocol: 'chat',
          apiKey: 'configuration-secret',
        })
      ).entry.key,
      'cli'
    );
    assert.equal((await cli(['models', 'update', 'cli'], { name: 'CLI 更新' })).entry.name, 'CLI 更新');
    assert.equal((await cli(['models', 'protocol-update', 'chat'], { apiKey: null })).protocols.chat.label, 'Chat');
    assert.equal((await cli(['models', 'list'])).models.length, 1);
    assert.deepEqual((await cli(['models', 'delete', 'cli'])).models, []);
    assert.equal(
      (await cli(['modes', 'create'], { id: 'cli-mode', name: 'CLI 模式', description: '测试', rolePrompt: '初始' }))
        .source,
      'custom'
    );
    await cli(['modes', 'update', 'cli-mode'], { rolePrompt: '更新' });
    assert.equal((await cli(['modes', 'get', 'cli-mode'])).rolePrompt, '更新');
    assert.equal((await cli(['subagents', 'list'])).subagents[0].id, 'explore');
    assert.equal((await cli(['modes', 'delete', 'cli-mode'])).ok, true);
    assert.equal((await cli(['modes', 'get', 'missing'], undefined, 1)).code, 'MODE_NOT_FOUND');
    assert.equal((await cli(['models', 'default'], undefined, 2)).error.includes('默认模型'), true);
    const malformed = await fetch(baseURL + '/api/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"apiKey":"configuration-secret" broken',
    });
    assert.equal(malformed.status, 400);
    assert.ok(!(await malformed.text()).includes('configuration-secret'));
    for (const method of ['POST', 'PATCH', 'DELETE']) {
      const response = await fetch(baseURL + '/api/models/default', { method });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).code, 'DEFAULT_MODEL_UNSUPPORTED');
    }
  } finally {
    await closeHttpServer(server);
    await kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP 与 SDK 接收超过旧数量和请求体额度的图片，持久化仅保留资源引用', { timeout: 8000 }, async () => {
  const { crc32 } = await import('node:zlib');
  const dir = mkdtempSync(join(tmpdir(), 'unlimited-image-input-'));
  const observed: import('#agent/protocol/types.ts').ModelRequest[] = [];
  const { repo, service } = await createServiceFixture(
    {
      protocol: 'chat',
      async *stream(request) {
        observed.push(request);
        yield { type: 'text_delta', delta: '收到图片' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 3 } };
      },
    },
    1000,
    [],
    { blobStore: new BlobStore(dir) }
  );
  const app = express();
  app.use(express.json({ limit: Infinity }));
  app.use(createAgentRouter(service));
  app.use(agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  const client = new HttpAgentClient(`http://127.0.0.1:${address.port}`);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );
  // 在 IEND 前加入合法文本块，避免生成大像素图或请求真实供应商。
  const payload = Buffer.alloc(2_400_000, 'x');
  payload.write('Comment\0');
  const chunk = Buffer.alloc(payload.length + 12);
  chunk.writeUInt32BE(payload.length);
  chunk.write('tEXt', 4);
  payload.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  const data = Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]).toString('base64');
  const attachments = Array.from({ length: 5 }, () => ({ mimeType: 'image/png', data }));
  const request = { input: '读取五张图片', attachments };
  const finished = createGate();
  const unsubscribe = service.events.on('run_finished', () => finished.resolve());
  try {
    assert.ok(Buffer.byteLength(JSON.stringify(request)) > 15 * 1024 * 1024);
    const started = await client.startRun('service-test', request);
    await finished.promise;
    assert.equal((await service.getRun(started.runId)).status, 'completed');
    assert.equal(
      observed[0].messages.flatMap((message) => message.content).filter((block) => block.type === 'image').length,
      5
    );
    const persisted = (await repo.getAllSessionMessages('service-test'))
      .flatMap((message) => message.content)
      .filter((block) => block.type === 'image');
    assert.equal(persisted.length, 5);
    assert.ok(persisted.every((image) => image.blobId && !image.data));
    const before = await repo.getActiveBranchMessages('service-test');
    await assert.rejects(
      client.startRun('service-test', {
        input: '截断的图片',
        attachments: [attachments[0], { mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
      }),
      (error) => error instanceof AgentClientError && error.code === 'INVALID_ATTACHMENTS'
    );
    assert.deepEqual(await repo.getActiveBranchMessages('service-test'), before);
    await assert.rejects(
      client.startRun('service-test', {
        input: '非法图片',
        attachments: [{ mimeType: 'image/png', data: 'invalid!!!' }],
      }),
      (error) => error instanceof AgentClientError && error.code === 'INVALID_ATTACHMENTS'
    );
  } finally {
    unsubscribe();
    await closeHttpServer(server);
    await service.close();
    await repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('公开模式 DTO 隐藏审批函数和模型凭证', async () => {
  const { ModeRegistry } = await import('#agent/governance/index.ts');
  const registry = new ModeRegistry([
    {
      id: 'public',
      name: '公开',
      description: '函数审批',
      rolePrompt: '执行',
      approvalPolicy: { mode: 'custom', resolve: () => true },
      modelOverride: {
        modelKey: 'configured',
        protocol: 'chat',
        model: 'test',
        apiKey: 'private-key-sentinel',
        baseUrl: 'https://private.example/api',
      },
    },
  ]);
  const manager = new ModeManager({ registry, assertIdle: () => {}, isInUse: () => false, onChanged: () => {} });
  const app = express();
  app.use(createModeRouter(manager));
  const { server, address } = await startHttpServer(app);
  try {
    const client = new HttpAgentClient(`http://127.0.0.1:${address.port}`);
    const result = await client.listModes();
    assert.deepEqual(
      result.modes.map((mode) => mode.id),
      ['public']
    );
    assert.deepEqual(result.modes[0].approvalPolicy, { mode: 'custom' });
    assert.deepEqual(result.modes[0].modelOverride, { modelKey: 'configured', protocol: 'chat', model: 'test' });
    assert.equal(JSON.stringify(result).includes('private-key-sentinel'), false);
    assert.equal(JSON.stringify(result).includes('private.example'), false);
    assert.equal(registry.get('public')?.approvalPolicy?.mode, 'custom');
  } finally {
    await closeHttpServer(server);
  }
});

test('轻量运行状态查询不扫描历史或组装快照，并返回审批与运行终态', { timeout: 3000 }, async () => {
  const { repo, service } = await createServiceFixture(approvalAdapter(), 2000, [approvedIncrement]);
  const requested = createGate();
  const unsubscribe = service.events.on('tool_approval_requested', () => requested.resolve());
  const app = express();
  app.use(express.json({ limit: Infinity }));
  app.use(createAgentRouter(service));
  app.use(agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  const client = new HttpAgentClient<TestState>(`http://127.0.0.1:${address.port}`);
  const getSnapshot = service.getSnapshot;
  const listSessions = repo.listSessions;
  const getRuns = repo.getRuns;
  try {
    const started = await service.startRun('service-test', { input: '等待审批' });
    await requested.promise;
    service.getSnapshot = () => {
      throw new Error('不应组装会话快照');
    };
    repo.listSessions = () => {
      throw new Error('不应扫描会话');
    };
    repo.getRuns = () => {
      throw new Error('不应扫描运行历史');
    };
    const state = await client.getRunState(started.runId);
    assert.deepEqual(Object.keys(state).sort(), ['pendingApproval', 'run']);
    assert.equal(state.run.id, started.runId);
    assert.equal(state.run.status, 'waiting_approval');
    assert.equal(state.pendingApproval?.toolCallId, 'approval-call');
    state.pendingApproval!.toolName = 'mutated';
    assert.equal((await client.getRunState(started.runId)).pendingApproval?.toolName, 'approved_increment');
    assert.equal((await client.getRun(started.runId)).id, started.runId);
    await assert.rejects(
      client.getRunState('missing'),
      (error: unknown) => error instanceof AgentClientError && error.code === 'RUN_NOT_FOUND' && error.status === 404
    );
    service.getSnapshot = getSnapshot;
    repo.listSessions = listSessions;
    repo.getRuns = getRuns;
    await client.approveTool(started.runId, 'approval-call', true);
    await started.completion;
    const finished = await client.getRunState(started.runId);
    assert.equal(finished.run.status, 'completed');
    assert.equal(finished.pendingApproval, null);
  } finally {
    service.getSnapshot = getSnapshot;
    repo.listSessions = listSessions;
    repo.getRuns = getRuns;
    unsubscribe();
    await closeHttpServer(server);
    await service.close();
    await repo.close();
  }
});

test('HTTP event and model-call queries paginate, filter and expose all-page usage totals', {
  timeout: 3000,
}, async () => {
  const { repo, service } = await createServiceFixture({
    protocol: 'chat',
    async *stream() {
      yield { type: 'text_delta', delta: 'Answer' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } };
    },
  });
  await appendFixtureTurn(repo, 1);
  await appendFixtureTurn(repo, 2);
  const app = express();
  app.use(express.json({ limit: Infinity }));
  app.use(createAgentRouter(service));
  app.use(agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  const client = new HttpAgentClient<TestState>(`http://127.0.0.1:${address.port}`);
  try {
    const firstRun = await service.startRun('service-test', { input: 'First' });
    await firstRun.completion;
    await (await service.startRun('other-session', { input: 'Other' })).completion;
    const query = { sessionId: 'service-test', runId: firstRun.runId, types: ['message_committed'], limit: 1 };
    const first = await client.queryEvents(query);
    assert.equal(first.events.length, 1);
    assert.equal(first.hasMore, true);
    const second = await client.queryEvents({ ...query, after: first.nextCursor });
    assert.equal(second.events.length, 1);
    assert.equal(second.hasMore, false);
    assert.ok(second.nextCursor > first.nextCursor);
    assert.deepEqual(
      [first.events[0], second.events[0]].map((event) => event.type === 'message_committed' && event.message.role),
      ['user', 'assistant']
    );
    const empty = await client.queryEvents({ ...query, after: second.nextCursor });
    assert.deepEqual(empty.events, []);
    assert.equal(empty.nextCursor, second.nextCursor);
    assert.equal((await client.queryEvents({ types: ['run_finished', 'run_started'] })).events.length, 4);
    const trace = await client.getTraces('service-test');
    assert.equal(trace.source, 'session_events');
    assert.ok(trace.records.length > 0);
    const jsonl = await client.getJsonlTraces('service-test');
    assert.equal(jsonl.enabled, false);
    assert.deepEqual(jsonl.lines, []);
    const traceFirst = await client.getTraces('service-test', {
      runId: firstRun.runId,
      types: ['message_committed'],
      limit: 1,
    });
    const traceSecond = await client.getTraces('service-test', {
      runId: firstRun.runId,
      types: ['message_committed'],
      limit: 1,
      after: traceFirst.nextCursor,
    });
    assert.equal(traceFirst.hasMore, true);
    assert.equal(traceSecond.hasMore, false);
    assert.ok(traceSecond.nextCursor > traceFirst.nextCursor);
    assert.ok(
      [...traceFirst.records, ...traceSecond.records].every(
        (record) => record.runId === firstRun.runId && record.source === 'session_events' && record.timestamp > 0
      )
    );
    const callsTrace = await client.getTraces('service-test', {
      runId: firstRun.runId,
      types: ['model_call_finished'],
    });
    assert.equal(callsTrace.records.length, 1);
    assert.equal(callsTrace.records[0].runId, firstRun.runId);
    for (const invalid of [{ after: -1 }, { limit: 1001 }, { types: ['bad-type'] }, { runId: ' ' }]) {
      await assert.rejects(
        client.queryEvents(invalid),
        (error: unknown) => error instanceof AgentClientError && error.status === 400
      );
    }
    assert.equal((await service.queryEvents({ runId: "' OR 1=1 --" })).events.length, 0);
    await service.compact('service-test');
    const firstCalls = await client.queryModelCalls({ sessionId: 'service-test', limit: 1 });
    assert.equal(firstCalls.calls.length, 1);
    assert.equal(firstCalls.hasMore, true);
    assert.equal(firstCalls.totalUsage.inputTokens, 20);
    const secondCalls = await client.queryModelCalls({
      sessionId: 'service-test',
      after: firstCalls.nextCursor,
      limit: 1,
    });
    assert.equal(secondCalls.calls[0].kind, 'compaction');
    assert.equal(secondCalls.hasMore, false);
    assert.equal((await client.queryModelCalls({ runId: firstRun.runId })).calls.length, 1);
    assert.equal((await client.queryModelCalls({ sessionId: 'service-test' })).calls.length, 2);
    for (const query of [{ limit: 0 }, { after: -1 }, { kind: 'unknown' }, { includeDescendants: true }]) {
      await assert.rejects(
        client.queryModelCalls(query as any),
        (error) => error instanceof AgentClientError && error.status === 400
      );
    }
  } finally {
    await closeHttpServer(server);
    await service.close();
    await repo.close();
  }
});

test('HTTP 压缩取消按 operationId 定位，旧取消请求不会中止当前压缩', { timeout: 3000 }, async () => {
  const entered = createGate();
  const { service, repo } = await createServiceFixture({
    protocol: 'chat',
    async *stream(request) {
      entered.resolve();
      await sleepWithAbort(10_000, request.signal);
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 0 } };
    },
  });
  await appendFixtureTurn(repo, 1);
  await appendFixtureTurn(repo, 2);
  const app = express();
  app.use(express.json({ limit: Infinity }));
  app.use(createAgentRouter(service));
  app.use(agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  const client = new HttpAgentClient<TestState>(`http://127.0.0.1:${address.port}`);
  try {
    const outcome = assert.rejects(
      client.compact('service-test', {}),
      (error) => error instanceof AgentClientError && error.code === 'COMPACTION_CANCELLED'
    );
    await entered.promise;
    const progress = (await client.getSession('service-test')).compactionProgress;
    assert.ok(progress?.operationId);
    await assert.rejects(
      client.cancelCompaction('service-test', 'stale-operation'),
      (error) => error instanceof AgentClientError && error.status === 404
    );
    assert.equal((await service.getSnapshot('service-test')).activeOperation, 'compact');
    await client.cancelCompaction('service-test', progress.operationId);
    await outcome;
    const snapshot = await client.getSession('service-test');
    assert.equal(snapshot.activeOperation, null);
    assert.equal(snapshot.compactionProgress, null);
    assert.equal(snapshot.session.contextSummary, null);
  } finally {
    await closeHttpServer(server);
    await service.close();
    await repo.close();
  }
});

test('HTTP 压缩请求断开连接后取消模型并释放会话', { timeout: 3000 }, async () => {
  const entered = createGate();
  const failed = createGate();
  const { service, repo } = await createServiceFixture({
    protocol: 'chat',
    async *stream(request) {
      entered.resolve();
      await sleepWithAbort(10_000, request.signal);
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 0 } };
    },
  });
  await appendFixtureTurn(repo, 1);
  await appendFixtureTurn(repo, 2);
  const unsubscribe = service.events.on('compaction_failed', () => failed.resolve());
  const app = express();
  app.use(express.json({ limit: Infinity }));
  app.use(createAgentRouter(service));
  app.use(agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  const controller = new AbortController();
  try {
    const outcome = assert.rejects(
      fetch(`http://127.0.0.1:${address.port}/api/sessions/service-test/compact`, {
        method: 'POST',
        signal: controller.signal,
      })
    );
    await entered.promise;
    controller.abort();
    await outcome;
    await failed.promise;
    assert.equal((await service.getSnapshot('service-test')).activeOperation, null);
    await service.updateSession('service-test', { title: 'Released after disconnect' });
  } finally {
    controller.abort();
    unsubscribe();
    await closeHttpServer(server);
    await service.close();
    await repo.close();
  }
});

test('状态、历史与目录查询分离，会话 SSE 只恢复本会话事实', { timeout: 8000 }, async (t) => {
  const { repo, service } = await createServiceFixture(approvalAdapter());
  await service.createSession('Other', 'other');
  const cursor = (await service.getSessionState('service-test')).eventCursor;
  await service.updateSession('other', { title: 'Changed' });
  await service.updateSession('service-test', { title: 'Current' });
  const app = express();
  app.use(express.json());
  app.use(createAgentRouter(service));
  app.use(agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  const client = new HttpAgentClient<TestState>(`http://127.0.0.1:${address.port}`);
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]);
  const stream = client.streamSessionState('service-test', signal, cursor);
  const directory = client.streamSessionDirectory(signal);
  try {
    const list = t.mock.method(repo, 'listSessions', () => {
      throw new Error('Unexpected directory query');
    });
    const all = t.mock.method(repo, 'getAllSessionMessages', () => {
      throw new Error('Unexpected history query');
    });
    const runs = t.mock.method(repo, 'getRuns', () => {
      throw new Error('Unexpected run query');
    });
    const state = await client.getSessionState('service-test');
    assert.equal(state.session.title, 'Current');
    for (const key of ['sessions', 'allMessages', 'runs']) {
      assert.equal(key in state, false);
    }
    const replay = (await stream.next()).value;
    assert.equal(replay?.type, 'agent_event');
    if (replay?.type === 'agent_event') {
      assert.equal(replay.event.sessionId, 'service-test');
    }
    assert.equal((await stream.next()).value?.type, 'connected');
    assert.equal((await stream.next()).value?.type, 'session_snapshot');
    list.mock.restore();
    all.mock.restore();
    runs.mock.restore();
    assert.equal((await client.getSessionHistory('service-test')).allMessages.length, 0);
    assert.deepEqual((await client.getSessionDirectory()).sessions, await service.listSessions());
    assert.deepEqual((await client.getSession('service-test')).sessions, await service.listSessions());
    assert.equal((await directory.next()).value?.type, 'session_directory');
    await service.updateSession('other', { title: 'Live' });
    await service.updateSession('service-test', { title: 'Live current' });
    const live = (await stream.next()).value;
    assert.equal(live?.type, 'agent_event');
    if (live?.type === 'agent_event') {
      assert.equal(live.event.sessionId, 'service-test');
    }
    const global = (await directory.next()).value;
    assert.equal(global?.type, 'agent_event');
    if (global?.type === 'agent_event') {
      assert.equal(global.event.sessionId, 'other');
    }
    const current = (await directory.next()).value;
    assert.equal(current?.type, 'agent_event');
    if (current?.type === 'agent_event') {
      assert.equal(current.event.sessionId, 'service-test');
    }
    await service.createSession('Temporary', 'directory-temp');
    const created = (await directory.next()).value;
    assert.equal(created?.type, 'agent_event');
    if (created?.type === 'agent_event') {
      assert.equal(created.event.type, 'session_created');
    }
    await service.deleteSession('directory-temp');
    const deleted = (await directory.next()).value;
    assert.equal(deleted?.type, 'agent_event');
    if (deleted?.type === 'agent_event') {
      assert.equal(deleted.event.type, 'session_deleted');
    }
    await directory.return(undefined);
    const reconnected = client.streamSessionDirectory(signal);
    try {
      const restored = (await reconnected.next()).value;
      assert.equal(restored?.type, 'session_directory');
      if (restored?.type === 'session_directory') {
        assert.deepEqual(restored.directory, await service.getSessionDirectory());
      }
    } finally {
      await reconnected.return(undefined);
    }
  } finally {
    controller.abort();
    await stream.return(undefined);
    await directory.return(undefined);
    await closeHttpServer(server);
    await service.close();
    await repo.close();
  }
});

test('HTTP clients share approval, session mutex and SSE recovery through the public service', {
  timeout: 8000,
}, async () => {
  const { repo, service } = await createServiceFixture(approvalAdapter(), 5000, [approvedIncrement]);
  const app = express();
  app.use(express.json());
  app.use(createAgentRouter(service, tmpdir()));
  app.use(agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  const client = new HttpAgentClient<TestState>(`http://127.0.0.1:${address.port}`);
  const controllers = [new AbortController(), new AbortController(), new AbortController()];
  const streams = controllers.map((controller) =>
    client.streamSession('service-test', AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]))
  );
  // 从 SSE 流中读取直到指定类型的 agent_event。注意：for await 提前 return 会关闭生成器，因此只在用例末尾使用。
  const nextEvent = async (stream: AsyncGenerator<AgentTransportFrame<TestState>>, type: string) => {
    for await (const frame of stream) {
      if (frame.type === 'agent_event' && frame.event.type === type) {
        return frame.event;
      }
    }
    throw new Error(`Missing SSE event: ${type}`);
  };
  try {
    assert.equal((await streams[0].next()).value?.type, 'connected');
    assert.equal((await streams[0].next()).value?.type, 'session_snapshot');
    assert.equal((await streams[1].next()).value?.type, 'connected');
    assert.equal((await streams[1].next()).value?.type, 'session_snapshot');
    assert.equal(
      (await client.updateSession('service-test', { approvalMode: 'always_ask' })).session.approvalMode,
      'always_ask'
    );
    assert.equal((await client.getSession('service-test')).session.approvalMode, 'always_ask');
    const started = await client.startRun('service-test', { input: 'Increment remotely' });
    // Consume frames directly: breaking for-await closes the generator, so retain it for later facts.
    let requested: import('#agent/protocol/types.ts').AgentEventEnvelope<TestState> | undefined;
    while (!requested) {
      const frame = (await streams[0].next()).value;
      if (frame?.type === 'agent_event' && frame.event.type === 'tool_approval_requested') {
        requested = frame.event;
      }
    }
    // streams[2] 此前未发起请求（SSE 生成器是惰性的），此时才首次连接，其初始 session_snapshot 应反映已挂起的审批。
    const refreshConnected = (await streams[2].next()).value;
    assert.equal(refreshConnected?.type, 'connected');
    if (refreshConnected?.type === 'connected') {
      assert.equal(refreshConnected.replayTruncated, false);
    }
    const refresh = (await streams[2].next()).value;
    assert.equal(refresh?.type, 'session_snapshot');
    if (refresh?.type === 'session_snapshot') {
      assert.equal(refresh.snapshot.activeRunId, started.runId);
      assert.equal(refresh.snapshot.pendingApproval?.toolCallId, 'approval-call');
    }
    await assert.rejects(
      client.switchBranch('service-test', null),
      (error: unknown) => error instanceof AgentClientError && error.status === 409
    );
    await assert.rejects(
      client.updateSession('service-test', { approvalMode: 'auto_allow', title: 'busy' }),
      (error: unknown) => error instanceof AgentClientError && error.status === 409
    );
    assert.equal((await client.getSession('service-test')).session.approvalMode, 'always_ask');
    const changed = await client.updateSession('service-test', { approvalMode: 'auto_allow' });
    assert.equal(changed.session.approvalMode, 'auto_allow');
    const update = await nextEvent(streams[2], 'session_updated');
    assert.ok(update.type === 'session_updated');
    assert.equal(update.session.approvalMode, 'auto_allow');
    const waiting = await client.getSession('service-test');
    assert.equal(waiting.session.approvalMode, 'auto_allow');
    assert.equal(waiting.pendingApproval?.toolCallId, 'approval-call');
    assert.equal(waiting.session.domainState.counter, 0);
    await assert.rejects(
      client.approveTool(started.runId, 'stale-id', true),
      (error: unknown) => error instanceof AgentClientError && error.status === 404
    );
    const invalid = await fetch(`http://127.0.0.1:${address.port}/api/runs/${started.runId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolCallId: 'approval-call', approved: 'false' }),
    });
    assert.equal(invalid.status, 400);
    assert.ok((await client.getSession('service-test')).pendingApproval);
    // 模拟客户端 0 断线：之后的会话创建与审批结果都不经由它的 SSE 收到，需依赖补发与快照恢复。
    controllers[0].abort();
    await streams[0].return(undefined);
    const createdSession = await client.createSession('Created during disconnect', 'missed-session', {
      approvalMode: 'read_only',
    });
    assert.equal(createdSession.session.approvalMode, 'read_only');
    const invalidMode = await fetch(`http://127.0.0.1:${address.port}/api/sessions/missed-session`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approvalMode: 'unsafe' }),
    });
    assert.equal(invalidMode.status, 400);
    assert.equal((await invalidMode.json()).code, 'INVALID_APPROVAL_MODE');
    await client.approveTool(started.runId, 'approval-call', true);
    let finishedEvent: import('#agent/protocol/types.ts').AgentEventEnvelope<TestState> | undefined;
    while (!finishedEvent) {
      const frame = (await streams[1].next()).value;
      if (frame?.type === 'agent_event' && frame.event.type === 'run_finished') {
        finishedEvent = frame.event;
      }
    }
    const recoveryController = new AbortController();
    controllers.push(recoveryController);
    // 以 tool_approval_requested 事件的 cursor 作为 Last-Event-ID 重连：应补发之后的事件，并在末尾收到权威快照
    // （activeRunId 为 null、无待审批项、counter 为 1，且包含断线期间创建的会话）。
    const recovery = client.streamSession('service-test', recoveryController.signal, requested.cursor!);
    streams.push(recovery);
    let recovered = false;
    const replayIds: string[] = [];
    while (!recovered) {
      const frame = (await recovery.next()).value;
      assert.ok(frame);
      if (frame.type === 'agent_event') {
        replayIds.push(frame.event.eventId);
      } else if (frame.type === 'connected') {
        assert.equal(frame.replayTruncated, false);
      } else {
        assert.equal(frame.snapshot.activeRunId, null);
        assert.equal(frame.snapshot.pendingApproval, null);
        assert.equal(frame.snapshot.session.domainState.counter, 1);
        assert.ok(frame.snapshot.sessions.some((session) => session.id === 'missed-session'));
        recovered = true;
      }
    }
    assert.ok(replayIds.includes(finishedEvent.eventId));
    // 远端创建的会话应通过仍在连接的 SSE 以 session_created 事件推送。
    const created = await client.createSession('Created elsewhere', 'remote-session');
    const fact = await nextEvent(streams[1], 'session_created');
    assert.equal(fact.sessionId, created.session.id);
  } finally {
    for (const controller of controllers) {
      controller.abort();
    }
    await Promise.all(streams.map((stream) => stream.return(undefined)));
    await closeHttpServer(server);
    await service.close();
    await repo.close();
  }
});

test('Script CLI starts an explicit run through HTTP and outputs machine-readable JSON', {
  timeout: 8000,
}, async () => {
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream() {
      yield { type: 'text_delta', delta: 'CLI answer' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const { repo, service } = await createServiceFixture(adapter);
  const app = express();
  app.use(express.json());
  app.use(createAgentRouter(service, tmpdir()));
  app.use(agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  try {
    const result = await runCliCommand(
      ['runs', 'start', 'service-test', '--body', '-'],
      { input: 'Hello', model: 'test-model' },
      {
        env: {
          ...process.env,
          AGENT_SERVER_URL: `http://127.0.0.1:${address.port}`,
          AGENT_MODEL_KEY: '',
          AGENT_PROTOCOL: '',
          AGENT_MODEL: '',
          AGENT_REASONING: '',
        },
        timeoutMs: 7000,
      }
    );
    assert.equal(result.exitCode, 0, result.stderr);
    const started = JSON.parse(result.stdout);
    assert.equal(started.sessionId, 'service-test');
    assert.equal(started.status, 'accepted');
    assert.ok(started.runId);
    assert.equal((await service.getRun(started.runId)).status, 'completed');
    assert.equal((await repo.getRuns('service-test')).length, 1);
    assert.equal((await repo.getRuns('service-test'))[0].status, 'completed');
    assert.ok((await service.getEventsAfter(0)).some((event) => event.type === 'run_finished'));
  } finally {
    await closeHttpServer(server);
    await service.close();
    await repo.close();
  }
});

test('Script CLI wait aborts a stalled lightweight state HTTP request at the deadline', { timeout: 5000 }, async () => {
  const app = express();
  const requested = createGate();
  const disconnected = createGate();
  app.get('/api/runs/wait-run/state', (_req, res) => {
    requested.resolve();
    res.once('close', () => disconnected.resolve());
  });
  const { server, address } = await startHttpServer(app);
  try {
    const result = await runCliCommand(
      ['runs', 'wait', 'wait-run', '--server', `http://127.0.0.1:${address.port}`, '--timeout-ms', '500'],
      undefined,
      { timeoutMs: 3000 }
    );
    assert.equal(result.exitCode, 3, result.stderr);
    await requested.promise;
    await disconnected.promise;
    assert.deepEqual(JSON.parse(result.stdout), { runId: 'wait-run', status: 'wait_timeout' });
    assert.equal(result.stderr, '');
  } finally {
    await closeHttpServer(server);
  }
});

test('CLI 等待通过轻量状态查询识别运行终态和审批，禁止读取完整快照', { timeout: 10000 }, async () => {
  for (const outcome of ['completed', 'failed', 'cancelled', 'waiting_approval'] as const) {
    const app = express();
    const paths: string[] = [];
    const run = {
      id: 'wait-run',
      sessionId: 'wait-session',
      status: outcome === 'waiting_approval' ? 'running' : outcome,
    };
    const approval =
      outcome === 'waiting_approval'
        ? { runId: 'wait-run', toolCallId: 'approval', toolName: 'write', input: {} }
        : null;
    app.use((req, _res, next) => {
      paths.push(req.path);
      next();
    });
    app.get('/api/runs/wait-run/state', (req, res) => {
      if (outcome === 'completed' && paths.length === 2) {
        req.socket.destroy();
        return;
      }
      res.json(
        paths.length === 1
          ? { run: { ...run, status: 'running' }, pendingApproval: null }
          : { run, pendingApproval: approval }
      );
    });
    const { server, address } = await startHttpServer(app);
    try {
      const result = await runCliCommand(
        ['runs', 'wait', 'wait-run', '--server', `http://127.0.0.1:${address.port}`, '--timeout-ms', '2000'],
        undefined,
        { timeoutMs: 3000 }
      );
      assert.equal(
        result.exitCode,
        outcome === 'completed' ? 0 : outcome === 'waiting_approval' ? 3 : 1,
        result.stderr
      );
      assert.deepEqual(
        JSON.parse(result.stdout),
        approval ? { runId: 'wait-run', status: 'waiting_approval', approval } : run
      );
      assert.deepEqual(
        paths,
        Array.from({ length: outcome === 'completed' ? 3 : 2 }, () => '/api/runs/wait-run/state')
      );
      assert.equal(result.stderr, '');
    } finally {
      await closeHttpServer(server);
    }
  }
});

test('CLI 等待遇到进程退出留下的运行时直接报告中断，不再轮询到超时', { timeout: 5000 }, async () => {
  const app = express();
  let queries = 0;
  app.get('/api/runs/left-open/state', (_req, res) => {
    queries++;
    res.json({
      run: {
        id: 'left-open',
        sessionId: 'owned',
        status: 'failed',
        error: { code: 'RUN_INTERRUPTED', message: '进程退出时运行尚未收尾，已中断', retryable: true },
      },
      pendingApproval: null,
    });
  });
  const { server, address } = await startHttpServer(app);
  try {
    const result = await runCliCommand(
      ['runs', 'wait', 'left-open', '--server', `http://127.0.0.1:${address.port}`, '--timeout-ms', '2000'],
      undefined,
      { timeoutMs: 3000 }
    );
    assert.equal(result.exitCode, 1, result.stderr);
    assert.equal(queries, 1);
    assert.deepEqual(JSON.parse(result.stdout), {
      runId: 'left-open',
      status: 'interrupted',
      error: { code: 'RUN_INTERRUPTED', message: '进程退出时运行尚未收尾，已中断', retryable: true },
    });
    assert.equal(result.stderr, '');
  } finally {
    await closeHttpServer(server);
  }
});

test('Script CLI wait rejects timer overflow and treats zero as an immediate timeout without HTTP', {
  timeout: 5000,
}, async () => {
  for (const timeout of ['2147483648', '0']) {
    const result = await runCliCommand(
      ['runs', 'wait', 'wait-run', '--server', 'http://127.0.0.1:1', '--timeout-ms', timeout],
      undefined,
      { timeoutMs: 2000 }
    );
    assert.equal(result.exitCode, timeout === '0' ? 3 : 2, result.stderr);
    if (timeout === '0') {
      assert.deepEqual(JSON.parse(result.stdout), { runId: 'wait-run', status: 'wait_timeout' });
      assert.equal(result.stderr, '');
    } else {
      assert.match(JSON.parse(result.stderr).error, /2147483647/);
      assert.equal(result.stdout, '');
    }
  }
});

test('HTTP maps transport-independent model selection failures to client errors', async () => {
  const { createMemoryModelResolver } = await import('#agent/model/resolve-target.ts');
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('model-selection', { counter: 0 });
  const service = new AgentService({
    repo,
    createInitialState: () => ({ counter: 0 }),
    resolveModel: createMemoryModelResolver([]),
    runtime: { tools: [], buildSystemPrompts: () => [] },
  });
  const app = express();
  app.use(express.json());
  app.use(createAgentRouter(service, undefined, { includeErrorHandler: true }));
  const { server, address } = await startHttpServer(app);
  try {
    const client = new HttpAgentClient(`http://127.0.0.1:${address.port}`);
    await assert.rejects(
      client.startRun('model-selection', { input: 'Run' }),
      (error: unknown) => error instanceof AgentClientError && error.status === 400 && error.code === 'MODEL_REQUIRED'
    );
    assert.equal((await repo.getRuns('model-selection')).length, 0);
  } finally {
    await closeHttpServer(server);
    await service.close();
    await repo.close();
  }
});

test('Model HTTP updates return only public catalog entries', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'public-model-api-'));
  const store = new ModelsStore(join(directory, 'models.json'));
  const { config } = store.upsertModel({
    key: 'test-model',
    name: '测试模型',
    modelId: 'test',
    protocol: 'chat',
  });
  config.models[0].apiKey = 'test-private-model-key';
  config.models[0].maxOutputTokens = 12000;
  store.write(config);
  const app = express();
  app.use(express.json());
  registerModelRoutes(app, store);
  app.use(agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/models/${config.models[0].key}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Updated public name' }),
    });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.entry.name, 'Updated public name');
    assert.equal(data.entry.maxOutputTokens, 12000);
    assert.equal('apiKey' in data.entry, false);
    assert.equal(JSON.stringify(data).includes('test-private-model-key'), false);
    const updateOutput = (maxOutputTokens: unknown) =>
      fetch(`http://127.0.0.1:${address.port}/api/models/${config.models[0].key}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxOutputTokens }),
      });
    for (const invalid of [0, -1, 1.5, '1000', Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal((await updateOutput(invalid)).status, 400);
    }
    assert.equal((await updateOutput(8000)).status, 200);
    assert.equal(store.getModel(config.models[0].key)?.maxOutputTokens, 8000);
    assert.equal((await updateOutput(null)).status, 200);
    assert.equal(store.getModel(config.models[0].key)?.maxOutputTokens, undefined);
  } finally {
    await closeHttpServer(server);
    rmSync(directory, { recursive: true, force: true });
  }
});

test('HTTP /runs forwards host-supplied passthrough model settings without leaking apiKey', async () => {
  const { createPassthroughModelResolver } = await import('#agent/model/resolve-target.ts');
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('host-passthrough', { counter: 0 });

  let observedSelection: Record<string, unknown> | undefined;
  const passthrough = createPassthroughModelResolver();
  const mockAdapter: ModelAdapter = {
    protocol: 'chat',
    async *stream() {
      yield { type: 'text_delta', delta: 'Host passthrough ok' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } };
    },
  };

  const service = new AgentService({
    repo,
    createInitialState: () => ({ counter: 0 }),
    resolveModel: (selection) => {
      observedSelection = selection as unknown as Record<string, unknown>;
      const resolved = passthrough(selection);
      return { ...resolved, adapter: mockAdapter };
    },
    runtime: { tools: [], buildSystemPrompts: () => [] },
  });

  const app = express();
  app.use(express.json());
  app.use(createAgentRouter(service, undefined, { includeErrorHandler: true }));
  const { server, address } = await startHttpServer(app);
  try {
    const resp = await fetch(`http://127.0.0.1:${address.port}/api/sessions/host-passthrough/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input: 'Ping',
        protocol: 'chat',
        model: 'gpt-4o-mini',
        baseUrl: 'http://127.0.0.1:9996',
        apiKey: 'sk-host-only-secret',
        reasoningEffort: 'low',
        contextWindow: 128000,
      }),
    });
    assert.equal(resp.status, 202);
    const startedText = await resp.text();
    assert.equal(startedText.includes('sk-host-only-secret'), false);
    assert.equal(observedSelection?.apiKey, 'sk-host-only-secret');
    assert.equal(observedSelection?.baseUrl, 'http://127.0.0.1:9996');
    assert.equal(observedSelection?.contextWindow, 128000);

    // Wait for run completion
    for (let i = 0; i < 40; i++) {
      if ((await repo.getRuns('host-passthrough'))[0]?.status === 'completed') {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal((await repo.getRuns('host-passthrough'))[0]?.status, 'completed');
    const snapJson = JSON.stringify(await service.getSnapshot('host-passthrough'));
    const eventsJson = JSON.stringify(await service.getEventsAfter(0));
    assert.equal(snapJson.includes('sk-host-only-secret'), false);
    assert.equal(eventsJson.includes('sk-host-only-secret'), false);
  } finally {
    await closeHttpServer(server);
    await service.close();
    await repo.close();
  }
});

test('会话 SSE 按订阅范围补发，慢连接积压时只关闭自己', { timeout: 8000 }, async (t) => {
  const { createEventsRouter } = await import('#server/routes/events.ts');
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream() {
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const { repo, service } = await createServiceFixture(adapter);
  const router = createEventsRouter(service, { slowClientTimeoutMs: 0, maxPendingBytes: 16 * 1024 });
  const layer = router.stack.find((entry) => entry.route?.path === '/api/sessions/:id/events');
  const handler = layer?.route?.stack[0]?.handle;
  assert.ok(handler);
  const connections: ReturnType<typeof createFakeSseResponse>[] = [];
  async function connect(id: string, cursor?: number, blocked = false) {
    const response = createFakeSseResponse();
    response.blocked = blocked;
    connections.push(response);
    await handler!(
      { params: { id }, query: {}, get: () => cursor?.toString() } as never,
      response as never,
      (error: unknown) => {
        throw error;
      }
    );
    return response;
  }

  try {
    const cursor = (await service.getSnapshot('service-test')).eventCursor;
    for (let i = 0; i < 1000; i++) {
      await repo.appendSessionEvent('service-test', {
        type: 'run_started',
        sessionId: 'service-test',
        runId: String(i),
        timestamp: i,
      });
    }
    const watched = await service.createSession('当前会话', 'watched');
    const other = await service.createSession('侧边栏更新', 'other');
    // 挂起快照读取，确保在游标与补发查询之间产生的事实不会遗漏或重复。
    const captured = createGate();
    const resume = createGate();
    const original = service.getSnapshot.bind(service);
    t.mock.method(
      service,
      'getSnapshot',
      async (id: string) => {
        const snapshot = await original(id);
        captured.resolve();
        await resume.promise;
        return snapshot;
      },
      { times: 1 }
    );
    const connecting = connect(other.id, cursor);
    await captured.promise;
    await service.switchBranch(other.id, null);
    resume.resolve();
    const concurrent = await connecting;
    const facts = concurrent.frames.filter((frame) => frame.event === 'agent_event');
    assert.deepEqual(
      facts.map((frame) => frame.data.sessionId),
      [watched.id, other.id, other.id]
    );
    assert.equal(concurrent.frames[4]?.event, 'agent_event');
    concurrent.destroy();
    const healthy = await connect(watched.id, cursor);
    assert.deepEqual(
      healthy.frames.map((frame) => frame.event),
      ['agent_event', 'agent_event', 'connected', 'session_snapshot']
    );
    assert.deepEqual(
      healthy.frames.slice(0, 2).map((frame) => frame.data.sessionId),
      [watched.id, other.id]
    );
    assert.equal(healthy.frames[2].data.replayTruncated, false);

    // 初始补发途中暂时堵塞。恢复后先交付剩余补发和快照，再交付这期间发生的实时事件。
    const temporary = await connect(watched.id, cursor, true);
    await service.updateSession(watched.id, { title: '新的标题' });
    assert.equal(temporary.frames.length, 1);
    temporary.blocked = false;
    temporary.emit('drain');
    assert.deepEqual(
      temporary.frames.map((frame) => frame.event),
      ['agent_event', 'agent_event', 'connected', 'session_snapshot', 'agent_event']
    );
    assert.equal(temporary.frames[3].data.session?.title, '当前会话');
    assert.equal(temporary.frames[4].data.session?.title, '新的标题');

    const subscribe = service.events.onAny;
    const unsubscribed = t.mock.fn();
    t.mock.method(
      service.events,
      'onAny',
      (listener: Parameters<typeof subscribe>[0]) => {
        const off = subscribe(listener);
        return () => {
          off();
          unsubscribed();
        };
      },
      { times: 1 }
    );
    const slow = await connect(watched.id, undefined, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(slow.destroyed, true);
    assert.equal(unsubscribed.mock.callCount(), 1);
    await service.createSession('慢连接之后', 'after-slow');
    assert.equal(healthy.frames.at(-1)?.data.sessionId, 'after-slow');
    const reconnected = await connect(watched.id);
    assert.equal(reconnected.frames.at(-1)?.data.session?.title, '新的标题');

    await repo.appendMessage({
      id: 'large-history',
      role: 'user',
      sessionId: watched.id,
      createdAt: Date.now(),
      content: [{ type: 'text', text: 'a'.repeat(300_000) }],
    });
    healthy.blocked = true;
    await service.switchBranch(watched.id, 'large-history');
    assert.equal(healthy.destroyed, false);
    healthy.blocked = false;
    healthy.emit('drain');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(healthy.frames.at(-1)?.event, 'session_snapshot');
    assert.ok(Buffer.byteLength(JSON.stringify(healthy.frames.at(-1)?.data)) > 256 * 1024);

    const overflowing = await connect(watched.id, undefined, true);
    await service.updateSession(watched.id, { title: 'x'.repeat(16 * 1024) });
    assert.equal(overflowing.destroyed, true);
    assert.equal(healthy.destroyed, false);

    const beforeBurst = (await service.getSnapshot(watched.id)).eventCursor;
    for (let i = 0; i < 1001; i++) {
      await repo.appendSessionEvent(other.id, { type: 'session_updated', sessionId: other.id, session: other });
    }
    const limited = await connect(watched.id, beforeBurst);
    const cursors = limited.frames.filter((frame) => frame.event === 'agent_event').map((frame) => frame.data.cursor!);
    assert.equal(cursors.length, 1000);
    assert.deepEqual(
      cursors,
      Array.from({ length: 1000 }, (_, i) => beforeBurst + i + 1)
    );
    assert.equal(limited.frames.at(-2)?.data.replayTruncated, true);
    assert.equal(limited.frames.at(-1)?.event, 'session_snapshot');
  } finally {
    for (const response of connections) {
      response.destroy();
    }
    await service.close();
    await repo.close();
  }
});

function createFakeSseResponse() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const frames: Array<{
    event: string;
    data: { sessionId?: string; cursor?: number; replayTruncated?: boolean; session?: { id: string; title: string } };
  }> = [];
  const response = {
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    blocked: false,
    frames,
    setHeader() {},
    flushHeaders() {
      response.headersSent = true;
    },
    on(name: string, listener: (...args: unknown[]) => void) {
      listeners.set(name, [...(listeners.get(name) ?? []), listener]);
      return response;
    },
    once(name: string, listener: (...args: unknown[]) => void) {
      return response.on(name, listener);
    },
    off(name: string, listener: (...args: unknown[]) => void) {
      listeners.set(
        name,
        (listeners.get(name) ?? []).filter((item) => item !== listener)
      );
      return response;
    },
    emit(name: string) {
      for (const listener of listeners.get(name) ?? []) {
        listener();
      }
    },
    write(chunk: string) {
      const event = /event: (\S+)/.exec(chunk)?.[1];
      const data = /data: (.*)/.exec(chunk)?.[1];
      if (event && data) {
        frames.push({ event, data: JSON.parse(data) });
      }
      return !response.blocked;
    },
    destroy() {
      response.destroyed = true;
      response.emit('close');
    },
  };
  return response;
}

test('HTTP 监听地址、请求体上限与可选 API 鉴权中间件校验', { timeout: 5000 }, async () => {
  const { createApiTokenAuthMiddleware } = await import('#server/auth-middleware.ts');
  const { createToolHostRouter } = await import('#server/tool-host-routes.ts');

  assert.equal(readServerHost(undefined), '127.0.0.1');
  assert.equal(readServerHost(' 0.0.0.0 '), '0.0.0.0');
  assert.throws(() => readServerHost('   '), /HOST 必须/);
  assert.throws(() => readServerHost('127.0.0.1 8080'), /HOST 必须/);
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);

  assert.equal(readJsonBodyLimit(undefined), Infinity);
  assert.equal(readJsonBodyLimit('unlimited'), Infinity);
  assert.equal(readJsonBodyLimit('Infinity'), Infinity);
  assert.equal(readJsonBodyLimit('1048576'), 1_048_576);
  assert.equal(readJsonBodyLimit('20mb'), '20mb');
  for (const invalid of ['', ' ', '0', '-10', '0mb', 'abc']) {
    assert.throws(() => readJsonBodyLimit(invalid), /AGENT_JSON_BODY_LIMIT/);
  }

  const kernel = await createAgentKernel({ models: [], remoteTools: true });
  const app = express();
  app.use(createApiTokenAuthMiddleware('top-secret-api-token'));
  app.use(express.json({ limit: readJsonBodyLimit('1kb') }));
  app.get('/api/health', (_req, res) => res.json({ ok: true }));
  app.use(createAgentRouter(kernel.service));
  app.use(createToolHostRouter(kernel.remoteTools));
  app.use(agentErrorHandler);

  const listening = await listenOnAvailablePort(app, 38_000, '127.0.0.1');
  const baseURL = `http://127.0.0.1:${listening.port}`;
  const anonymousClient = new HttpAgentClient(baseURL);
  const wrongTokenClient = new HttpAgentClient(baseURL, undefined, { apiToken: 'wrong-token' });
  const authorizedClient = new HttpAgentClient(baseURL, undefined, { apiToken: 'top-secret-api-token' });
  const streamController = new AbortController();
  const hostController = new AbortController();

  try {
    assert.equal(listening.host, '127.0.0.1');
    const health = await fetch(`${baseURL}/api/health`);
    assert.equal(health.status, 200);

    await assert.rejects(
      anonymousClient.listSessions(),
      (error) => error instanceof AgentClientError && error.status === 401 && error.code === 'UNAUTHORIZED'
    );
    await assert.rejects(
      wrongTokenClient.listSessions(),
      (error) => error instanceof AgentClientError && error.status === 401 && error.code === 'UNAUTHORIZED'
    );
    await assert.rejects(
      anonymousClient.registerToolHost({
        hostId: 'unauth-host',
        registrationKey: 'a'.repeat(64),
        tools: [
          {
            name: 'ping',
            description: 'ping',
            inputSchema: { type: 'object', properties: {} },
            readOnly: true,
            requiresApproval: false,
          },
        ],
      }),
      (error) => error instanceof AgentClientError && error.status === 401 && error.code === 'UNAUTHORIZED'
    );

    const created = await authorizedClient.createSession('鉴权会话', 'auth-session');
    assert.equal(created.session.id, 'auth-session');

    // 验证 SSE 订阅同样携带 API token 并可正常建连
    const sse = authorizedClient.streamSession('auth-session', streamController.signal);
    const firstFrame = await sse.next();
    assert.equal(firstFrame.value?.type, 'connected');
    streamController.abort();
    await sse.return(undefined);

    // 注册工具宿主受 API token 保护，但注册成功后其专属事件流仍使用宿主独立 Bearer token
    const registered = await authorizedClient.registerToolHost({
      hostId: 'auth-host',
      registrationKey: 'b'.repeat(64),
      tools: [
        {
          name: 'auth_ping',
          description: 'ping',
          inputSchema: { type: 'object', properties: {} },
          readOnly: true,
          requiresApproval: false,
        },
      ],
    });
    const hostStream = anonymousClient.streamToolHost(registered.hostId, registered.token, hostController.signal);
    const hostFirst = await hostStream.next();
    assert.equal(hostFirst.value?.type, 'host_snapshot');
    hostController.abort();
    await hostStream.return(undefined);
    await anonymousClient.unregisterToolHost(registered.hostId, registered.token);

    // 验证收紧后的 JSON 请求体上限生效（超过 1kb 被拒绝）
    const oversizedRes = await fetch(`${baseURL}/api/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer top-secret-api-token',
      },
      body: JSON.stringify({ title: 'x'.repeat(2048) }),
    });
    assert.equal(oversizedRes.status, 413);
  } finally {
    streamController.abort();
    hostController.abort();
    await closeHttpServer(listening.server);
    await kernel.close();
  }
});
