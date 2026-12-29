import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { z } from 'zod';
import { AgentService } from '#agent/application/service/agent-service.ts';
import { HttpAgentClient } from '#agent/client/http-client.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import {
  isReferenceMessage,
  isUserInputMessage,
  MAX_SIDE_SESSION_DEPTH,
  type ModelRequest,
  type ModelStreamEvent,
} from '#agent/protocol/types.ts';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import { defineTool, toolResult } from '#agent/tools/define-tool.ts';
import { createAgentRouter } from '#server/agent-routes.ts';
import {
  closeHttpServer,
  createGate,
  createServiceFixture,
  startHttpServer,
  type TestState,
} from '#tests/agent-fixtures.ts';

test('切分支支持生成持久化旧分支摘要，按参考资料隔离并拒绝未闭合工具调用节点', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'branch-summary-'));
  const dbPath = join(dir, 'agent.db');
  const seenRequests: ModelRequest[] = [];
  let turn = 0;

  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(req): AsyncGenerator<ModelStreamEvent> {
      seenRequests.push(structuredClone(req));
      const isSummaryCall = req.systemPrompts.some((p) => p.text.includes('分支切换交接引擎'));
      if (isSummaryCall) {
        const promptText = req.messages
          .map((m) => m.content.map((b) => (b.type === 'text' ? b.text : '')).join(''))
          .join('\n');
        assert.match(promptText, /重点保留报错结论/);
        yield {
          type: 'text_delta',
          delta: '## 目标\n完成接口排查\n## 已验证的进展与结论\n已确认 502 来自超时',
        };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 20 } };
        return;
      }
      turn++;
      if (turn === 1) {
        yield { type: 'text_delta', delta: '第一轮答复' };
      } else if (turn === 2) {
        yield { type: 'text_delta', delta: '旧分支尝试 A：观察到 502 超时' };
      } else if (turn === 3) {
        yield {
          type: 'tool_call_done',
          id: 'call-write-1',
          name: 'mutate_counter',
          input: { delta: 1 },
        };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } };
        return;
      } else if (turn === 4) {
        yield { type: 'text_delta', delta: '工具执行完成' };
      } else {
        yield { type: 'text_delta', delta: '新分支已收到摘要并继续' };
      }
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 10 } };
    },
  };

  const writeTool = defineTool<z.ZodObject<{ delta: z.ZodNumber }>, TestState>({
    name: 'mutate_counter',
    description: '累加计数',
    schema: z.object({ delta: z.number() }),
    readOnly: false,
    requiresApproval: false,
    async execute(input, ctx) {
      await ctx.updateState((s) => ({ counter: s.counter + input.delta }));
      return toolResult.text(`counter=${(await ctx.getState()).counter}`);
    },
  });

  const repo = new SqliteSessionRepository<TestState>(dbPath);
  const service = new AgentService<TestState>({
    repo,
    createInitialState: () => ({ counter: 0 }),
    resolveModel: () => ({ adapter, model: 'test-model', reasoningEffort: 'off' }),
    runtime: {
      tools: [writeTool],
      sleepFn: async () => {},
      buildSystemPrompts: () => [{ text: 'Branch summary test' }],
    },
  });

  let turn1LeafId = '';
  try {
    await service.createSession('分支测试', 'branch-session');
    const r1 = await service.startRun('branch-session', { input: '第一轮问题' });
    await r1.completion;
    const snap1 = await service.getSnapshot('branch-session');
    turn1LeafId = snap1.session.activeLeafId!;
    assert.ok(turn1LeafId);

    // 旧分支第 2 轮 + 第 3 轮（包含工具调用与结果）
    const r2 = await service.startRun('branch-session', { input: '旧分支排查 502' });
    await r2.completion;
    const r3 = await service.startRun('branch-session', { input: '执行写工具' });
    await r3.completion;

    const snapBeforeSwitch = await service.getSnapshot('branch-session');
    const oldLeafId = snapBeforeSwitch.session.activeLeafId!;
    const unclosedAssistant = snapBeforeSwitch.activeBranch.find(
      (m) => m.role === 'assistant' && m.content.some((b) => b.type === 'tool_call')
    );
    assert.ok(unclosedAssistant);

    // 1. 不能停在未闭合的 tool_call 节点或不存在的节点上
    await assert.rejects(async () => await service.switchBranch('branch-session', unclosedAssistant.id), {
      code: 'INVALID_BRANCH_TARGET',
      status: 400,
    });
    await assert.rejects(async () => await service.switchBranch('branch-session', 'missing-node-id'), {
      code: 'BRANCH_TARGET_NOT_FOUND',
      status: 404,
    });

    // 2. 切回第 1 轮叶子并生成旧分支摘要
    const switched = await service.switchBranch('branch-session', turn1LeafId, {
      summarize: true,
      customInstructions: '重点保留报错结论',
    });
    assert.ok(switched.summaryMessage);
    assert.equal(switched.summaryMessage.parentId, turn1LeafId);
    assert.equal(switched.summaryMessage.role, 'user');
    assert.equal(isReferenceMessage(switched.summaryMessage), true);
    assert.equal(isUserInputMessage(switched.summaryMessage), false);
    assert.equal(switched.summaryMessage.reference?.source, 'branch_summary');
    assert.equal(switched.summaryMessage.branchSummary?.fromLeafId, oldLeafId);
    assert.equal(switched.summaryMessage.branchSummary?.commonAncestorId, turn1LeafId);
    assert.ok((switched.summarizedCount ?? 0) >= 4);

    // 3. 在新分支继续提问，确认模型收到被参考资料包装的摘要
    const rNew = await service.startRun('branch-session', { input: '基于旧结论给修复方案' });
    await rNew.completion;
    const lastReq = seenRequests.at(-1)!;
    const summaryReqMsg = lastReq.messages.find((m) => m.id === switched.summaryMessage!.id);
    assert.ok(summaryReqMsg);
    const summaryWireText = summaryReqMsg.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    assert.match(summaryWireText, /<reference-data>/);
    assert.match(summaryWireText, /已确认 502 来自超时/);
  } finally {
    await service.close();
    await repo.close();
  }

  // 4. 重新打开 SQLite 文件数据库，验证 branchSummary 元数据持久恢复
  const reopened = new SqliteSessionRepository<TestState>(dbPath);
  try {
    const branch = await reopened.getActiveBranchMessages('branch-session');
    const persisted = branch.find((m) => Boolean(m.branchSummary));
    assert.ok(persisted);
    assert.equal(persisted.reference?.source, 'branch_summary');
    assert.equal(persisted.branchSummary?.commonAncestorId, turn1LeafId);
    assert.ok((persisted.branchSummary?.messageCount ?? 0) >= 4);
  } finally {
    await reopened.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('forkSession 支持父会话运行中安全并发分叉、继承可写工具、侧边切分支、三层上限与级联删除', async () => {
  const toolEntered = createGate();
  const toolRelease = createGate();
  let mainWrites = 0;
  let sideWrites = 0;

  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(req): AsyncGenerator<ModelStreamEvent> {
      const lastUserText = [...req.messages]
        .reverse()
        .find((m) => m.role === 'user' && !m.reference)
        ?.content.map((b) => (b.type === 'text' ? b.text : ''))
        .join('');
      const hasToolResult = req.messages.at(-1)?.role === 'tool';
      if (lastUserText?.includes('阻塞主工具') && !hasToolResult) {
        yield { type: 'tool_call_done', id: 'main-call-1', name: 'blocking_write', input: { tag: 'main' } };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } };
        return;
      }
      if (lastUserText?.includes('侧边写操作') && !hasToolResult) {
        yield { type: 'tool_call_done', id: 'side-call-1', name: 'fast_write', input: { tag: 'side' } };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } };
        return;
      }
      yield { type: 'text_delta', delta: `回复：${lastUserText || '完成'}` };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 8 } };
    },
  };

  const blockingWrite = defineTool<z.ZodObject<{ tag: z.ZodString }>, TestState>({
    name: 'blocking_write',
    description: '可阻塞的写工具',
    schema: z.object({ tag: z.string() }),
    readOnly: false,
    requiresApproval: false,
    async execute(_input, ctx) {
      toolEntered.resolve();
      await toolRelease.promise;
      mainWrites++;
      await ctx.updateState((s) => ({ counter: s.counter + 1 }));
      return toolResult.text('main-wrote');
    },
  });

  const fastWrite = defineTool<z.ZodObject<{ tag: z.ZodString }>, TestState>({
    name: 'fast_write',
    description: '侧边可用的可写工具',
    schema: z.object({ tag: z.string() }),
    readOnly: false,
    requiresApproval: false,
    async execute(_input, ctx) {
      sideWrites++;
      await ctx.updateState((s) => ({ counter: s.counter + 10 }));
      return toolResult.text('side-wrote');
    },
  });

  const { repo, service } = await createServiceFixture(adapter, 1000, [blockingWrite, fastWrite]);
  const app = express();
  app.use(express.json());
  app.use(createAgentRouter(service, undefined, { includeErrorHandler: true }));
  const { server, address } = await startHttpServer(app);
  const client = new HttpAgentClient<TestState>(`http://127.0.0.1:${address.port}`);

  try {
    // 1. 先在根会话产生一轮完整对话
    const baseRun = await service.startRun('service-test', { input: '根会话第一轮' });
    await baseRun.completion;

    // 2. 启动主会话第 2 轮，阻塞在写工具执行中（此时活跃分支末尾存在未闭合的 tool_call）
    const runningMain = await service.startRun('service-test', { input: '阻塞主工具' });
    await toolEntered.promise;

    // 3. 父会话运行期间，通过 HTTP /fork 并发创建 L1 侧边会话
    const fork1 = await client.forkSession('service-test', { title: '侧边 L1' });
    assert.equal(fork1.session.side?.parentSessionId, 'service-test');
    assert.equal(fork1.session.side?.rootSessionId, 'service-test');
    assert.equal(fork1.session.side?.depth, 1);
    assert.ok(fork1.session.side?.forkBoundaryMessageId);

    // 验证克隆分支自动截掉了父会话未闭合的 tool_call，且主会话仍在运行
    const side1Snap = await service.getSnapshot(fork1.session.id);
    const hasUnclosed = side1Snap.activeBranch.some(
      (m) => m.role === 'assistant' && m.content.some((b) => b.type === 'tool_call')
    );
    assert.equal(hasUnclosed, false);

    // 4. 在父会话仍阻塞的同时，侧边 L1 并发运行并调用可写工具
    const sideRun1 = await service.startRun(fork1.session.id, { input: '侧边写操作' });
    const sideResult1 = await sideRun1.completion;
    assert.equal(sideResult1.status, 'completed');
    assert.equal(sideWrites, 1);
    assert.equal((await service.getSnapshot(fork1.session.id)).session.domainState.counter, 10);

    // 5. 侧边 L1 自身支持切分支（回退到 forkBoundaryMessageId）
    const switchedSide = await client.switchBranch(fork1.session.id, fork1.session.side!.forkBoundaryMessageId!);
    assert.equal(switchedSide.session.activeLeafId, fork1.session.side!.forkBoundaryMessageId);

    // 6. 从 L1 再分叉 L2（第 3 层）允许，从 L2 再分叉 L3 被拒绝（MAX_SIDE_SESSION_DEPTH = 2）
    assert.equal(MAX_SIDE_SESSION_DEPTH, 2);
    const fork2 = await client.forkSession(fork1.session.id, { title: '侧边 L2' });
    assert.equal(fork2.session.side?.depth, 2);
    assert.equal(fork2.session.side?.parentSessionId, fork1.session.id);
    assert.equal(fork2.session.side?.rootSessionId, 'service-test');

    await assert.rejects(async () => await service.forkSession(fork2.session.id, { title: '非法 L3' }), {
      code: 'SIDE_DEPTH_LIMIT',
      status: 409,
    });

    // 7. 放行主会话写工具并结束
    toolRelease.resolve();
    const mainEnd = await runningMain.completion;
    assert.equal(mainEnd.status, 'completed');
    assert.equal(mainWrites, 1);

    // 8. 删除根会话时自动级联清理所有空闲的 L1 / L2 侧边会话
    await service.deleteSession('service-test');
    assert.equal(await repo.getSession('service-test'), null);
    assert.equal(await repo.getSession(fork1.session.id), null);
    assert.equal(await repo.getSession(fork2.session.id), null);
  } finally {
    toolRelease.resolve();
    await closeHttpServer(server);
    await service.close();
    await repo.close();
  }
});
