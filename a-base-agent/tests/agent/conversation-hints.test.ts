import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { createAgentKernel, SqliteSessionRepository } from '#agent/index.ts';
import { closeHttpServer, recordingModel, startHttpServer } from '#tests/agent-fixtures.ts';
import { registerConversationHints } from '../../hosts/go-app/sidecar/conversation-hints.ts';

test('工作台分别生成纯文本建议与空闲概要，未满空闲阈值不调概要模型且复用缓存', async (t) => {
  const repo = new SqliteSessionRepository(':memory:');
  const kernel = await createAgentKernel({ repo, profile: 'minimal', models: [recordingModel()] });
  const { service } = kernel;
  const session = await service.createSession('工作台');
  const app = express();
  app.use(express.json());
  const longSuggestion = '继续分析'.repeat(26);
  const firstSummary = '已完成第一轮对话，准备继续深入分析。';
  const secondSummary = '已结合前序概要完成第二轮分析，待收尾验证。';
  let clock = Date.now();
  const seen: Array<{ kind: 'suggestion' | 'summary'; previous?: string; maxTokens?: number }> = [];
  registerConversationHints(
    app,
    repo,
    {
      async generate(request) {
        assert.equal(request.reasoningEffort, 'off');
        assert.equal(request.maxTokens, undefined);
        const payload = JSON.parse(request.messages[0]!.text) as { previous?: string; conversation: unknown[] };
        const isSummary = request.systemPrompt?.includes('纯文本概要') ?? false;
        seen.push({
          kind: isSummary ? 'summary' : 'suggestion',
          previous: payload.previous,
          maxTokens: request.maxTokens,
        });
        const text = isSummary ? (payload.previous ? secondSummary : firstSummary) : longSuggestion;
        return { text, usage: { inputTokens: 5, outputTokens: 3 }, usageComplete: true };
      },
    },
    { summaryIdleMs: 180_000, now: () => clock }
  );
  const { server, address } = await startHttpServer(app);
  t.after(async () => {
    await closeHttpServer(server);
    await kernel.close();
    await repo.close();
  });
  const endpoint = `http://127.0.0.1:${address.port}/api/sessions/${session.id}/hints`;
  const ask = (leaf: string, options: { cachedOnly?: boolean; kind?: 'suggestion' | 'summary' } = {}) => {
    const cachedOnly = options.cachedOnly ?? false;
    return fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        leaf,
        cachedOnly,
        ...(options.kind ? { kind: options.kind } : {}),
        ...(!cachedOnly ? { model: { modelKey: 'main' } } : {}),
      }),
    });
  };
  const turn = async () => {
    const run = await service.startRun(session.id, { input: '分析', modelKey: 'main' });
    assert.equal((await run.completion).status, 'completed');
    clock = Date.now();
    return (await repo.getActiveBranchMessages(session.id)).at(-1)!.id;
  };

  const first = await turn();
  // 缓存未命中时不调用模型。
  assert.deepEqual(await (await ask(first, { cachedOnly: true })).json(), { leaf: first });
  assert.equal(seen.length, 0);
  // 完成后生成纯文本建议，且重复请求命中缓存。
  assert.deepEqual(await (await ask(first, { kind: 'suggestion' })).json(), {
    leaf: first,
    suggestion: longSuggestion,
  });
  assert.deepEqual(await (await ask(first, { kind: 'suggestion' })).json(), {
    leaf: first,
    suggestion: longSuggestion,
  });
  assert.equal(seen.length, 1);
  // 空闲不足 3 分钟时，概要请求不触发模型调用。
  clock += 179_000;
  assert.deepEqual(await (await ask(first, { kind: 'summary' })).json(), { leaf: first, suggestion: longSuggestion });
  assert.equal(seen.length, 1);
  // 空闲满 3 分钟后生成纯文本概要，并与已有建议合并缓存。
  clock += 2_000;
  const firstFull = { leaf: first, suggestion: longSuggestion, summary: firstSummary };
  assert.deepEqual(await (await ask(first, { kind: 'summary' })).json(), firstFull);
  assert.deepEqual(await (await ask(first, { cachedOnly: true })).json(), firstFull);
  assert.equal(seen.length, 2);

  // 新一轮完成后旧叶子返回 409，新叶子满 3 分钟时继承前序概要作为上下文。
  const second = await turn();
  assert.equal((await ask(first, { kind: 'suggestion' })).status, 409);
  clock += 180_000;
  assert.deepEqual(await (await ask(second, { kind: 'summary' })).json(), { leaf: second, summary: secondSummary });
  assert.equal(seen.at(-1)?.previous, firstSummary);
  assert.equal(seen.length, 3);
});

test('建议解析处理 NO_SUGGESTION、JSON 惯性输出和带花括号的普通文本', async (t) => {
  const repo = new SqliteSessionRepository(':memory:');
  const kernel = await createAgentKernel({ repo, profile: 'minimal', models: [recordingModel()] });
  const app = express();
  app.use(express.json());
  const replies = ['NO_SUGGESTION', '{"suggestion": null}', '{"suggestion": "继续补测试"}', '{x} 仍失败，先修 [WIP]'];
  let index = 0;
  registerConversationHints(app, repo, {
    async generate() {
      const text = replies[index++]!;
      return { text, usage: { inputTokens: 3, outputTokens: 2 }, usageComplete: true };
    },
  });
  const { server, address } = await startHttpServer(app);
  t.after(async () => {
    await closeHttpServer(server);
    await kernel.close();
    await repo.close();
  });
  const session = await kernel.service.createSession('解析用例');
  const endpoint = `http://127.0.0.1:${address.port}/api/sessions/${session.id}/hints`;
  const expected = ['', '', '继续补测试', '{x} 仍失败，先修 [WIP]'];
  for (const want of expected) {
    const run = await kernel.service.startRun(session.id, { input: '继续', modelKey: 'main' });
    assert.equal((await run.completion).status, 'completed');
    const leaf = (await repo.getActiveBranchMessages(session.id)).at(-1)!.id;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leaf, cachedOnly: false, kind: 'suggestion', model: { modelKey: 'main' } }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { leaf, suggestion: want });
  }
});

test('生成诊断回调抛错不会覆盖正文', async (t) => {
  const repo = new SqliteSessionRepository(':memory:');
  const kernel = await createAgentKernel({ repo, profile: 'minimal', models: [recordingModel()] });
  t.after(async () => {
    await kernel.close();
    await repo.close();
  });
  const logged = t.mock.method(console, 'error', () => {});
  const result = await kernel.generate({
    modelKey: 'main',
    messages: [{ role: 'user', text: 'hello' }],
    onFinish() {
      throw new Error('observer failed');
    },
  });
  assert.ok(result.text);
  assert.equal(logged.mock.callCount(), 1);
});

test('DeepSeek 建议明确关闭思考，截断时记录实际输出上限和结束原因，日志不含对话正文', async (t) => {
  const { MessagesAdapter } = await import('#agent/model/adapters/messages-adapter.ts');
  const adapter = new MessagesAdapter({ apiKey: 'test' });
  const requests: Array<{ thinking?: unknown; max_tokens: number }> = [];
  Object.assign(adapter, {
    client: {
      messages: {
        async *create(params: (typeof requests)[number]) {
          requests.push(params);
          yield {
            type: 'message_delta',
            delta: { stop_reason: 'max_tokens' },
            usage: { output_tokens: params.max_tokens },
          };
        },
      },
    },
  });
  const repo = new SqliteSessionRepository(':memory:');
  const kernel = await createAgentKernel({
    repo,
    profile: 'minimal',
    models: [recordingModel(), { key: 'hints', protocol: 'messages', modelId: 'deepseek-chat', adapter }],
  });
  const app = express();
  app.use(express.json());
  registerConversationHints(app, repo, kernel);
  const { server, address } = await startHttpServer(app);
  t.after(async () => {
    await closeHttpServer(server);
    await kernel.close();
    await repo.close();
  });
  const session = await kernel.service.createSession('工作台');
  const run = await kernel.service.startRun(session.id, { input: '私密对话正文', modelKey: 'main' });
  assert.equal((await run.completion).status, 'completed');
  const leaf = (await repo.getActiveBranchMessages(session.id)).at(-1)!.id;
  const warnings: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnings.push(args);
  });
  const endpoint = `http://127.0.0.1:${address.port}/api/sessions/${session.id}/hints`;
  for (const maxOutputTokens of [undefined, 4096, 512]) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leaf, cachedOnly: false, model: { modelKey: 'hints', maxOutputTokens } }),
    });
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: '暂时无法生成对话建议。' });
    const request = requests.at(-1)!;
    assert.deepEqual(request.thinking, { type: 'disabled' });
    assert.equal(request.max_tokens, maxOutputTokens ?? 8192);
    const log = warnings.at(-1)![1] as Record<string, unknown>;
    assert.equal(log.kind, 'suggestion');
    assert.equal(log.code, 'GENERATION_INCOMPLETE');
    assert.equal(log.stopReason, 'max_tokens');
    assert.equal(log.model, 'deepseek-chat');
    assert.equal(log.maxTokens, request.max_tokens);
    assert.equal(log.outputTokens, request.max_tokens);
    assert.equal(log.textLength, 0);
    assert.equal(typeof log.durationMs, 'number');
  }
  assert.equal(requests.length, 3);
  assert.equal(warnings.length, 3);
  assert.doesNotMatch(JSON.stringify(warnings), /私密对话正文/);
  assert.equal((await repo.getRun(run.runId))?.status, 'completed');
});
