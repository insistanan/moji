import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { z } from 'zod';
import {
  AgentClientError,
  createAgentKernel,
  defineTool,
  HttpAgentClient,
  type ModelAdapter,
  type ModelRequest,
  type QuestionAnswer,
  type QuestionPolicy,
} from '#agent/index.ts';
import { closeHttpServer, createGate, runCliCommand, startHttpServer } from '#tests/agent-fixtures.ts';

const question = {
  question: '希望导出哪种格式？',
  options: [{ label: 'Excel', description: '保留公式' }, { label: 'CSV' }],
};
const waitMs = 30 * 60_000;
const defaults = '用户没有给出建议';

// 离线模型在第二轮记录实际收到的结果，不经过外部服务。
async function startInteraction(
  t: TestContext,
  calls: Array<{ id: string; name: string; input: Record<string, unknown> }> = [
    { id: 'ask', name: 'question', input: question },
  ],
  questionPolicy?: QuestionPolicy
) {
  const requests: ModelRequest[] = [];
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      requests.push(request);
      const usage = { inputTokens: 4, outputTokens: 1 };
      if (requests.length === 1) {
        for (const call of calls) {
          yield { type: 'tool_call_done', ...call };
        }
        yield { type: 'done', stopReason: 'tool_use', usage };
      } else {
        yield { type: 'text_delta', delta: '继续处理' };
        yield { type: 'done', stopReason: 'end_turn', usage };
      }
    },
  };
  const kernel = await createAgentKernel({
    profile: 'minimal',
    models: [{ key: 'm', modelId: 'test', protocol: 'chat', adapter }],
    governance: { enableQuestions: true, questionPolicy },
    runtimeOptions: { maxRunDurationMs: 10_000, defaultToolTimeoutMs: 100 },
    tools: [
      defineTool({
        name: 'save',
        description: '保存',
        schema: z.object({}),
        requiresApproval: true,
        execute: () => '已保存',
      }),
    ],
  });
  t.after(() => kernel.close());
  const { service } = kernel;
  const session = await service.createSession('交互', undefined, { approvalMode: 'always_ask' });
  const asked = createGate();
  const approval = createGate();
  service.events.on('question_requested', asked.resolve);
  service.events.on('tool_approval_requested', approval.resolve);
  const run = await service.startRun(session.id, { input: '导出表格', modelKey: 'm' });
  const pending = async () => {
    await Promise.race([asked.promise, run.completion]);
    const state = await service.getRunState(run.runId);
    assert.ok(state.pendingQuestion);
    assert.equal(state.pendingApproval, null);
    return state.pendingQuestion;
  };
  const results = async () => {
    assert.equal((await run.completion).status, 'completed');
    assert.equal(requests.length, 2);
    assert.ok(requests[0]!.tools.some((tool) => tool.name === 'question'));
    const message = requests[1]!.messages.find((item) => item.role === 'tool');
    assert.ok(message);
    return message.content.filter((block) => block.type === 'tool_result');
  };
  return { service, session, run, requests, approval, pending, results };
}

test('审批可一直等待，随后提问在第 30 分钟返回默认回答，两次等待均不消耗预算', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  t.mock.method(performance, 'now', () => Date.now());
  const { service, session, run, approval, pending, results } = await startInteraction(t, [
    { id: 'write', name: 'save', input: {} },
    { id: 'ask', name: 'question', input: question },
  ]);
  await approval.promise;
  t.mock.timers.tick(24 * 60 * 60_000);
  const state = await service.getRunState(run.runId);
  assert.equal(state.run.status, 'waiting_approval');
  assert.equal(state.pendingApproval?.expiresAt, undefined);
  assert.equal(state.pendingQuestion, undefined);
  await assert.rejects(service.answerQuestion(run.runId, 'write', { skip: true }), { code: 'QUESTION_NOT_FOUND' });
  await service.approveTool(run.runId, 'write', true);
  const current = await pending();
  assert.equal(current.expiresAt, Date.now() + waitMs);
  t.mock.timers.tick(waitMs - 1);
  assert.deepEqual((await service.getSessionState(session.id)).pendingQuestion, current);
  t.mock.timers.tick(1);
  const blocks = await results();
  assert.deepEqual(
    blocks.map((block) => block.content),
    [[{ type: 'text', text: '已保存' }], [{ type: 'text', text: defaults }]]
  );
  assert.equal(blocks[1]!.isError, false);
  const { events } = await service.queryEvents({ runId: run.runId });
  assert.deepEqual(
    events.filter((e) => e.type === 'question_resolved').map((e) => e.outcome),
    ['timed_out']
  );
  assert.equal(events.find((e) => e.type === 'run_finished')?.activeDurationMs, 0);
  assert.equal(events.filter((e) => e.type === 'tool_finished').at(-1)?.durationMs, 0);
  assert.equal((await service.getSessionState(session.id)).pendingQuestion, null);
});

test('宿主自定义征求意见的期限与无回答结果', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const { pending, results } = await startInteraction(t, undefined, { timeoutMs: 800, defaultAnswer: '沿用原方案' });
  assert.equal((await pending()).expiresAt, Date.now() + 800);
  t.mock.timers.tick(800);
  assert.deepEqual((await results())[0]?.content, [{ type: 'text', text: '沿用原方案' }]);
});

test('审批后只保留原先剩余的运行预算', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  t.mock.method(performance, 'now', () => Date.now());
  const { approvalAdapter, approvedIncrement, createRuntimeFixture } = await import('#tests/agent-fixtures.ts');
  const { runtime, repo, sessionId } = await createRuntimeFixture({
    adapter: approvalAdapter(),
    tools: [approvedIncrement],
    maxRunDurationMs: 100,
    hooks: {
      beforeToolExecute: () => {
        t.mock.timers.tick(60);
      },
      afterToolExecute: () => {
        t.mock.timers.tick(41);
      },
    },
    approvalHandler: async () => {
      t.mock.timers.tick(waitMs);
      return true;
    },
  });
  t.after(() => repo.close());
  const result = await runtime.run({ sessionId, userInput: '执行' });
  assert.equal((await repo.getDomainState(sessionId)).counter, 1);
  assert.equal((await repo.getRun(result.runId))?.error?.code, 'RUN_TIMEOUT');
});

test('未开启提问时，宿主自有的 question 工具仍受普通工具审批约束', { timeout: 5000 }, async (t) => {
  const { approvalAdapter } = await import('#tests/agent-fixtures.ts');
  const adapter = approvalAdapter();
  const kernel = await createAgentKernel({
    profile: 'minimal',
    models: () => ({
      model: 'test',
      reasoningEffort: 'off',
      adapter: {
        protocol: 'chat',
        async *stream(request) {
          for await (const event of adapter.stream(request)) {
            yield event.type === 'tool_call_done' ? { ...event, name: 'question' } : event;
          }
        },
      },
    }),
    tools: [
      defineTool({
        name: 'question',
        description: '宿主查询',
        schema: z.object({}),
        readOnly: true,
        execute: () => '宿主结果',
      }),
    ],
  });
  t.after(() => kernel.close());
  const { service } = kernel;
  const session = await service.createSession('自定义工具', undefined, { approvalMode: 'always_ask' });
  const requested = createGate();
  service.events.on('tool_approval_requested', requested.resolve);
  const run = await service.startRun(session.id, { input: '查询' });
  await Promise.race([requested.promise, run.completion]);
  const state = await service.getRunState(run.runId);
  assert.equal(state.pendingQuestion, undefined);
  assert.equal(state.pendingApproval?.toolName, 'question');
  await service.approveTool(run.runId, 'approval-call', true);
  assert.equal((await run.completion).status, 'completed');
});

test('单选校验失败仍可回答，首个有效提交生效且不授予审批权限', { timeout: 5000 }, async (t) => {
  const { service, run, pending, results } = await startInteraction(t);
  const current = await pending();
  const answer = (value: QuestionAnswer) => service.answerQuestion(run.runId, current.questionId, value);
  await assert.rejects(service.approveTool(run.runId, current.toolCallId, true), { code: 'APPROVAL_NOT_FOUND' });
  await assert.rejects(service.answerQuestion(run.runId, 'old', { skip: true }), { code: 'QUESTION_NOT_FOUND' });
  const invalid: QuestionAnswer[] = [
    {},
    { selected: [-1] },
    { selected: [2] },
    { selected: [1, 1] },
    { selected: [0, 1] },
    { selected: [0], text: '其他' },
    { text: '  ' },
    { text: 'a'.repeat(2001) },
  ];
  for (const value of invalid) {
    await assert.rejects(answer(value), { code: 'INVALID_ANSWER' });
  }
  current.options[1]!.label = '不可修改';
  const first = answer({ selected: [1] });
  await assert.rejects(answer({ skip: true }), { code: 'QUESTION_NOT_FOUND' });
  await first;
  assert.deepEqual((await results())[0]!.content, [{ type: 'text', text: 'CSV' }]);
});

test('到达截止时间但计时器尚未回调时，回答也按超时处理', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { service, run, pending, results } = await startInteraction(t);
  const { questionId } = await pending();
  t.mock.timers.tick(waitMs);
  await assert.rejects(service.answerQuestion(run.runId, questionId, { text: '其他' }), { code: 'QUESTION_EXPIRED' });
  assert.deepEqual((await results())[0]!.content, [{ type: 'text', text: defaults }]);
});

test('选项不足或名称重复时，直接把参数错误交给模型', { timeout: 5000 }, async (t) => {
  const { results, service, run } = await startInteraction(t, [
    { id: 'few', name: 'question', input: { ...question, options: [{ label: 'A' }] } },
    { id: 'duplicate', name: 'question', input: { ...question, options: [{ label: 'A' }, { label: ' A ' }] } },
  ]);
  const blocks = await results();
  assert.deepEqual(
    blocks.map((block) => block.isError),
    [true, true]
  );
  assert.deepEqual((await service.queryEvents({ runId: run.runId, types: ['question_requested'] })).events, []);
});

test('跳过后继续原运行，迟到的提交不能覆盖默认回答', { timeout: 5000 }, async (t) => {
  const { service, run, pending, results } = await startInteraction(t);
  const { questionId } = await pending();
  await service.answerQuestion(run.runId, questionId, { skip: true });
  assert.deepEqual((await results())[0]!.content, [{ type: 'text', text: defaults }]);
  await assert.rejects(service.answerQuestion(run.runId, questionId, { text: '其他' }), { code: 'QUESTION_NOT_FOUND' });
  const { events } = await service.queryEvents({ runId: run.runId, types: ['question_resolved'] });
  assert.deepEqual(
    events.filter((e) => e.type === 'question_resolved').map((e) => e.outcome),
    ['skipped']
  );
});

test('取消提问时保留同批已执行结果，不发送默认回答或继续请求模型', { timeout: 5000 }, async (t) => {
  const { service, session, run, requests, approval, pending } = await startInteraction(t, [
    { id: 'write', name: 'save', input: {} },
    { id: 'ask', name: 'question', input: question },
  ]);
  await approval.promise;
  await service.approveTool(run.runId, 'write', true);
  const { questionId } = await pending();
  await service.abortRun(run.runId);
  assert.equal((await run.completion).status, 'cancelled');
  assert.equal(requests.length, 1);
  const snapshot = await service.getSessionState(session.id);
  assert.equal(snapshot.pendingQuestion, null);
  const blocks = snapshot.activeBranch.at(-1)!.content.filter((block) => block.type === 'tool_result');
  assert.deepEqual(
    blocks.map((block) => [block.toolCallId, block.isError]),
    [
      ['write', false],
      ['ask', true],
    ]
  );
  assert.deepEqual(blocks[0]!.content, [{ type: 'text', text: '已保存' }]);
  await assert.rejects(service.answerQuestion(run.runId, questionId, { skip: true }), { code: 'QUESTION_NOT_FOUND' });
  const { events } = await service.queryEvents({ runId: run.runId, types: ['question_resolved', 'run_finished'] });
  assert.deepEqual(
    events.map((event) => (event.type === 'question_resolved' ? event.outcome : event.type)),
    ['cancelled', 'run_finished']
  );
});

test('重连从 SSE 快照恢复问题，脚本 CLI 查看并提交多选与自填回答', { timeout: 12_000 }, async (t) => {
  const { default: express } = await import('express');
  const { createAgentRouter, agentErrorHandler } = await import('#server/agent-routes.ts');
  const { service, session, run, pending, results } = await startInteraction(t, [
    { id: 'ask', name: 'question', input: { ...question, multiple: true } },
  ]);
  const current = await pending();
  const app = express();
  app.use(express.json());
  app.use(createAgentRouter(service));
  app.use(agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  const url = `http://127.0.0.1:${address.port}`;
  const client = new HttpAgentClient(url);
  const controller = new AbortController();
  const stream = client.streamSessionState(session.id, controller.signal);
  try {
    assert.equal((await stream.next()).value?.type, 'connected');
    const frame = (await stream.next()).value;
    assert.ok(frame?.type === 'session_snapshot');
    assert.deepEqual(frame.snapshot.pendingQuestion, current);
    controller.abort();
    await stream.return(undefined);
    await assert.rejects(
      client.answerQuestion(run.runId, current.questionId, { selected: [0, 0] }),
      (error) => error instanceof AgentClientError && error.code === 'INVALID_ANSWER'
    );
    const wait = await runCliCommand(['runs', 'wait', run.runId, '--server', url]);
    assert.equal(wait.exitCode, 3, wait.stderr);
    assert.deepEqual(JSON.parse(wait.stdout), { runId: run.runId, status: 'waiting_question', question: current });
    const answer = await runCliCommand(['runs', 'answer', run.runId, '--server', url, '--body', '-'], {
      questionId: current.questionId,
      answer: { selected: [1, 0], text: '  还有 PDF  ' },
    });
    assert.equal(answer.exitCode, 0, answer.stderr);
    assert.deepEqual((await results())[0]!.content, [{ type: 'text', text: 'CSV\nExcel\n还有 PDF' }]);
  } finally {
    controller.abort();
    await closeHttpServer(server);
  }
});
