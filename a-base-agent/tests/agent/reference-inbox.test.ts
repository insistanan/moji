import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { z } from 'zod';
import {
  AgentClientError,
  AgentService,
  AgentServiceError,
  HttpAgentClient,
  createAgentKernel,
  defineTool,
  type AgentKernelExtensionContext,
  type ModelAdapter,
  type ModelRequest,
  type ReferenceData,
} from '#agent/index.ts';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import { agentErrorHandler, createAgentRouter } from '#server/agent-routes.ts';
import {
  closeHttpServer,
  createGate,
  createServiceFixture,
  recordingModel,
  startHttpServer,
} from '#tests/agent-fixtures.ts';

function textOf(request: ModelRequest): string {
  return request.messages
    .flatMap((message) => message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])))
    .join('\n');
}

test('并行工具结果完整提交后于自然续轮消费资料，并先于同一提交点的插话', { timeout: 5000 }, async () => {
  const requests: ModelRequest[] = [];
  const bothStarted = createGate();
  let startedTools = 0;
  const releaseTool = createGate();
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      requests.push(structuredClone(request));
      if (requests.length === 1) {
        yield { type: 'tool_call_done', id: 'lookup-a', name: 'lookup', input: { area: 'db' } };
        yield { type: 'tool_call_done', id: 'lookup-b', name: 'lookup', input: { area: 'deploy' } };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 5, outputTokens: 1 } };
      } else {
        yield { type: 'text_delta', delta: '完成' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1 } };
      }
    },
  };
  const kernel = await createAgentKernel({
    profile: 'minimal',
    models: [{ key: 'main', modelId: 'test', protocol: 'chat', adapter }],
    tools: [
      defineTool({
        name: 'lookup',
        description: '查询项目资料',
        schema: z.object({ area: z.string() }),
        readOnly: true,
        concurrencySafe: true,
        execute: async ({ area }) => {
          if (++startedTools === 2) {
            bothStarted.resolve();
          }
          await releaseTool.promise;
          if (area === 'deploy') {
            throw new Error('部署查询失败');
          }
          return `${area} 查询结果`;
        },
      }),
    ],
  });
  try {
    const session = await kernel.service.createSession('自然续轮');
    const started = await kernel.service.startRun(session.id, { modelKey: 'main', input: '先调用工具' });
    await bothStarted.promise;
    // 工具执行阶段入箱：不改变当前请求快照，也不插进 tool_call 与 tool_result 之间。
    const appended = await kernel.service.appendReferences(session.id, {
      anchorMessageId: (await kernel.service.getSessionState(session.id)).activeBranch[0]!.id,
      references: [{ source: 'memory', key: 'late:v1', text: '迟到的部署资料' }],
    });
    assert.deepEqual(appended, { queued: 1, duplicates: 0 });
    const steering = await kernel.service.steerRun(session.id, { runId: started.runId, input: '插话内容' });
    assert.equal(steering.queuedCount, 1);
    releaseTool.resolve();
    assert.equal((await started.completion).status, 'completed');

    assert.equal(requests.length, 2);
    assert.deepEqual(
      requests[0]!.tools.map((tool) => tool.name),
      ['lookup']
    );
    assert.doesNotMatch(textOf(requests[0]!), /迟到的部署资料/);
    const branch = (await kernel.service.getSessionState(session.id)).activeBranch;
    assert.deepEqual(
      branch.map((message) => message.reference?.key ?? message.role),
      ['user', 'assistant', 'tool', 'late:v1', 'user', 'assistant']
    );
    const history = await kernel.service.getSessionHistory(session.id);
    assert.deepEqual(
      history.allMessages.map((message) => message.id),
      branch.map((message) => message.id)
    );
    const secondRequest = textOf(requests[1]!);
    assert.match(secondRequest, /迟到的部署资料[\s\S]*插话内容/);
    // 提交历史和下一次请求都要等两个调用的结果齐备。
    for (const messages of [branch, requests[1]!.messages]) {
      const toolIndex = messages.findIndex((message) => message.role === 'tool');
      assert.ok(toolIndex >= 0);
      const results = messages[toolIndex]!.content.filter((block) => block.type === 'tool_result');
      assert.deepEqual(
        results.map(({ toolCallId, isError }) => [toolCallId, isError]),
        [
          ['lookup-a', false],
          ['lookup-b', true],
        ]
      );
      assert.match(JSON.stringify(results[0]!.content), /db 查询结果/);
      assert.match(JSON.stringify(results[1]!.content), /部署查询失败/);
      assert.equal(messages[toolIndex + 1]?.id, branch[3]!.id);
    }
  } finally {
    releaseTool.resolve();
    await kernel.close();
  }
});

test('输出中入箱不修改当前请求或触发续轮，下次启动先投递再提交显式资料和输入', { timeout: 5000 }, async () => {
  const streaming = createGate();
  const finish = createGate();
  const requests: ModelRequest[] = [];
  const { service, repo } = await createServiceFixture({
    protocol: 'chat',
    async *stream(request) {
      requests.push(request);
      yield { type: 'text_delta', delta: '已开始' };
      if (requests.length === 1) {
        streaming.resolve();
        await finish.promise;
      }
      yield { type: 'text_delta', delta: '，完成' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } };
    },
  });
  try {
    const sessionId = 'service-test';
    const first = await service.startRun(sessionId, { input: '第一问' });
    await streaming.promise;
    const before = structuredClone(requests[0]!.messages);
    const anchorMessageId = (await service.getRun(first.runId)).triggerMessageId!;
    const batch = {
      anchorMessageId,
      runId: first.runId,
      references: [
        { source: 'project', key: 'first', text: '第一条晚到资料' },
        { source: 'project', key: 'second', text: '第二条晚到资料' },
      ],
    };
    await assert.rejects(
      service.appendReferences('other-session', batch),
      (error) => error instanceof AgentServiceError && error.code === 'REFERENCE_ANCHOR_NOT_FOUND'
    );
    assert.equal((await service.getReferenceInboxStats('other-session')).pending, 0);
    assert.deepEqual(await service.appendReferences(sessionId, batch), { queued: 2, duplicates: 0 });
    finish.resolve();
    assert.equal((await first.completion).status, 'completed');
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0]!.messages, before);
    assert.equal((await service.getReferenceInboxStats(sessionId)).pending, 2);
    const next = await service.startRun(sessionId, {
      input: '第二问',
      references: [{ source: 'project', key: 'explicit', text: '指定资料' }],
    });
    assert.equal((await next.completion).status, 'completed');
    assert.equal(requests.length, 2);
    assert.match(textOf(requests[1]!), /第一条晚到资料[\s\S]*第二条晚到资料[\s\S]*指定资料[\s\S]*第二问/);
    const { activeBranch } = await service.getSessionState(sessionId);
    assert.deepEqual(
      activeBranch.map((message) => message.reference?.key ?? message.role),
      ['user', 'assistant', 'first', 'second', 'explicit', 'user', 'assistant']
    );
    assert.equal((await service.getRun(next.runId)).triggerMessageId, activeBranch[5]!.id);
    assert.equal((await service.getReferenceInboxStats(sessionId)).counts.committed, 2);
  } finally {
    finish.resolve();
    await service.close();
    await repo.close();
  }
});

test('空闲入箱不唤醒模型，重启后只在下一次新输入前投递一次', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'reference-inbox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requests: ModelRequest[] = [];
  const config = { dbPath: join(dir, 'sessions.db'), models: [recordingModel(requests)] };
  const id = 'idle';
  const context = '仅首轮有效的临时背景';
  const first = await createAgentKernel(config);
  try {
    const { service } = first;
    await service.createSession('空闲入箱', id);
    const started = await service.startRun(id, { modelKey: 'main', input: '第一问', context });
    assert.equal((await started.completion).status, 'completed');
    assert.ok(requests[0]!.systemPrompts.some((prompt) => prompt.text.includes(context)));
    const before = await service.getSessionState(id);
    const reference = { source: 'memory', key: 'deploy:v3', text: '部署使用 Docker。' };
    const appended = await service.appendReferences(id, {
      anchorMessageId: before.activeBranch[0]!.id,
      runId: started.runId,
      references: [reference, reference],
    });
    assert.deepEqual(appended, { queued: 1, duplicates: 1 });
    assert.equal(requests.length, 1);
    assert.equal((await service.getSessionState(id)).session.activeLeafId, before.session.activeLeafId);
  } finally {
    await first.close();
  }

  const second = await createAgentKernel(config);
  try {
    const { service } = second;
    for (const input of ['第二问', '第三问']) {
      const run = await service.startRun(id, { modelKey: 'main', input });
      assert.equal((await run.completion).status, 'completed');
    }
    assert.equal(requests.length, 3);
    assert.match(textOf(requests[1]!), /部署使用 Docker[\s\S]*第二问/);
    assert.ok(!JSON.stringify(requests.slice(1)).includes(context));
    const { allMessages } = await service.getSessionHistory(id);
    assert.ok(!JSON.stringify(allMessages).includes(context));
    assert.deepEqual(
      allMessages.map((message) => message.reference?.key ?? message.role),
      ['user', 'assistant', 'deploy:v3', 'user', 'assistant', 'user', 'assistant']
    );
  } finally {
    await second.close();
  }
});

test('新输入或同批其他资料挤出旧回合时，显式指定的资料仍然可见', async () => {
  const requests: ModelRequest[] = [];
  const kernel = await createAgentKernel({
    models: [recordingModel(requests)],
    runtimeOptions: { maxHistoryTokens: 100 },
  });
  try {
    const { service } = kernel;
    const { id } = await service.createSession('窗口内复用');
    const shared = { source: 'project', key: 'db:v1', text: '项目数据库' };
    for (const references of [[shared], [shared, { source: 'project', key: 'deploy:v1', text: '部署资料' }]]) {
      const run = await service.startRun(id, { modelKey: 'main', input: '继续', references });
      assert.equal((await run.completion).status, 'completed');
    }
    assert.equal(textOf(requests[1]!).match(/项目数据库/g)?.length, 1);
    assert.match(textOf(requests[1]!), /部署资料[\s\S]*继续/);
  } finally {
    await kernel.close();
  }
});

test('显式历史裁剪后可重新召回同版本，收件箱消费使用相同窗口', async () => {
  const requests: ModelRequest[] = [];
  const kernel = await createAgentKernel({
    models: [recordingModel(requests)],
    runtimeOptions: { maxHistoryTokens: 100 },
  });
  try {
    const { service } = kernel;
    const { id } = await service.createSession('裁剪后召回');
    const references = [{ source: 'memory', key: 'v1', text: '部署使用容器' }];
    const first = await service.startRun(id, { modelKey: 'main', input: '项目'.repeat(60), references });
    assert.equal((await first.completion).status, 'completed');
    const second = await service.startRun(id, { modelKey: 'main', input: '新话题' });
    assert.equal((await second.completion).status, 'completed');
    assert.doesNotMatch(textOf(requests[1]!), /部署使用容器/);
    const anchorMessageId = (await service.getRun(second.runId)).triggerMessageId!;
    assert.deepEqual(await service.appendReferences(id, { anchorMessageId, references }), { queued: 1, duplicates: 0 });
    const next = await service.startRun(id, { modelKey: 'main', input: '如何部署？' });
    assert.equal((await next.completion).status, 'completed');
    assert.match(textOf(requests[2]!), /部署使用容器/);
    assert.equal((await service.getReferenceInboxStats(id)).counts.committed, 1);
  } finally {
    await kernel.close();
  }
});

test('消费为生效摘要和真实输入留位，整条跳过超限项并计入诊断', async () => {
  const requests: ModelRequest[] = [];
  const repo = new SqliteSessionRepository<Record<string, unknown>>(':memory:');
  const kernel = await createAgentKernel({
    repo,
    models: [recordingModel(requests)],
    runtimeOptions: { maxHistoryTokens: 100 },
  });
  try {
    const { service } = kernel;
    const { id } = await service.createSession('摘要预算');
    const first = await service.startRun(id, { modelKey: 'main', input: '起点' });
    assert.equal((await first.completion).status, 'completed');
    const anchorMessageId = (await service.getSessionState(id)).session.activeLeafId!;
    await repo.setContextSummary(id, '摘'.repeat(210), anchorMessageId);
    await service.appendReferences(id, { anchorMessageId, references: [{ source: 'memory', text: '可选资料' }] });
    const next = await service.startRun(id, { modelKey: 'main', input: '继续对话' });
    assert.equal((await next.completion).status, 'completed');
    assert.match(textOf(requests[1]!), /继续对话/);
    assert.doesNotMatch(textOf(requests[1]!), /可选资料/);
    const stats = await service.getReferenceInboxStats(id);
    assert.equal(stats.counts.skipped, 1);
    assert.deepEqual(stats.reasons, { window_budget: 1 });
  } finally {
    await kernel.close();
    await repo.close();
  }
});

test('按实际模型为静态提示和动态上下文留位，每轮只选模和生成上下文一次', async () => {
  const requests: ModelRequest[] = [];
  const { adapter } = recordingModel(requests);
  const repo = new SqliteSessionRepository<Record<string, unknown>>(':memory:');
  let selections = 0;
  let contexts = 0;
  const service = new AgentService({
    repo,
    createInitialState: () => ({}),
    resolveModel: () => ({ adapter, model: 'large', reasoningEffort: 'off', contextWindow: 8_000 }),
    autoCompact: { enabled: false },
    runtime: {
      tools: [],
      resolveTurnModel() {
        selections++;
        return { adapter, model: 'small', contextWindow: 300 };
      },
      // 少计任意一项都会让可选资料误入小模型窗口。
      buildSystemPrompts: () => [{ text: '指令'.repeat(100) }],
      buildDynamicContext() {
        contexts++;
        return '当前状态'.repeat(40);
      },
    },
  });
  try {
    const { id } = await service.createSession('动态上下文');
    const first = await service.startRun(id, { input: '开始' });
    assert.equal((await first.completion).status, 'completed');
    await service.appendReferences(id, {
      anchorMessageId: (await service.getRun(first.runId)).triggerMessageId!,
      references: [{ source: 'project', text: '部署资料'.repeat(50) }],
    });
    const next = await service.startRun(id, { input: '第二问', context: '本次临时背景' });
    assert.equal((await next.completion).status, 'completed');
    assert.equal(selections, 2);
    assert.equal(contexts, 2);
    assert.equal(requests[1]!.model, 'small');
    assert.match(textOf(requests[1]!), /第二问[\s\S]*当前状态/);
    assert.doesNotMatch(textOf(requests[1]!), /部署资料/);
    assert.deepEqual((await service.getReferenceInboxStats(id)).reasons, { window_budget: 1 });
  } finally {
    await service.close();
    await repo.close();
  }
});

test('选模期间过期的资料不占用后续资料的投递额度', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const requests: ModelRequest[] = [];
  const repo = new SqliteSessionRepository<Record<string, unknown>>(':memory:');
  const { adapter } = recordingModel(requests);
  const service = new AgentService({
    repo,
    createInitialState: () => ({}),
    referencePolicy: { maxItemTokens: 45, maxBatchTokens: 45, maxPendingAgeMs: 100 },
    resolveModel: () => ({ adapter, model: 'test', reasoningEffort: 'off' }),
    runtime: {
      tools: [],
      buildSystemPrompts: () => [],
      resolveTurnModel() {
        if (requests.length === 1) {
          t.mock.timers.tick(50);
        }
        return { adapter, model: 'test' };
      },
    },
  });
  try {
    const { id } = await service.createSession('投递期限');
    const first = await service.startRun(id, { input: '开始' });
    assert.equal((await first.completion).status, 'completed');
    const anchorMessageId = (await service.getRun(first.runId)).triggerMessageId!;
    await service.appendReferences(id, { anchorMessageId, references: [{ source: 'project', text: '过期资料' }] });
    t.mock.timers.tick(50);
    await service.appendReferences(id, { anchorMessageId, references: [{ source: 'project', text: '有效资料' }] });
    const next = await service.startRun(id, { input: '继续' });
    assert.equal((await next.completion).status, 'completed');
    assert.doesNotMatch(textOf(requests[1]!), /过期资料/);
    assert.match(textOf(requests[1]!), /有效资料[\s\S]*继续/);
    const stats = await service.getReferenceInboxStats(id);
    assert.deepEqual(stats.reasons, { expired: 1 });
    assert.equal(stats.counts.committed, 1);
  } finally {
    await service.close();
    await repo.close();
  }
});

test('同批显式资料优先占用预算，待投递项保序且不挤掉新输入', async () => {
  const requests: ModelRequest[] = [];
  const repo = new SqliteSessionRepository<Record<string, unknown>>(':memory:');
  const kernel = await createAgentKernel({
    repo,
    models: [recordingModel(requests)],
    referencePolicy: { maxItemTokens: 100, maxBatchTokens: 110 },
  });
  try {
    const { service } = kernel;
    const { id } = await service.createSession('合并预算');
    const first = await service.startRun(id, { modelKey: 'main', input: '开始' });
    assert.equal((await first.completion).status, 'completed');
    const anchorMessageId = (await service.getRun(first.runId)).triggerMessageId!;
    await service.appendReferences(id, {
      anchorMessageId,
      references: [
        { source: 'project', key: 'large', text: '资料'.repeat(50) },
        { source: 'project', key: 'small', text: '可用资料' },
      ],
    });
    await repo.setContextSummary(id, '已完成初始设置', (await service.getSessionState(id)).session.activeLeafId!);
    const next = await service.startRun(id, {
      modelKey: 'main',
      input: '新问题',
      references: [{ source: 'project', key: 'explicit', text: '指定'.repeat(45) }],
    });
    assert.equal((await next.completion).status, 'completed');
    assert.ok(requests[1]!.systemPrompts.some((prompt) => prompt.text.includes('已完成初始设置')));
    assert.match(JSON.stringify(requests[1]!.messages[0]!.content), /可用资料/);
    assert.match(textOf(requests[1]!), /可用资料[\s\S]*指定[\s\S]*新问题/);
    const { activeBranch } = await service.getSessionState(id);
    assert.deepEqual(
      activeBranch.flatMap((message) => (message.reference ? [message.reference.key] : [])),
      ['small', 'explicit']
    );
    assert.deepEqual((await service.getReferenceInboxStats(id)).reasons, { window_budget: 1 });
  } finally {
    await kernel.close();
    await repo.close();
  }
});

test('并发追加同键只入箱一次，提交时同键的显式资料优先，重复与冲突分别计数', async () => {
  const requests: ModelRequest[] = [];
  const kernel = await createAgentKernel({
    models: [recordingModel(requests)],
  });
  try {
    const { service } = kernel;
    const { id } = await service.createSession('同键投递');
    const first = await service.startRun(id, { modelKey: 'main', input: '开始' });
    assert.equal((await first.completion).status, 'completed');
    const anchorMessageId = (await service.getRun(first.runId)).triggerMessageId!;
    const shared = { source: 'project', key: 'db:v1', text: '项目数据库' };
    const pending = { source: 'project', key: 'deploy:v1', text: '待投递的旧说明' };
    const receipts = await Promise.all([
      service.appendReferences(id, { anchorMessageId, references: [shared, pending] }),
      service.appendReferences(id, { anchorMessageId, references: [shared] }),
    ]);
    assert.equal(receipts[0].queued + receipts[1].queued, 2);
    assert.equal(receipts[0].duplicates + receipts[1].duplicates, 1);
    const next = await service.startRun(id, {
      modelKey: 'main',
      input: '继续',
      references: [shared, { ...pending, text: '本次指定的说明' }],
    });
    assert.equal((await next.completion).status, 'completed');
    assert.deepEqual((await service.getReferenceInboxStats(id)).reasons, { duplicate: 1, conflict: 1 });
    assert.equal(textOf(requests[1]!).match(/项目数据库/g)?.length, 1);
    assert.doesNotMatch(textOf(requests[1]!), /待投递的旧说明/);
    assert.match(textOf(requests[1]!), /本次指定的说明[\s\S]*继续/);
  } finally {
    await kernel.close();
  }
});

test('同键冲突、容量与分支切换给出可区分错误，切回旧叶子也不复活旧回调', async () => {
  const kernel = await createAgentKernel({ models: [recordingModel()], referencePolicy: { maxPendingItems: 2 } });
  try {
    const { service } = kernel;
    const { id } = await service.createSession('冲突与分支');
    const started = await service.startRun(id, { modelKey: 'main', input: '起头' });
    assert.equal((await started.completion).status, 'completed');
    const initial = await service.getSessionState(id);
    const anchorMessageId = initial.activeBranch[0]!.id;
    const original = { source: 'memory', key: 'same:v1', text: '正文 A' };
    const changed = { ...original, text: '正文 B' };
    const version = { ...changed, key: 'same:v2' };
    const append = (references: ReferenceData[], runId?: string) =>
      service.appendReferences(id, { anchorMessageId, runId, references });
    await assert.rejects(append([original], 'other-run'), { code: 'REFERENCE_RUN_MISMATCH' });
    await assert.rejects(append([original, changed]), { code: 'REFERENCE_CONFLICT' });
    assert.equal((await service.getReferenceInboxStats(id)).pending, 0);
    await append([original]);
    await assert.rejects(append([changed]), { code: 'REFERENCE_CONFLICT' });
    assert.deepEqual(await append([version]), { queued: 1, duplicates: 0 });
    assert.deepEqual(await append([version]), { queued: 0, duplicates: 1 });
    const late = [{ ...version, key: 'same:v3' }];
    await assert.rejects(append(late), { code: 'REFERENCE_INBOX_FULL' });

    await service.switchBranch(id, anchorMessageId);
    await assert.rejects(append(late), { code: 'REFERENCE_ANCHOR_STALE' });
    await service.switchBranch(id, initial.session.activeLeafId);
    await assert.rejects(append(late, started.runId), { code: 'REFERENCE_ANCHOR_STALE' });
    const next = await service.startRun(id, { modelKey: 'main', input: '继续' });
    assert.equal((await next.completion).status, 'completed');
    assert.ok(!(await service.getSessionHistory(id)).allMessages.some((message) => message.reference));
  } finally {
    await kernel.close();
  }
});

test('取消来源运行后拒绝旧回调，删除会话时清理剩余资料', { timeout: 5000 }, async () => {
  const started = createGate();
  const release = createGate();
  const { service, repo } = await createServiceFixture({
    protocol: 'chat',
    async *stream() {
      started.resolve();
      await release.promise;
      yield { type: 'text_delta', delta: '答复' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  });
  try {
    const id = 'service-test';
    const references = [{ source: 'memory', text: '待投递资料' }];
    const slow = await service.startRun(id, { input: '慢任务' });
    await started.promise;
    const anchorMessageId = (await service.getRun(slow.runId)).triggerMessageId!;
    assert.equal((await service.appendReferences(id, { anchorMessageId, references })).queued, 1);
    await service.abortRun(slow.runId);
    release.resolve();
    assert.equal((await slow.completion).status, 'cancelled');
    const stats = await service.getReferenceInboxStats(id);
    assert.equal(stats.pending, 0);
    assert.deepEqual(stats.reasons, { source_run_failed: 1 });
    await assert.rejects(service.appendReferences(id, { anchorMessageId, references }), {
      code: 'REFERENCE_ANCHOR_STALE',
    });

    const next = await service.startRun(id, { input: '继续' });
    assert.equal((await next.completion).status, 'completed');
    const batch = { anchorMessageId: (await service.getRun(next.runId)).triggerMessageId!, references };
    assert.equal((await service.appendReferences(id, batch)).queued, 1);
    await service.deleteSession(id);
    await assert.rejects(service.appendReferences(id, batch), { code: 'SESSION_NOT_FOUND' });
    await service.createSession('重新创建', id);
    assert.equal((await service.getReferenceInboxStats(id)).pending, 0);
  } finally {
    release.resolve();
    await service.close();
    await repo.close();
  }
});

test('SDK、HTTP 与受控扩展入口给出相同的接收结果，且扩展拿不到仓储', { timeout: 8000 }, async () => {
  let extensionContext!: AgentKernelExtensionContext<Record<string, unknown>>;
  const kernel = await createAgentKernel({
    models: [recordingModel()],
    extensions: [
      {
        id: 'memory-adapter',
        setup(ctx) {
          extensionContext = ctx;
        },
      },
    ],
  });
  const app = express();
  app.use(express.json());
  app.use(createAgentRouter(kernel.service));
  app.use(agentErrorHandler);
  const { server, address } = await startHttpServer(app);
  const client = new HttpAgentClient(`http://127.0.0.1:${address.port}`);
  try {
    const session = await kernel.service.createSession('追加入口');
    const started = await kernel.service.startRun(session.id, { modelKey: 'main', input: '开始' });
    assert.equal((await started.completion).status, 'completed');
    const anchor = (await kernel.service.getSessionState(session.id)).activeBranch[0]!.id;

    for (const target of [kernel.service, client]) {
      for (const invalid of ['正文\0尾部', '无效代理项\ud800']) {
        await assert.rejects(
          target.appendReferences(session.id, {
            anchorMessageId: anchor,
            references: [
              { source: 'memory', text: '前一条有效' },
              { source: 'memory', text: invalid },
            ],
          }),
          { code: 'INVALID_REFERENCES' }
        );
      }
      assert.equal((await target.getReferenceInboxStats(session.id)).pending, 0);
    }
    const batch = {
      anchorMessageId: anchor,
      references: [{ source: 'memory', key: 'ext:v1', text: '扩展资料' }],
    };
    assert.deepEqual(await extensionContext.appendReferences(session.id, batch), { queued: 1, duplicates: 0 });
    for (const target of [kernel.service, client]) {
      assert.deepEqual(await target.appendReferences(session.id, batch), { queued: 0, duplicates: 1 });
    }
    assert.equal('repo' in extensionContext, false);

    // 诊断只给数量、等待时长与原因，不复制资料正文。
    const stats = await client.getReferenceInboxStats(session.id);
    assert.equal(stats.pending, 1);
    assert.equal(stats.counts.pending, 1);
    assert.equal(typeof stats.oldestPendingAgeMs, 'number');
    assert.equal(JSON.stringify(stats).includes('扩展资料'), false);
    assert.deepEqual(stats.reasons, {});
    const query = { sessionId: session.id, types: ['message_committed'] };
    const received = await client.queryEvents(query);
    assert.ok(!received.events.some((event) => event.type === 'message_committed' && event.message.reference));
    const next = await kernel.service.startRun(session.id, { modelKey: 'main', input: '继续' });
    assert.equal((await next.completion).status, 'completed');
    const committed = await client.queryEvents({ ...query, after: received.nextCursor });
    assert.deepEqual(
      committed.events.map(
        (event) => event.type === 'message_committed' && (event.message.reference?.key ?? event.message.role)
      ),
      ['ext:v1', 'user', 'assistant']
    );
    assert.equal((await client.getReferenceInboxStats(session.id)).counts.committed, 1);
    const rawStats = await fetch(`http://127.0.0.1:${address.port}/api/sessions/${session.id}/references`);
    assert.equal(rawStats.status, 200);
    assert.equal((await rawStats.text()).includes('扩展资料'), false);

    await assert.rejects(
      client.appendReferences(session.id, {
        anchorMessageId: 'missing',
        references: [{ source: 'memory', text: 'x' }],
      }),
      (error: unknown) => error instanceof AgentClientError && error.code === 'REFERENCE_ANCHOR_NOT_FOUND'
    );
    const response = await fetch(`http://127.0.0.1:${address.port}/api/sessions/${session.id}/references`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ anchorMessageId: anchor, references: [] }),
    });
    assert.equal(response.status, 400);
  } finally {
    await closeHttpServer(server);
    await kernel.close();
  }
});

test('摘要移出旧资料后，同锚点重试仍返回重复，新锚点可以重新入箱', async () => {
  const { repo, service } = await createServiceFixture(recordingModel().adapter);
  try {
    const id = 'service-test';
    const references = [{ source: 'memory', key: 'deploy:v1', text: '部署使用 Docker。' }];
    const first = await service.startRun(id, { input: '部署怎么配置？', references });
    assert.equal((await first.completion).status, 'completed');
    const anchorMessageId = (await service.getSessionState(id)).session.activeLeafId!;
    const retry = () => service.appendReferences(id, { anchorMessageId, references });
    assert.deepEqual(await retry(), { queued: 0, duplicates: 1 });
    await repo.setContextSummary(id, '较早对话的摘要', anchorMessageId);
    assert.deepEqual(await retry(), { queued: 0, duplicates: 1 });
    const next = await service.startRun(id, { input: '继续讨论部署' });
    assert.equal((await next.completion).status, 'completed');
    const newAnchor = (await service.getRun(next.runId)).triggerMessageId!;
    assert.deepEqual(await service.appendReferences(id, { anchorMessageId: newAnchor, references }), {
      queued: 1,
      duplicates: 0,
    });
    assert.equal((await service.getReferenceInboxStats(id)).pending, 1);
  } finally {
    await service.close();
    await repo.close();
  }
});
