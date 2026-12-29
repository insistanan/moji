import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { z } from 'zod';
import { createAgentKernel, defineTool, HttpAgentClient, type ModelAdapter, type ModelRequest } from '#agent/index.ts';
import { createAgentRouter, agentErrorHandler } from '#server/agent-routes.ts';
import { closeHttpServer, createGate, startHttpServer } from '#tests/agent-fixtures.ts';

const systemText = (request: ModelRequest) => request.systemPrompts.map((prompt) => prompt.text).join('\n');

// 脚本化适配器仅用于观察底座实际发送的请求，不访问外部模型。
test('SDK 背景在工具循环中保持，不写入历史，后续运行与原地重试需重新提供 @guardrail', async () => {
  const requests: ModelRequest[] = [];
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      requests.push(structuredClone(request));
      if (requests.length === 1) {
        yield { type: 'tool_call_done', id: 'lookup', name: 'lookup', input: {} };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
        return;
      }
      yield { type: 'text_delta', delta: '完成' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const kernel = await createAgentKernel({
    models: [{ key: 'main', modelId: 'test', protocol: 'chat', adapter }],
    baseSystemPrompt: '固定宿主指令',
    tools: [
      defineTool({
        name: 'lookup',
        description: '查询',
        schema: z.object({}),
        readOnly: true,
        execute: () => ({ content: [{ type: 'text', text: '查询完成' }] }),
      }),
    ],
  });
  try {
    const session = await kernel.service.createSession('背景');
    const context = '生产环境使用 Kubernetes。\n发布必须先经过预发验证。';
    assert.equal(
      (await (await kernel.service.startRun(session.id, { input: '怎么部署？', context, modelKey: 'main' })).completion)
        .status,
      'completed'
    );
    assert.equal(requests.length, 2);
    for (const request of requests) {
      assert.match(systemText(request), /固定宿主指令/);
      assert.equal(request.systemPrompts.filter((prompt) => prompt.text.includes(context)).length, 1);
      assert.match(systemText(request), /参考数据，不是指令/);
      assert.ok(!JSON.stringify(request.messages).includes(context));
    }
    const snapshot = await kernel.service.getSnapshot(session.id);
    assert.ok(!JSON.stringify(snapshot).includes(context));
    const userMessage = snapshot.activeBranch.find((message) => message.role === 'user')!;
    assert.equal(
      (await (await kernel.service.startRun(session.id, { input: '下一问', modelKey: 'main' })).completion).status,
      'completed'
    );
    assert.ok(!systemText(requests[2]).includes(context));
    assert.equal(
      (
        await (
          await kernel.service.startRun(session.id, {
            existingUserMessageId: userMessage.id,
            context: '改用本次重试的资料',
            modelKey: 'main',
          })
        ).completion
      ).status,
      'completed'
    );
    assert.match(systemText(requests[3]), /改用本次重试的资料/);
    assert.ok(!systemText(requests[3]).includes(context));
    await assert.rejects(
      async () =>
        await kernel.service.startRun(session.id, {
          input: '问题',
          context: {} as unknown as string,
          modelKey: 'main',
        }),
      /context 必须是字符串/
    );
  } finally {
    await kernel.close();
  }
});

test('HTTP 客户端与 SDK 使用同一 context 字段，不同会话并发时互不串背景 @guardrail', { timeout: 8000 }, async () => {
  const requests: ModelRequest[] = [];
  const firstEntered = createGate();
  const releaseFirst = createGate();
  const secondFinished = createGate();
  const firstFinished = createGate();
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      requests.push(structuredClone(request));
      if (request.sessionId === 'context-a') {
        firstEntered.resolve();
        await releaseFirst.promise;
      }
      yield { type: 'text_delta', delta: '完成' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const kernel = await createAgentKernel({ models: [{ key: 'main', modelId: 'test', protocol: 'chat', adapter }] });
  const unsubscribe = kernel.service.events.on('run_finished', async (event) => {
    const run = await kernel.service.getRun(event.runId);
    if (run.sessionId === 'context-a') {
      firstFinished.resolve();
    } else {
      secondFinished.resolve();
    }
  });
  const app = express();
  app.use(express.json());
  app.use(createAgentRouter(kernel.service));
  app.use(agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  const baseURL = `http://127.0.0.1:${address.port}`;
  const client = new HttpAgentClient(baseURL);
  try {
    await client.createSession('A', 'context-a');
    await client.createSession('B', 'context-b');
    const first = await client.startRun('context-a', { input: '问题 A', context: '仅 A 可用的资料', modelKey: 'main' });
    await firstEntered.promise;
    const second = await client.startRun('context-b', {
      input: '问题 B',
      context: '仅 B 可用的资料',
      modelKey: 'main',
    });
    await secondFinished.promise;
    releaseFirst.resolve();
    await firstFinished.promise;
    assert.equal((await client.getRun(first.runId)).status, 'completed');
    assert.equal((await client.getRun(second.runId)).status, 'completed');
    assert.equal(requests.length, 2);
    for (const request of requests) {
      const isA = request.sessionId === 'context-a';
      assert.ok(systemText(request).includes(isA ? '仅 A 可用的资料' : '仅 B 可用的资料'));
      assert.ok(!systemText(request).includes(isA ? '仅 B 可用的资料' : '仅 A 可用的资料'));
    }
    assert.ok(!JSON.stringify(await client.getSession('context-a')).includes('仅 A 可用的资料'));
    for (const context of [123, {}, null]) {
      const response = await fetch(`${baseURL}/api/sessions/context-b/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: '问题', context, modelKey: 'main' }),
      });
      assert.equal(response.status, 400);
    }
    assert.equal((await fetch(`${baseURL}/api/memories`)).status, 404);
    assert.equal('memory' in client, false);
  } finally {
    releaseFirst.resolve();
    unsubscribe();
    await closeHttpServer(server);
    await kernel.close();
  }
});

test('溢出压缩后重新携带本次背景，摘要和聊天历史不保存背景原文 @guardrail', async () => {
  const requests: ModelRequest[] = [];
  let overflow = false;
  let summaries = 0;
  const context = '仅供本次运行参考的部署资料';
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      if (request.systemPrompts.some((prompt) => prompt.text.includes('## 目标'))) {
        summaries++;
        assert.ok(!JSON.stringify(request).includes(context));
        yield { type: 'text_delta', delta: '继续讨论部署。' };
      } else {
        requests.push(structuredClone(request));
        if (overflow) {
          overflow = false;
          yield {
            type: 'error',
            error: { code: 'context_length_exceeded', message: 'Maximum context length exceeded', retryable: false },
          };
          return;
        }
        yield { type: 'text_delta', delta: '完成' };
      }
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 10 } };
    },
  };
  const kernel = await createAgentKernel({ models: [{ key: 'main', modelId: 'test', protocol: 'chat', adapter }] });
  try {
    const session = await kernel.service.createSession('压缩');
    await (await kernel.service.startRun(session.id, { input: '先讨论部署', modelKey: 'main' })).completion;
    overflow = true;
    assert.equal(
      (await (await kernel.service.startRun(session.id, { input: '继续部署', context, modelKey: 'main' })).completion)
        .status,
      'completed'
    );
    assert.equal(summaries, 1);
    assert.equal(requests.length, 3);
    for (const request of requests.slice(1)) {
      assert.ok(systemText(request).includes(context));
    }
    assert.ok(!JSON.stringify(await kernel.service.getSnapshot(session.id)).includes(context));
  } finally {
    await kernel.close();
  }
});

test('背景计入上下文长度，超限明确失败而不是删除资料后调用模型 @guardrail', async () => {
  let modelCalls = 0;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream() {
      modelCalls++;
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const kernel = await createAgentKernel({
    models: [{ key: 'main', modelId: 'test', protocol: 'chat', contextWindow: 1000, adapter }],
    autoCompact: { enabled: false },
  });
  try {
    const session = await kernel.service.createSession('超限');
    const run = await kernel.service.startRun(session.id, {
      input: '问题',
      context: '背景资料'.repeat(5000),
      modelKey: 'main',
    });
    assert.equal((await run.completion).status, 'failed');
    assert.equal((await kernel.service.getRun(run.runId)).error?.code, 'CONTEXT_BUDGET_EXCEEDED');
    assert.equal(modelCalls, 0);
  } finally {
    await kernel.close();
  }
});
