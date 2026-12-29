import assert from 'node:assert/strict';
import test from 'node:test';
import { ModelSelectionError } from '#agent/model/resolve-target.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import type { ModelRequest, ModelStreamEvent } from '#agent/protocol/types.ts';

test('@guardrail 旧协议名配置读取时升级且不回写文件', async () => {
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { loadModelsConfigFile } = await import('#agent/storage/json/models-file.ts');
  const dir = mkdtempSync(join(tmpdir(), 'legacy-protocol-config-'));
  const filePath = join(dir, 'models.json');
  try {
    writeFileSync(
      filePath,
      JSON.stringify({
        protocols: {
          'anthropic-messages': { label: 'Messages', endpointHint: '/v1/messages', apiKey: 'legacy-key' },
          'openai-chat': { label: 'Chat', endpointHint: '/v1/chat/completions' },
          'openai-responses': { label: 'Responses', endpointHint: '/v1/responses' },
          'google-gemini': { label: 'Gemini', endpointHint: '/v1beta/models' },
        },
        models: [
          {
            key: 'legacy',
            name: 'Legacy',
            modelId: 'legacy-model',
            protocol: 'openai-responses',
            thinkingLevels: ['off'],
            defaultThinkingLevel: 'off',
          },
        ],
      })
    );
    const config = loadModelsConfigFile(filePath);
    assert.deepEqual(Object.keys(config.protocols).sort(), ['chat', 'gemini', 'messages', 'responses']);
    assert.equal(config.protocols.messages.apiKey, 'legacy-key');
    assert.equal(config.protocols.gemini.label, 'Gemini');
    assert.equal(config.models[0]?.protocol, 'responses');
    assert.equal(readFileSync(filePath, 'utf8').includes('openai-chat'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('@guardrail 模型请求仅由底座重试，余额耗尽只请求一次且账目与请求次数一致', async (t) => {
  const { createRuntimeFixture } = await import('#tests/agent-fixtures.ts');
  const { createModelAdapter } = await import('#agent/model/registry.ts');
  const { PROTOCOL_FAMILIES } = await import('#agent/protocol/types.ts');
  let requests = 0;
  let status = 429;
  let code = 'insufficient_quota';
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return new Response(JSON.stringify({ error: { type: code, code, message: code } }), {
      status,
      headers: { 'content-type': 'application/json', 'retry-after': '0.001' },
    });
  });
  for (const protocol of PROTOCOL_FAMILIES) {
    const adapter = createModelAdapter(protocol, { apiKey: 'test', baseURL: 'https://model.example.test' });
    for (const quota of [true, false]) {
      requests = 0;
      status = quota ? 429 : 503;
      code = quota ? 'insufficient_quota' : 'service_unavailable';
      const { repo, runtime, sessionId } = await createRuntimeFixture({
        adapter,
        maxModelRetries: 1,
        sleepFn: async () => {},
      });
      try {
        const run = await runtime.run({ sessionId, userInput: 'request' });
        assert.equal(run.status, 'failed');
        const expected = quota ? 1 : 2;
        assert.equal(requests, expected, `${adapter.protocol}: ${code}`);
        assert.equal(
          (await repo.getSessionEvents(sessionId)).filter((event) => event.type === 'model_call_finished').length,
          expected
        );
        assert.match((await repo.getRun(run.runId))!.error!.message, new RegExp(code));
      } finally {
        await repo.close();
      }
    }
  }
});

test('适配器缺少密钥或 SDK 包装了证书错误时不重发', async (t) => {
  const { createRuntimeFixture } = await import('#tests/agent-fixtures.ts');
  const { createModelAdapter } = await import('#agent/model/registry.ts');
  const { PROTOCOL_FAMILIES } = await import('#agent/protocol/types.ts');
  const certificate = Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' });
  const transport = createModelAdapter('messages', { apiKey: 'test' });
  Object.assign(transport, {
    client: {
      messages: {
        async create() {
          throw new Error('Connection error', { cause: new TypeError('fetch failed', { cause: certificate }) });
        },
      },
    },
  });
  for (const adapter of [...PROTOCOL_FAMILIES.map((protocol) => createModelAdapter(protocol)), transport]) {
    const { repo, runtime, sessionId } = await createRuntimeFixture({ adapter, sleepFn: async () => {} });
    t.after(() => repo.close());
    const result = await runtime.run({ sessionId, userInput: '请求' });
    const error = (await repo.getRun(result.runId))?.error;
    assert.equal(error?.reason, adapter === transport ? 'certificate_error' : 'client_error');
    assert.equal(error?.retryable, false);
    assert.equal((await repo.queryModelCalls({ sessionId })).calls.length, 1);
  }
});

test('Responses 流内失败保留重试指示，明确的内容过滤不当作断流重试', async () => {
  const { ResponsesAdapter } = await import('#agent/model/adapters/responses-adapter.ts');
  const request: ModelRequest = { model: 'test', messages: [], systemPrompts: [], tools: [] };
  const denied = { message: '拒绝请求', code: 'blocked', retryable: false };
  const busy = { code: 'busy', message: '服务繁忙', status: 503, retryAfterMs: 5000 };
  for (const [terminal, expected] of [
    [{ type: 'response.failed', response: { error: denied } }, denied],
    [
      { type: 'error', ...busy },
      { ...busy, retryable: true },
    ],
    [
      { type: 'response.incomplete', response: { incomplete_details: { reason: 'content_filter' } } },
      { code: 'content_filter', retryable: false },
    ],
  ] as const) {
    const adapter = new ResponsesAdapter({ apiKey: 'test' });
    Object.assign(adapter, {
      client: {
        responses: {
          async *create() {
            yield terminal;
          },
        },
      },
    });
    const events: ModelStreamEvent[] = [];
    for await (const event of adapter.stream(request)) {
      events.push(event);
    }
    const last = events.at(-1);
    assert.ok(last?.type === 'error');
    assert.partialDeepStrictEqual(last.error, expected);
  }
});

test('Chat 和 Gemini 明确拦截内容时不重试、不提交空回复，并保留用量', async (t) => {
  const { createRuntimeFixture } = await import('#tests/agent-fixtures.ts');
  const { ChatAdapter } = await import('#agent/model/adapters/chat-adapter.ts');
  const { GeminiAdapter } = await import('#agent/model/adapters/gemini-adapter.ts');
  const chat = new ChatAdapter({ apiKey: 'test' });
  Object.assign(chat, {
    client: {
      chat: {
        completions: {
          async *create() {
            yield { choices: [{ finish_reason: 'content_filter', delta: {} }], usage: { prompt_tokens: 7 } };
          },
        },
      },
    },
  });
  const gemini = [{ promptFeedback: { blockReason: 'SAFETY' } }, { candidates: [{ finishReason: 'SAFETY' }] }].map(
    (chunk) =>
      Object.assign(new GeminiAdapter({ apiKey: 'test' }), {
        ai: {
          models: {
            async *generateContentStream() {
              yield { ...chunk, usageMetadata: { promptTokenCount: 7 } };
            },
          },
        },
      })
  );
  for (const adapter of [chat, ...gemini]) {
    const { repo, runtime, sessionId } = await createRuntimeFixture({ adapter, sleepFn: async () => {} });
    t.after(() => repo.close());
    const result = await runtime.run({ sessionId, userInput: '请求' });
    assert.equal(result.status, 'failed');
    assert.equal((await repo.getRun(result.runId))?.error?.retryable, false);
    const { calls } = await repo.queryModelCalls({ sessionId });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.usage?.inputTokens, 7);
    assert.equal((await repo.getActiveBranchMessages(sessionId)).at(-1)?.role, 'user');
  }
});

test('Messages honors an explicit output limit and rejects incompatible thinking budgets', async () => {
  const { MessagesAdapter } = await import('#agent/model/adapters/messages-adapter.ts');
  const adapter = new MessagesAdapter({ apiKey: 'test' });
  let captured = 0;
  Object.assign(adapter, {
    client: {
      messages: {
        async *create(params: { max_tokens: number }) {
          captured = params.max_tokens;
          yield { type: 'message_stop' };
        },
      },
    },
  });
  const request: ModelRequest = {
    model: 'claude-test',
    tools: [],
    messages: [],
    systemPrompts: [],
    maxTokens: 3000,
    reasoningEffort: 'low',
  };
  for await (const _event of adapter.stream(request)) {
    /* 消费测试流。 */
  }
  assert.equal(captured, 3000);
  await assert.rejects(async () => {
    for await (const _event of adapter.stream({ ...request, maxTokens: 2048 })) {
      /* 消费测试流。 */
    }
  }, /must exceed thinking budget/);
});

test('@guardrail Cross-protocol adapters convert history, normalize Base URLs, and expose the protocol registry', async () => {
  const { ChatAdapter } = await import('#agent/model/adapters/chat-adapter.ts');
  const { GeminiAdapter } = await import('#agent/model/adapters/gemini-adapter.ts');
  const { normalizeGeminiBaseURL, normalizeChatResponsesBaseURL } = await import('#agent/model/url-utils.ts');
  const { ResponsesAdapter } = await import('#agent/model/adapters/responses-adapter.ts');
  const { createModelAdapter } = await import('#agent/model/registry.ts');
  const { isSupportedProtocol } = await import('#agent/storage/json/models-file.ts');
  const { PROTOCOL_FAMILIES } = await import('#agent/protocol/types.ts');

  assert.equal(normalizeChatResponsesBaseURL('http://localhost:9996'), 'http://localhost:9996/v1');
  assert.equal(normalizeChatResponsesBaseURL('https://api.openai.com/v1/'), 'https://api.openai.com/v1');
  assert.equal(normalizeGeminiBaseURL('https://proxy.example.com/v1/'), 'https://proxy.example.com');
  assert.equal(normalizeGeminiBaseURL('https://proxy.example.com/v1beta'), 'https://proxy.example.com');
  assert.equal(isSupportedProtocol('chat'), true);
  assert.equal(isSupportedProtocol('responses'), true);
  assert.equal(isSupportedProtocol('unknown-proto'), false);

  assert.deepEqual([...PROTOCOL_FAMILIES].sort(), ['chat', 'gemini', 'messages', 'responses']);
  for (const protocol of PROTOCOL_FAMILIES) {
    assert.equal(createModelAdapter(protocol).protocol, protocol);
  }

  const chatAdapter = new ChatAdapter({ apiKey: 'test' });
  const responsesAdapter = new ResponsesAdapter({ apiKey: 'test' });

  const mixedHistory = [
    {
      id: 'u1',
      parentId: null,
      sessionId: 's4',
      role: 'user' as const,
      content: [{ type: 'text' as const, text: 'Calculate 1+1' }],
      createdAt: 1,
    },
    {
      id: 'a1',
      parentId: 'u1',
      sessionId: 's4',
      role: 'assistant' as const,
      protocol: 'messages' as const,
      content: [
        {
          type: 'thinking' as const,
          thinking: 'messagesAdapter internal thought',
          opaque: { protocol: 'messages' as const, signature: 'messages_sig' },
        },
        {
          type: 'tool_call' as const,
          id: 'toolu_01',
          name: 'calc',
          input: { expr: '1+1' },
        },
      ],
      createdAt: 2,
    },
    {
      id: 't1',
      parentId: 'a1',
      sessionId: 's4',
      role: 'tool' as const,
      content: [
        {
          type: 'tool_result' as const,
          toolCallId: 'toolu_01',
          toolName: 'calc',
          content: [{ type: 'text' as const, text: '2' }],
          isError: false,
        },
      ],
      createdAt: 3,
    },
    {
      id: 'a2',
      parentId: 't1',
      sessionId: 's4',
      role: 'assistant' as const,
      protocol: 'responses' as const,
      content: [
        {
          type: 'thinking' as const,
          thinking: 'responses reasoning summary',
          opaque: {
            protocol: 'responses' as const,
            itemId: 'rs_123',
            encryptedContent: 'enc_blob',
          },
        },
        { type: 'text' as const, text: 'The result is 2.' },
      ],
      createdAt: 4,
    },
  ];

  const chatMsgs = chatAdapter.toChatMessages([{ text: 'System rule' }], mixedHistory);
  assert.equal(chatMsgs[0]?.role, 'system');
  assert.equal(chatMsgs[1]?.role, 'user');
  assert.equal(chatMsgs[2]?.role, 'assistant');
  assert.equal(chatMsgs[3]?.role, 'tool');
  assert.equal(chatMsgs[4]?.role, 'assistant');

  const respItems = responsesAdapter.toResponsesInput(mixedHistory);
  // Messages thinking omitted, tool_call -> function_call, tool_result -> function_call_output,
  // Responses encrypted reasoning preserved!
  assert.equal(respItems[0]?.type, undefined); // EasyInputMessage user
  assert.equal(respItems[1]?.type, 'function_call');
  assert.equal(respItems[2]?.type, 'function_call_output');
  assert.equal(respItems[3]?.type, 'reasoning');
  if (respItems[3]?.type === 'reasoning') {
    assert.equal(respItems[3].encrypted_content, 'enc_blob');
    assert.equal(respItems[3].id, 'rs_123');
  }
  assert.equal(respItems[4]?.type, undefined); // EasyInputMessage assistant
  const gemini = new GeminiAdapter({ apiKey: 'test' });
  for (const model of ['gemini-3-flash-preview', 'gemini-4-flash', 'gemini-2.5-flash']) {
    const parts = gemini.toGeminiContents(mixedHistory, model).flatMap((content) => content.parts ?? []);
    const call = parts.find((part) => part.functionCall);
    assert.ok(call?.functionCall);
    assert.equal(call.thoughtSignature, model === 'gemini-2.5-flash' ? undefined : 'skip_thought_signature_validator');
  }
});

test('resolveModelTarget rejects unsupported thinking levels and public config hides URL credentials', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { ModelsStore } = await import('#agent/model/models-store.ts');
  const { resolveModelTarget } = await import('#agent/model/resolve-target.ts');
  const dir = mkdtempSync(join(tmpdir(), 'resolve-target-'));
  try {
    const store = new ModelsStore(join(dir, 'models.json'));
    store.ensureExists();
    const cfg = store.read();
    cfg.protocols.chat.apiKey = 'test-key';
    store.write(cfg);
    const { entry } = store.upsertModel({
      name: 'Plain chat model',
      modelId: 'plain-chat',
      protocol: 'chat',
      thinkingLevels: ['off'],
      defaultThinkingLevel: 'off',
      baseUrl: 'https://user:secret@gw.example.com/v1',
    });
    assert.throws(
      () => resolveModelTarget(store, { modelKey: entry.key, reasoningEffort: 'high' }),
      (err: unknown) => err instanceof ModelSelectionError && err.code === 'THINKING_LEVEL_NOT_SUPPORTED'
    );
    assert.equal(resolveModelTarget(store, { modelKey: entry.key, reasoningEffort: 'off' }).reasoningEffort, 'off');
    assert.ok(!JSON.stringify(store.toPublicConfig()).includes('secret'));
    // 非法 URL 必须显式失败，不能把未脱敏的凭证原文返回前端。
    const invalidConfig = store.read();
    invalidConfig.models.find((model) => model.key === entry.key)!.baseUrl = 'https://user:secret@bad%ZZ.host/v1';
    assert.throws(() => store.toPublicConfig(invalidConfig), TypeError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('@guardrail ModelsStore persists models.json CRUD, strips apiKey in public config, and resolves credentials', async () => {
  const { mkdtempSync, rmSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { ModelsStore } = await import('#agent/model/models-store.ts');

  const dir = mkdtempSync(join(tmpdir(), 'models-store-'));
  const filePath = join(dir, 'models.json');

  try {
    const store = new ModelsStore(filePath);
    const initial = store.ensureExists();
    assert.equal(existsSync(filePath), true);
    assert.deepEqual(initial.models, []);

    // Create a new model
    const { entry: created } = store.upsertModel({
      name: 'My Custom Flash',
      modelId: 'gemini-2.5-flash-custom',
      protocol: 'gemini',
      thinkingLevels: ['high', 'low'],
      defaultThinkingLevel: 'low',
      baseUrl: 'https://custom-proxy.example.com/v1beta',
      firstTokenTimeoutMs: 180_000,
      streamIdleTimeoutMs: 0,
    });
    assert.deepEqual(created.thinkingLevels, ['high', 'low']);
    assert.equal(created.defaultThinkingLevel, 'low');

    // Update existing model
    const { entry: updated } = store.upsertModel(
      {
        name: 'My Updated Flash',
        modelId: 'gemini-2.5-flash-custom',
        protocol: 'gemini',
        thinkingLevels: ['off', 'low', 'medium'],
        defaultThinkingLevel: 'medium',
        baseUrl: 'https://custom-proxy.example.com/v1',
      },
      created.key
    );
    assert.equal(updated.name, 'My Updated Flash');
    assert.equal(updated.defaultThinkingLevel, 'medium');

    // Inject raw apiKey into disk config and ensure toPublicConfig never leaks it
    const rawCfg = store.read();
    rawCfg.protocols.chat.apiKey = 'super-secret-do-not-leak';
    rawCfg.protocols.chat.baseUrl = 'http://localhost:9996';
    store.write(rawCfg);

    const pub = store.toPublicConfig();
    assert.equal('defaultModelKey' in pub, false);
    assert.equal('apiKey' in pub.protocols.chat, false);
    assert.equal(JSON.stringify(pub).includes('super-secret-do-not-leak'), false);
    const { resolveModelTarget } = await import('#agent/model/resolve-target.ts');
    const target = resolveModelTarget(store, { modelKey: created.key, apiKey: 'fixture-key' });
    assert.equal(pub.models[0]?.firstTokenTimeoutMs, 180_000);
    assert.equal(target.firstTokenTimeoutMs, 180_000);
    assert.equal(target.streamIdleTimeoutMs, 0);

    // Check credential & URL resolution per protocol
    const gemCreds = store.resolveCredentials('gemini', created.key);
    assert.equal(gemCreds.baseURL, 'https://custom-proxy.example.com');

    const chatCreds = store.resolveCredentials('chat');
    assert.equal(chatCreds.apiKey, 'super-secret-do-not-leak');
    assert.equal(chatCreds.baseURL, 'http://localhost:9996/v1');

    // 最后一个模型允许删除。
    store.deleteModel(created.key);
    assert.equal(store.getModel(created.key), undefined);
    assert.deepEqual(store.read().models, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('模型目录无默认选择，旧默认字段只读兼容且重复模型明确报告歧义', async () => {
  const { mkdtempSync, rmSync, readFileSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { ModelsStore, ModelConfigError } = await import('#agent/model/models-store.ts');
  const { createMemoryModelResolver, resolveModelTarget } = await import('#agent/model/resolve-target.ts');
  const dir = mkdtempSync(join(tmpdir(), 'explicit-models-'));
  const store = new ModelsStore(join(dir, 'models.json'));
  const errorCode = (code: string) => (error: unknown) =>
    (error instanceof ModelSelectionError || error instanceof ModelConfigError) && error.code === code;
  try {
    const empty = store.ensureExists();
    assert.deepEqual(empty.models, []);
    assert.throws(() => resolveModelTarget(store, {}), errorCode('MODEL_REQUIRED'));
    assert.throws(() => resolveModelTarget(store, { protocol: 'chat' }), errorCode('MODEL_REQUIRED'));
    store.upsertModel({
      key: 'first',
      name: '第一条',
      modelId: 'same',
      protocol: 'chat',
      apiKey: 'private-entry-key',
    });
    store.upsertModel({
      key: 'second',
      name: '第二条',
      modelId: 'same',
      protocol: 'chat',
      apiKey: 'private-entry-key',
    });
    const legacy = JSON.stringify({ ...store.read(), defaultModelKey: 'first' }, null, 2);
    writeFileSync(store.filePath, legacy, 'utf8');
    assert.equal('defaultModelKey' in store.read(), false);
    assert.equal(readFileSync(store.filePath, 'utf8'), legacy);
    assert.throws(() => resolveModelTarget(store, {}), errorCode('MODEL_REQUIRED'));
    assert.throws(() => resolveModelTarget(store, { model: 'same' }), errorCode('MODEL_AMBIGUOUS'));
    assert.throws(() => resolveModelTarget(store, { modelKey: 'missing' }), errorCode('MODEL_NOT_FOUND'));
    assert.throws(
      () => resolveModelTarget(store, { modelKey: 'first', model: 'other' }),
      errorCode('MODEL_SELECTION_MISMATCH')
    );
    assert.equal(resolveModelTarget(store, { modelKey: 'second' }).model, 'same');
    const adapter: ModelAdapter = { protocol: 'chat', async *stream() {} };
    const entries = ['first', 'second'].map((key) => ({
      key,
      modelId: 'same',
      protocol: 'chat' as const,
      adapter,
    }));
    const memory = createMemoryModelResolver(entries);
    assert.throws(() => memory({}), errorCode('MODEL_REQUIRED'));
    assert.throws(() => memory({ model: 'same' }), errorCode('MODEL_AMBIGUOUS'));
    assert.equal(memory({ modelKey: 'first' }).adapter, adapter);
    assert.throws(() => createMemoryModelResolver([entries[0], entries[0]]), errorCode('INVALID_MODEL_CONFIG'));
    assert.throws(
      () => store.upsertModel({ key: 'first', name: '冲突', modelId: 'other', protocol: 'chat' }),
      errorCode('MODEL_EXISTS')
    );
    assert.throws(
      () =>
        store.upsertModel({
          name: '非法思考等级',
          modelId: 'other',
          protocol: 'chat',
          thinkingLevels: ['low'],
          defaultThinkingLevel: 'high',
        }),
      errorCode('INVALID_MODEL_CONFIG')
    );
    assert.throws(
      () => store.upsertModel({ name: '旧操作', modelId: 'other', protocol: 'chat', ...{ setAsDefault: true } }),
      errorCode('DEFAULT_MODEL_UNSUPPORTED')
    );
    assert.equal(readFileSync(store.filePath, 'utf8'), legacy);
    store.deleteModel('first');
    store.deleteModel('second');
    assert.deepEqual(store.read().models, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('模型和协议凭证只写、可清除，失败不覆盖有效文件', async () => {
  const { mkdtempSync, rmSync, readFileSync, mkdirSync, readdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { ModelsStore } = await import('#agent/model/models-store.ts');
  const dir = mkdtempSync(join(tmpdir(), 'model-secrets-'));
  const store = new ModelsStore(join(dir, 'models.json'));
  try {
    store.upsertModel({ key: 'one', name: '模型', modelId: 'test', protocol: 'chat', apiKey: 'entry-secret' });
    store.updateProtocol('chat', { apiKey: 'protocol-secret', apiKeyEnv: 'TEST_AGENT_PROTOCOL_KEY' });
    store.upsertModel({ name: '修改名称' }, 'one');
    assert.equal(store.resolveCredentials('chat', 'one').apiKey, 'entry-secret');
    const pub = JSON.stringify(store.toPublicConfig());
    assert.ok(!pub.includes('entry-secret') && !pub.includes('protocol-secret'));
    assert.equal(store.toPublicConfig().models[0].configured, true);
    store.upsertModel({ apiKey: null, apiKeyEnv: 'TEST_AGENT_ENTRY_KEY' }, 'one');
    assert.equal(store.read().models[0].apiKey, undefined);
    store.upsertModel({ apiKeyEnv: null }, 'one');
    assert.equal(store.resolveCredentials('chat', 'one').apiKey, 'protocol-secret');
    store.updateProtocol('chat', { apiKey: null, apiKeyEnv: null, baseUrl: null });
    assert.equal(store.read().protocols.chat.apiKey, undefined);
    const original = readFileSync(store.filePath, 'utf8');
    assert.throws(
      () => store.upsertModel({ name: '合法名称', ...{ unknownField: 'private-input' } }, 'one'),
      (error) => {
        assert.ok(error instanceof Error);
        assert.ok(!error.message.includes('private-input'));
        return true;
      }
    );
    assert.equal(readFileSync(store.filePath, 'utf8'), original);
    const occupied = join(dir, 'occupied');
    mkdirSync(occupied);
    assert.throws(() => new ModelsStore(occupied).write(store.read()));
    assert.deepEqual(readdirSync(dir).sort(), ['models.json', 'occupied']);
    assert.equal(readFileSync(store.filePath, 'utf8'), original);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('@guardrail Messages only replays thinking signatures from a compatible known origin', async () => {
  const { MessagesAdapter } = await import('#agent/model/adapters/messages-adapter.ts');
  const adapter = new MessagesAdapter({ apiKey: 'test' });
  const origins = ['deepseek-chat', 'claude-sonnet-4-5', 'mystery-a-1', 'mystery-b-1', undefined];
  const history = origins.map((model, index) => ({
    id: 'a' + index,
    parentId: index ? 'a' + (index - 1) : null,
    sessionId: 'signatures',
    role: 'assistant' as const,
    model,
    protocol: 'messages' as const,
    createdAt: index,
    content: [
      {
        type: 'thinking' as const,
        thinking: 'Reasoning',
        opaque: { protocol: 'messages' as const, signature: 'sig-' + index },
      },
      { type: 'text' as const, text: 'Answer' },
    ],
  }));
  for (const target of origins) {
    const messages = adapter.toMessages(history, target);
    assert.equal(messages.length, history.length);
    assert.deepEqual(
      messages.map(
        (message) => Array.isArray(message.content) && message.content.some((block) => block.type === 'thinking')
      ),
      origins.map((origin) => origin !== undefined && origin === target),
      String(target)
    );
  }
});

test('ChatAdapter adopts a tool call id that arrives after the first chunk', async () => {
  const { ChatAdapter } = await import('#agent/model/adapters/chat-adapter.ts');
  const adapter = new ChatAdapter({ apiKey: 'test' });

  const chunks = [
    {
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'calc', arguments: '{"expr":' } }] } }],
    },
    {
      choices: [
        { index: 0, delta: { tool_calls: [{ index: 0, id: 'call_real_1', function: { arguments: '"1+1"}' } }] } },
      ],
    },
    {
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    },
  ];
  async function* iterate() {
    for (const chunk of chunks) {
      yield chunk;
    }
  }
  // 注入 fake SDK 客户端，替换 getClient() 惰性创建的真实 OpenAI 实例（私有字段，测试中仅此处访问）。
  (adapter as unknown as { client: unknown }).client = {
    chat: { completions: { create: async () => iterate() } },
  };

  const events: ModelStreamEvent[] = [];
  for await (const ev of adapter.stream({
    model: 'gpt-test',
    messages: [],
    systemPrompts: [],
    tools: [],
  } as unknown as ModelRequest)) {
    events.push(ev);
  }

  const idOf = (e: ModelStreamEvent) => (e as { id?: string }).id;
  assert.deepEqual(events.filter((e) => e.type === 'tool_call_start').map(idOf), ['call_real_1']);
  assert.ok(events.filter((e) => e.type === 'tool_call_delta').every((e) => idOf(e) === 'call_real_1'));
  assert.equal(
    events
      .filter((e) => e.type === 'tool_call_delta')
      .map((e) => e.argsDelta)
      .join(''),
    '{"expr":"1+1"}'
  );
  assert.deepEqual(
    events.find((e) => e.type === 'tool_call_done'),
    {
      type: 'tool_call_done',
      id: 'call_real_1',
      name: 'calc',
      input: { expr: '1+1' },
      opaque: { protocol: 'chat' },
    }
  );
});

test('四种协议在工具参数组装后保留解析错误，合法 _raw 字段仍属于用户输入', async () => {
  const { ChatAdapter } = await import('#agent/model/adapters/chat-adapter.ts');
  const { ResponsesAdapter } = await import('#agent/model/adapters/responses-adapter.ts');
  const { MessagesAdapter } = await import('#agent/model/adapters/messages-adapter.ts');
  const { GeminiAdapter } = await import('#agent/model/adapters/gemini-adapter.ts');
  const raw = ['{', '[]', 'null', '', '{"_raw":"ok"}'];
  const stream = (items: unknown[]) =>
    async function* () {
      yield* items;
    };
  const chat = new ChatAdapter({ apiKey: 'test' });
  const calls = raw.map((args, index) => ({ index, id: String(index), function: { name: 'query', arguments: args } }));
  Object.assign(chat, {
    client: {
      chat: {
        completions: { create: stream([{ choices: [{ delta: { tool_calls: calls }, finish_reason: 'tool_calls' }] }]) },
      },
    },
  });
  const responses = new ResponsesAdapter({ apiKey: 'test' });
  const items = raw.map((args, i) => ({
    type: 'response.output_item.done',
    item: { type: 'function_call', call_id: String(i), name: 'query', arguments: args },
  }));
  Object.assign(responses, {
    client: { responses: { create: stream([...items, { type: 'response.completed', response: {} }]) } },
  });
  const messages = new MessagesAdapter({ apiKey: 'test' });
  const blocks = raw.flatMap((args, index) => [
    {
      type: 'content_block_start',
      index,
      content_block: { type: 'tool_use', name: 'query', id: String(index), input: {} },
    },
    { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: args } },
    { type: 'content_block_stop', index },
  ]);
  Object.assign(messages, {
    client: {
      messages: { create: stream([...blocks, { type: 'message_delta', delta: { stop_reason: 'tool_use' } }]) },
    },
  });
  const gemini = new GeminiAdapter({ apiKey: 'test' });
  const parts = ['{', [], null, undefined, { _raw: 'ok' }].map((args, i) => ({
    functionCall: { name: 'query', id: String(i), args },
  }));
  Object.assign(gemini, {
    ai: { models: { generateContentStream: stream([{ candidates: [{ content: { parts }, finishReason: 'STOP' }] }]) } },
  });
  for (const adapter of [chat, responses, messages, gemini]) {
    const results = [];
    for await (const event of adapter.stream({ model: 'test', messages: [], tools: [], systemPrompts: [] })) {
      if (event.type === 'tool_call_done') {
        results.push(event.inputParseError ? 'invalid' : event.input);
      }
    }
    assert.deepEqual(results, ['invalid', 'invalid', 'invalid', {}, { _raw: 'ok' }], adapter.protocol);
  }
});

test('Adapters preserve partial text, detect incomplete streams and report normalized final usage', async () => {
  const { ChatAdapter } = await import('#agent/model/adapters/chat-adapter.ts');
  const { ResponsesAdapter } = await import('#agent/model/adapters/responses-adapter.ts');
  const { MessagesAdapter } = await import('#agent/model/adapters/messages-adapter.ts');
  const { GeminiAdapter } = await import('#agent/model/adapters/gemini-adapter.ts');
  const request: ModelRequest = { model: 'test-model', messages: [], systemPrompts: [], tools: [] };
  for (const complete of [false, true]) {
    const streamOf = (chunks: unknown[], terminal: unknown) =>
      async function* () {
        yield* chunks;
        if (complete) {
          yield terminal;
        }
      };
    const chat = new ChatAdapter({ apiKey: 'test' });
    Object.assign(chat, {
      client: {
        chat: {
          completions: {
            create: streamOf([{ choices: [{ delta: { content: 'Response text' } }] }], {
              choices: [{ delta: {}, finish_reason: 'stop' }],
              usage: {
                prompt_tokens: 100,
                completion_tokens: 30,
                prompt_tokens_details: { cached_tokens: 60 },
                completion_tokens_details: { reasoning_tokens: 10 },
              },
            }),
          },
        },
      },
    });
    const responses = new ResponsesAdapter({ apiKey: 'test' });
    Object.assign(responses, {
      client: {
        responses: {
          create: streamOf([{ type: 'response.output_text.delta', delta: 'Response text' }], {
            type: 'response.completed',
            response: {
              usage: {
                input_tokens: 100,
                output_tokens: 30,
                input_tokens_details: { cached_tokens: 60 },
                output_tokens_details: { reasoning_tokens: 10 },
              },
            },
          }),
        },
      },
    });
    const messagesAdapter = new MessagesAdapter({ apiKey: 'test' });
    Object.assign(messagesAdapter, {
      client: {
        messages: {
          create: streamOf(
            [
              {
                type: 'message_start',
                message: {
                  usage: {
                    input_tokens: 100,
                    output_tokens: 1,
                    cache_read_input_tokens: 60,
                    cache_creation_input_tokens: 20,
                  },
                },
              },
              { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
              { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Response text' } },
            ],
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 30 } }
          ),
        },
      },
    });
    const gemini = new GeminiAdapter({ apiKey: 'test' });
    Object.assign(gemini, {
      ai: {
        models: {
          generateContentStream: streamOf([{ candidates: [{ content: { parts: [{ text: 'Response text' }] } }] }], {
            candidates: [{ finishReason: 'STOP' }],
            usageMetadata: {
              promptTokenCount: 100,
              candidatesTokenCount: 30,
              cachedContentTokenCount: 60,
              thoughtsTokenCount: 10,
            },
          }),
        },
      },
    });
    for (const adapter of [chat, responses, messagesAdapter, gemini]) {
      const events: ModelStreamEvent[] = [];
      for await (const event of adapter.stream(request)) {
        events.push(event);
      }
      assert.ok(
        events.some((event) => event.type === 'text_delta' && event.delta === 'Response text'),
        adapter.protocol
      );
      const terminal = events.at(-1);
      assert.ok(terminal?.type === 'done');
      assert.equal(terminal.stopReason, complete ? 'end_turn' : 'incomplete', adapter.protocol);
      if (complete) {
        assert.equal(terminal.usageReported, true);
        assert.equal(terminal.usage.accounting, 'inclusive');
        assert.equal(terminal.usage.inputTokens, adapter === messagesAdapter ? 180 : 100);
        assert.equal(terminal.usage.outputTokens, adapter === gemini ? 40 : 30);
        assert.equal(terminal.usage.cacheReadTokens, 60);
        assert.ok(events.some((event) => event.type === 'usage'));
      }
    }
  }
});

test('createPassthroughModelResolver forwards host protocol, model, baseUrl, apiKey and hides secret from cacheIdentity', async () => {
  const { createPassthroughModelResolver, ModelSelectionError } = await import('#agent/model/resolve-target.ts');

  const resolver = createPassthroughModelResolver();
  const target = resolver({
    protocol: 'chat',
    model: 'gpt-4o-mini',
    baseUrl: 'http://127.0.0.1:9996',
    apiKey: 'sk-host-secret-123',
    reasoningEffort: 'medium',
    contextWindow: 128_000,
    maxOutputTokens: 4096,
    autoCompactThreshold: 0.8,
  });

  assert.equal(target.adapter.protocol, 'chat');
  assert.equal(target.model, 'gpt-4o-mini');
  assert.equal(target.reasoningEffort, 'medium');
  assert.equal(target.contextWindow, 128_000);
  assert.equal(target.maxOutputTokens, 4096);
  assert.equal(target.autoCompactThreshold, 0.8);
  assert.equal(target.cacheIdentity?.includes('sk-host-secret-123'), false);

  assert.throws(
    () => resolver({ protocol: 'chat', model: 'gpt-4o-mini' }),
    (err: unknown) => err instanceof ModelSelectionError && err.code === 'MODEL_NOT_CONFIGURED'
  );
  assert.throws(
    () => resolver({}),
    (err: unknown) => err instanceof ModelSelectionError && err.code === 'MODEL_REQUIRED'
  );
});

test('兼容重试要求明确拒绝命中的字段，保留认证、值校验和输出 schema 错误', async () => {
  const { isUnsupportedFieldError } = await import('#agent/model/adapters/shared.ts');
  const field = 'prompt_cache_key';
  const unsupported = { param: field, code: 'unsupported_parameter' };
  assert.equal(isUnsupportedFieldError({ status: 400, error: unsupported }, field), true);
  assert.equal(isUnsupportedFieldError(new Error('`prompt_cache_key` is not supported'), field), true);
  for (const error of [
    { status: 401, error: unsupported },
    { status: 429, error: unsupported },
    { code: 'model_not_found', message: 'Unknown field: prompt_cache_key' },
    { param: field, code: 'invalid_parameter', message: 'invalid value' },
    { param: field, code: 'unsupported_value', message: 'unsupported value for prompt_cache_key' },
    { param: field, message: 'unsupported field: output_config.format' },
    { param: 'output_config.format', message: 'Unknown field: prompt_cache_key' },
    new Error('Invalid API key. Unknown field: prompt_cache_key'),
    new Error('Unsupported field: output_config. Other fields: prompt_cache_key'),
  ]) {
    assert.equal(isUnsupportedFieldError(error, field), false);
  }
});

test('All model adapters forward sessionId via protocol metadata, cache key, and session headers with safe fallback', async () => {
  const { MessagesAdapter } = await import('#agent/model/adapters/messages-adapter.ts');
  const { ChatAdapter } = await import('#agent/model/adapters/chat-adapter.ts');
  const { ResponsesAdapter } = await import('#agent/model/adapters/responses-adapter.ts');
  const { GeminiAdapter } = await import('#agent/model/adapters/gemini-adapter.ts');

  const sessionId = 'go-host-session-42';

  // 1. Messages: metadata.user_id + x-session-id / session_id headers, plus retry without metadata when rejected
  const messagesAdapter = new MessagesAdapter({ apiKey: 'test' });
  const anthCalls: Array<{ params: Record<string, unknown>; headers?: Record<string, string> }> = [];
  Object.assign(messagesAdapter, {
    client: {
      messages: {
        create: async (params: Record<string, unknown>, opts?: { headers?: Record<string, string> }) => {
          anthCalls.push({ params, headers: opts?.headers });
          if (anthCalls.length === 1) {
            throw new Error('Unknown field: metadata');
          }
          return (async function* () {
            yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } };
          })();
        },
      },
    },
  });
  for await (const _ of messagesAdapter.stream({
    model: 'claude-test',
    reasoningEffort: 'low',
    sessionId,
    messages: [],
    systemPrompts: [],
    tools: [],
  })) {
    /* consume */
  }
  assert.equal(anthCalls.length, 2);
  assert.equal(
    (anthCalls[0]!.params.metadata as { user_id?: string })?.user_id,
    `user_agenthost_account_default_session_${sessionId}`
  );
  assert.equal('metadata' in anthCalls[1]!.params, false);
  assert.equal((anthCalls[0]!.params.thinking as { display?: string }).display, 'summarized');
  assert.deepEqual(anthCalls[1]!.params.thinking, anthCalls[0]!.params.thinking);
  assert.deepEqual(anthCalls[0]!.headers, { 'x-session-id': sessionId, session_id: sessionId });

  // 2. Chat: prompt_cache_key + headers, plus retry without prompt_cache_key when rejected
  const chat = new ChatAdapter({ apiKey: 'test' });
  const chatCalls: Array<{ params: Record<string, unknown>; headers?: Record<string, string> }> = [];
  Object.assign(chat, {
    client: {
      chat: {
        completions: {
          create: async (params: Record<string, unknown>, opts?: { headers?: Record<string, string> }) => {
            chatCalls.push({ params, headers: opts?.headers });
            if (chatCalls.length === 1) {
              throw new Error('Unrecognized request argument supplied: prompt_cache_key');
            }
            return (async function* () {
              yield { choices: [{ delta: {}, finish_reason: 'stop' }] };
            })();
          },
        },
      },
    },
  });
  for await (const _ of chat.stream({ model: 'gpt-test', sessionId, messages: [], systemPrompts: [], tools: [] })) {
    /* consume */
  }
  assert.equal(chatCalls.length, 2);
  assert.equal(chatCalls[0]!.params.prompt_cache_key, sessionId);
  assert.equal('prompt_cache_key' in chatCalls[1]!.params, false);
  assert.deepEqual(chatCalls[0]!.headers, { 'x-session-id': sessionId, session_id: sessionId });

  // 3. Responses: prompt_cache_key + headers
  const responses = new ResponsesAdapter({ apiKey: 'test' });
  const responseCalls: Record<string, unknown>[] = [];
  let respHeaders: Record<string, string> | undefined;
  Object.assign(responses, {
    client: {
      responses: {
        create: async (params: Record<string, unknown>, opts?: { headers?: Record<string, string> }) => {
          responseCalls.push(params);
          respHeaders = opts?.headers;
          if (responseCalls.length === 1) {
            throw { status: 400, error: { code: 'unsupported_parameter', param: 'prompt_cache_key' } };
          }
          return (async function* () {
            yield { type: 'response.completed', response: { output: [] } };
          })();
        },
      },
    },
  });
  for await (const _ of responses.stream({
    model: 'gpt-test',
    sessionId,
    messages: [],
    systemPrompts: [],
    tools: [],
  })) {
    /* consume */
  }
  assert.equal(responseCalls.length, 2);
  const { prompt_cache_key, ...withoutCacheKey } = responseCalls[0];
  assert.equal(prompt_cache_key, sessionId);
  assert.deepEqual(responseCalls[1], withoutCacheKey);
  assert.deepEqual(respHeaders, { 'x-session-id': sessionId, session_id: sessionId });

  // 4. Gemini: config.httpOptions.headers
  const gemini = new GeminiAdapter({ apiKey: 'test' });
  let geminiHeaders: Record<string, string> | undefined;
  Object.assign(gemini, {
    ai: {
      models: {
        generateContentStream: async (params: { config?: { httpOptions?: { headers?: Record<string, string> } } }) => {
          geminiHeaders = params.config?.httpOptions?.headers;
          return (async function* () {
            yield { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }] };
          })();
        },
      },
    },
  });
  for await (const _ of gemini.stream({
    model: 'gemini-2.5-flash',
    sessionId,
    messages: [],
    systemPrompts: [],
    tools: [],
  })) {
    /* consume */
  }
  assert.deepEqual(geminiHeaders, { 'x-session-id': sessionId, session_id: sessionId });
});

test('MessagesAdapter 仅内嵌白名单图片 MIME，未知类型降级为文本占位符', async () => {
  const { MessagesAdapter } = await import('#agent/model/adapters/messages-adapter.ts');
  const adapter = new MessagesAdapter({ apiKey: 'test' });
  const converted = adapter.toMessages(
    [
      {
        id: 'u1',
        parentId: null,
        sessionId: 's1',
        role: 'user',
        createdAt: 1,
        content: [
          { type: 'image', mimeType: 'image/png', data: 'AAAA' },
          { type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zz4=' },
        ],
      },
    ],
    'claude-sonnet-4-5'
  );
  assert.equal(converted.length, 1);
  assert.deepEqual(converted[0]?.content, [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    { type: 'text', text: '[image: image/svg+xml]' },
  ]);
});

test('四套协议适配器正确映射 outputSchema，Messages 上游不支持时显式报错不静默丢弃', async () => {
  const { ChatAdapter } = await import('#agent/model/adapters/chat-adapter.ts');
  const { ResponsesAdapter } = await import('#agent/model/adapters/responses-adapter.ts');
  const { MessagesAdapter } = await import('#agent/model/adapters/messages-adapter.ts');
  const { GeminiAdapter } = await import('#agent/model/adapters/gemini-adapter.ts');
  const { zodOutputSchema } = await import('#agent/index.ts');
  const { z } = await import('zod');

  const outputSchema = zodOutputSchema(
    'extract_result',
    z.object({
      title: z.string(),
      score: z.number(),
    }),
    { description: '结构化摘要结果' }
  );
  assert.equal('$schema' in outputSchema.schema, false);
  assert.equal(outputSchema.strict, true);

  const req: ModelRequest = {
    model: 'test-model',
    systemPrompts: [{ text: '[外部资料] 文档' }],
    messages: ['用户原话', '[运行时状态] plan'].map((text, i) => ({
      id: String(i),
      sessionId: 'test',
      parentId: null,
      role: 'user',
      createdAt: i,
      content: [{ type: 'text', text }],
    })),
    tools: [],
    outputSchema,
  };

  // 1. Chat -> response_format.json_schema
  const chat = new ChatAdapter({ apiKey: 'test' });
  let chatPayload: Record<string, unknown> | undefined;
  Object.assign(chat, {
    client: {
      chat: {
        completions: {
          async create(params: Record<string, unknown>) {
            chatPayload = params;
            return (async function* () {
              yield { choices: [{ delta: { content: '{"title":"ok","score":1}' }, finish_reason: 'stop' }] };
            })();
          },
        },
      },
    },
  });
  for await (const _ of chat.stream(req)) {
    /* consume */
  }
  assert.deepEqual(chatPayload?.response_format, {
    type: 'json_schema',
    json_schema: {
      name: 'extract_result',
      description: '结构化摘要结果',
      schema: outputSchema.schema,
      strict: true,
    },
  });

  // 2. Responses -> text.format
  const responses = new ResponsesAdapter({ apiKey: 'test' });
  let responsesPayload: Record<string, unknown> | undefined;
  Object.assign(responses, {
    client: {
      responses: {
        async create(params: Record<string, unknown>) {
          responsesPayload = params;
          return (async function* () {
            yield { type: 'response.completed', response: { status: 'completed', usage: {} } };
          })();
        },
      },
    },
  });
  for await (const _ of responses.stream(req)) {
    /* consume */
  }
  assert.deepEqual(responsesPayload?.text, {
    format: {
      type: 'json_schema',
      name: 'extract_result',
      description: '结构化摘要结果',
      schema: outputSchema.schema,
      strict: true,
    },
  });

  // 3. Messages -> output_config.format；上游不支持 output_config 时显式抛错，不静默剥离重试
  const messagesAdapter = new MessagesAdapter({ apiKey: 'test' });
  let messagesPayload: Record<string, unknown> | undefined;
  Object.assign(messagesAdapter, {
    client: {
      messages: {
        async create(params: Record<string, unknown>) {
          messagesPayload = params;
          return (async function* () {
            yield { type: 'message_stop' };
          })();
        },
      },
    },
  });
  for await (const _ of messagesAdapter.stream(req)) {
    /* consume */
  }
  assert.deepEqual(messagesPayload?.output_config, {
    format: {
      type: 'json_schema',
      schema: outputSchema.schema,
    },
  });

  const unsupportedMessages = new MessagesAdapter({ apiKey: 'test' });
  let unsupportedAttempts = 0;
  Object.assign(unsupportedMessages, {
    client: {
      messages: {
        async create() {
          unsupportedAttempts++;
          throw Object.assign(new Error('unknown parameter: output_config'), { status: 400 });
        },
      },
    },
  });
  const unsupportedEvents: ModelStreamEvent[] = [];
  for await (const ev of unsupportedMessages.stream({ ...req, sessionId: 's', reasoningEffort: 'low' })) {
    unsupportedEvents.push(ev);
  }
  assert.equal(unsupportedAttempts, 1);
  assert.ok(unsupportedEvents.some((ev) => ev.type === 'error' && /output_config/.test(ev.error.message)));

  // 4. Gemini -> responseMimeType + responseJsonSchema
  const gemini = new GeminiAdapter({ apiKey: 'test' });
  let geminiConfig: Record<string, unknown> | undefined;
  let geminiPayload: unknown;
  Object.assign(gemini, {
    ai: {
      models: {
        async generateContentStream(params: { config?: Record<string, unknown> }) {
          geminiPayload = params;
          geminiConfig = params.config;
          return (async function* () {
            yield {
              candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"title":"ok","score":1}' }] } }],
            };
          })();
        },
      },
    },
  });
  for await (const _ of gemini.stream(req)) {
    /* consume */
  }
  for (const payload of [chatPayload, responsesPayload, messagesPayload, geminiPayload]) {
    const raw = JSON.stringify(payload);
    assert.match(raw, /用户原话.*运行时状态/);
    assert.match(raw, /外部资料/);
  }
  assert.equal(geminiConfig?.responseMimeType, 'application/json');
  assert.deepEqual(geminiConfig?.responseJsonSchema, outputSchema.schema);
});
