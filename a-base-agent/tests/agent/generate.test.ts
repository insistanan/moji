import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { createAgentKernel, defineTool, type ModelAdapter, type ModelRequest } from '#agent/index.ts';
import { createGate } from '#tests/agent-fixtures.ts';

const input = { modelKey: 'main', messages: [{ role: 'user' as const, text: '给出一句建议' }], maxTokens: 50 };
const usage = { inputTokens: 4, outputTokens: 2 };

test('独立推理与宿主交互工具并行，等待不计入工作时间，推理不写会话', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  t.mock.method(performance, 'now', () => Date.now());
  const waiting = createGate();
  const answered = createGate();
  const requests: ModelRequest[] = [];
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      requests.push(request);
      if (requests.length === 1) {
        yield { type: 'tool_call_done', name: 'choose_folder', id: 'folder', input: {} };
        yield { type: 'done', stopReason: 'tool_use', usage };
        return;
      }
      yield { type: 'text_delta', delta: request.tools.length ? '继续执行' : '下一步' };
      yield { type: 'done', stopReason: 'end_turn', usage };
    },
  };
  const kernel = await createAgentKernel({
    profile: 'minimal',
    models: [{ key: 'main', modelId: 'test', protocol: 'chat', adapter }],
    runtimeOptions: { maxRunDurationMs: 200, defaultToolTimeoutMs: 100 },
    tools: [
      defineTool({
        name: 'choose_folder',
        description: '选择目录',
        schema: z.object({}),
        readOnly: true,
        userInput: true,
        async execute(_, ctx) {
          assert.ok(ctx.waitForUserInput);
          return ctx.waitForUserInput(async (signal) => {
            waiting.resolve();
            await answered.promise;
            signal.throwIfAborted();
            return '文档';
          });
        },
      }),
    ],
  });
  t.after(() => kernel.close());
  const { service } = kernel;
  const session = await service.createSession('选择目录');
  const run = await service.startRun(session.id, { modelKey: 'main', input: '选择目录' });
  await Promise.race([waiting.promise, run.completion]);
  const before = await service.getSessionState(session.id);
  t.mock.timers.tick(3_600_000);
  const result = await kernel.generate(input);
  assert.equal(result.text, '下一步');
  assert.equal(result.usage.outputTokens, 2);
  assert.equal(result.usageComplete, true);
  assert.deepEqual(requests[1]?.tools, []);
  assert.equal(requests[1]?.maxTokens, 50);
  assert.deepEqual((await service.getSessionState(session.id)).activeBranch, before.activeBranch);
  answered.resolve();
  assert.equal((await run.completion).status, 'completed');
  assert.equal(requests.length, 3);
});

test('宿主交互等待中止时收到取消信号，不再调用模型', { timeout: 5000 }, async (t) => {
  const waiting = createGate();
  const release = createGate();
  let seen: AbortSignal | undefined;
  let calls = 0;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream() {
      calls++;
      yield { type: 'tool_call_done', name: 'pick', id: 'pick-id', input: {} };
      yield { type: 'done', stopReason: 'tool_use', usage };
    },
  };
  const kernel = await createAgentKernel({
    profile: 'minimal',
    models: [{ key: 'main', modelId: 'test', protocol: 'chat', adapter }],
    tools: [
      defineTool({
        name: 'pick',
        description: '选择目录',
        schema: z.object({}),
        userInput: true,
        readOnly: true,
        async execute(_, ctx) {
          assert.ok(ctx.waitForUserInput);
          return ctx.waitForUserInput(async (signal) => {
            seen = signal;
            waiting.resolve();
            await release.promise;
            return '已选择';
          });
        },
      }),
    ],
  });
  t.after(async () => {
    release.resolve();
    await kernel.close();
  });
  const { service } = kernel;
  const session = await service.createSession('选择目录');
  const run = await service.startRun(session.id, { modelKey: 'main', input: '选择目录' });
  await Promise.race([waiting.promise, run.completion]);
  await service.abortRun(run.runId);
  assert.equal((await run.completion).status, 'cancelled');
  assert.equal(seen?.aborted, true);
  assert.equal(calls, 1);
});

test('独立推理仅在上游明确可重发或请求未送达时重试，已输出后断流直接报错', async (t) => {
  const { setImmediate } = await import('node:timers/promises');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      attempts++;
      const mode = request.systemPrompts[0]?.text;
      if (mode === '断流') {
        yield { type: 'text_delta', delta: '半句' };
        return;
      }
      if (mode === '未送达') {
        throw Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' });
      }
      if (attempts === 1) {
        const headers = new Headers();
        if (mode !== '网关') {
          headers.set('x-should-retry', mode === '允许' ? 'true' : 'false');
        }
        throw Object.assign(new Error('网关错误'), { status: mode === '禁止' ? 503 : 502, headers });
      }
      yield { type: 'text_delta', delta: '完整回答' };
      yield { type: 'done', stopReason: 'end_turn', usage };
    },
  };
  const kernel = await createAgentKernel({ models: [{ key: 'main', modelId: 'test', protocol: 'chat', adapter }] });
  t.after(() => kernel.close());
  for (const systemPrompt of ['断流', '网关', '禁止', '未送达', '允许']) {
    attempts = 0;
    const result = kernel.generate({ ...input, systemPrompt });
    const checked =
      systemPrompt === '允许'
        ? result.then((value) => assert.equal(value.text, '完整回答'))
        : assert.rejects(result, { code: systemPrompt === '断流' ? 'MODEL_STREAM_INCOMPLETE' : 'MODEL_STREAM_ERROR' });
    for (let i = 0; i < 3; i++) {
      await setImmediate();
      t.mock.timers.tick(10_000);
    }
    await checked;
    assert.equal(attempts, systemPrompt === '未送达' ? 4 : systemPrompt === '允许' ? 2 : 1, systemPrompt);
  }
});

test('独立推理拒绝截断结果，关闭内核会中止尚未返回的适配器', { timeout: 5000 }, async () => {
  const started = createGate();
  const release = createGate();
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      if (request.systemPrompts.length) {
        started.resolve();
        await release.promise;
      }
      yield { type: 'text_delta', delta: '不完整' };
      yield { type: 'done', stopReason: 'max_tokens', usage };
    },
  };
  const kernel = await createAgentKernel({ models: [{ key: 'main', modelId: 'test', protocol: 'chat', adapter }] });
  try {
    await assert.rejects(kernel.generate(input), { code: 'GENERATION_INCOMPLETE' });
    const aborted = assert.rejects(kernel.generate({ ...input, systemPrompt: '等待' }), /kernel is closing/);
    await started.promise;
    await kernel.close();
    await aborted;
    await assert.rejects(kernel.generate(input), /kernel is closing/);
  } finally {
    release.resolve();
    await kernel.close();
  }
});
