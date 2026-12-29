import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import type { ToolContext, ToolDefinition } from '#agent/protocol/types.ts';
import { createGate, type TestState } from '#tests/agent-fixtures.ts';

test('等待审批期间工具被卸载，批准后仍不能执行', async (t) => {
  const { ToolExecutor } = await import('#agent/runtime/tools/tool-executor.ts');
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  t.after(() => repo.close());
  await repo.ensureSession('approval', { counter: 0 });
  let available = true;
  let executions = 0;
  const tool: ToolDefinition<Record<string, never>, TestState> = {
    name: 'write',
    description: '写入',
    requiresApproval: true,
    inputSchema: z.object({}),
    async execute() {
      executions++;
      return { content: [] };
    },
  };
  const executor = new ToolExecutor({
    repo,
    toolsByName: new Map([[tool.name, tool]]),
    hooksList: [],
    checkToolAvailability: () => (available ? undefined : '工具已卸载'),
    approvalHandler: async () => {
      available = false;
      return true;
    },
  });
  const results = await executor.executeToolCalls({
    sessionId: 'approval',
    runId: 'r',
    turnIndex: 0,
    toolCalls: [{ type: 'tool_call', id: 'c', name: tool.name, input: {} }],
    signal: new AbortController().signal,
    emit: () => {},
  });
  assert.equal(executions, 0);
  assert.equal(results[0].toolCallId, 'c');
  assert.equal(results[0].isError, true);
  assert.match(JSON.stringify(results[0].content), /工具已卸载/);
});

test('Read-only permissions and concurrency are independent, and read-only contexts reject state writes', async () => {
  const { evaluateModeToolAccess } = await import('#agent/governance/modes/mode-registry.ts');
  const { ToolExecutor } = await import('#agent/runtime/tools/tool-executor.ts');
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('readonly', { counter: 0 });
  const mode = { id: 'ask', name: '问答', description: '只读', rolePrompt: '阅读', toolPolicy: { readOnlyOnly: true } };
  const tool: ToolDefinition<Record<string, never>, TestState> = {
    name: 'query',
    description: '串行查询',
    readOnly: true,
    concurrencySafe: false,
    inputSchema: z.object({}),
    async execute(_input, ctx) {
      await ctx.updateState(() => ({ counter: 1 }));
      return { content: [] };
    },
  };
  try {
    assert.equal(evaluateModeToolAccess(mode, tool).allowed, true);
    assert.equal(evaluateModeToolAccess(mode, { name: 'write', readOnly: false }).allowed, false);
    assert.equal(evaluateModeToolAccess(mode, { name: 'unclassified' }).allowed, false);
    const executor = new ToolExecutor({ repo, toolsByName: new Map([[tool.name, tool]]), hooksList: [] });
    const results = await executor.executeToolCalls({
      sessionId: 'readonly',
      runId: 'r',
      turnIndex: 0,
      toolCalls: [{ type: 'tool_call', id: 'c', name: tool.name, input: {} }],
      signal: new AbortController().signal,
      emit: () => {},
    });
    assert.ok(results[0].type === 'tool_result');
    assert.equal(results[0].isError, true);
    assert.equal((await repo.getDomainState('readonly')).counter, 0);
  } finally {
    await repo.close();
  }
});

test('All preparation contexts reject state writes and task mutations, including proxy approval and retained contexts', async () => {
  const { ToolExecutor } = await import('#agent/runtime/tools/tool-executor.ts');
  for (const readOnly of [true, false]) {
    for (const stage of ['host-resolver', 'tool-resolver', 'approval', 'proxy-approval'] as const) {
      const repo = new SqliteSessionRepository<TestState>(':memory:');
      await repo.ensureSession('prepare', { counter: 0 });
      const deniedWrites: Promise<void>[] = [];
      let retained: ToolContext<TestState> | undefined;
      let executions = 0;
      const probe = (context: ToolContext<TestState>) => {
        retained = context;
        deniedWrites.push(
          assert.rejects(
            context.updateState(() => ({ counter: 100 })),
            /Tool preparation/
          )
        );
        assert.throws(() => context.tasks.spawn({ title: '不应创建' }, async () => 'unexpected'), /Tool preparation/);
        assert.throws(() => context.tasks.cancel('any-task'), /Tool preparation/);
      };
      const target: ToolDefinition<Record<string, never>, TestState> = {
        name: 'query',
        description: '测试查询',
        readOnly,
        inputSchema: z.object({}),
        requiresApproval: (_input, context) => {
          if (stage === 'approval' || stage === 'proxy-approval') {
            probe(context);
          }
          return false;
        },
        async execute(_input, context) {
          executions++;
          assert.equal((await context.getState()).counter, 0);
          if (!readOnly) {
            await context.updateState(() => ({ counter: 1 }));
          }
          return { content: [] };
        },
      };
      const tool: ToolDefinition<Record<string, never>, TestState> = stage === 'proxy-approval'
        ? { ...target, name: 'proxy', resolveExecution: () => ({ effectiveTool: target }) }
        : {
            ...target,
            ...(stage === 'tool-resolver'
              ? {
                  resolveExecution: (_input: unknown, context: ToolContext<TestState>) => {
                    probe(context);
                    return {};
                  },
                }
              : {}),
          };
      const executor = new ToolExecutor({
        repo,
        toolsByName: new Map([[tool.name, tool]]),
        hooksList: [],
        resolveToolExecution:
          stage === 'host-resolver'
            ? ({ ctx }) => {
                probe(ctx);
              }
            : undefined,
      });
      try {
        const results = await executor.executeToolCalls({
          sessionId: 'prepare',
          runId: 'r',
          turnIndex: 0,
          signal: new AbortController().signal,
          emit: () => {},
          toolCalls: [{ type: 'tool_call', id: 'c', name: tool.name, input: {} }],
        });
        await Promise.all(deniedWrites);
        assert.equal(deniedWrites.length, 1, stage);
        assert.equal(executions, 1, stage);
        assert.ok(results[0].type === 'tool_result');
        assert.equal(results[0].isError, false);
        assert.ok(retained);
        await assert.rejects(
          retained.updateState(() => ({ counter: 200 })),
          /Tool preparation/
        );
        assert.equal((await repo.getDomainState('prepare')).counter, readOnly ? 0 : 1);
      } finally {
        await Promise.all(deniedWrites);
        await repo.close();
      }
    }
  }
});

test('Tool timeout validation rejects invalid timer delays before executing the tool', async () => {
  const { ToolExecutor } = await import('#agent/runtime/tools/tool-executor.ts');
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('timeout-validation', { counter: 0 });
  let executions = 0;
  try {
    for (const timeoutMs of [2_147_483_648, -1, 0.5, NaN, Infinity]) {
      const tool: ToolDefinition<Record<string, never>, TestState> = {
        name: 'invalid_timeout',
        description: '超时参数校验',
        inputSchema: z.object({}),
        timeoutMs,
        async execute() {
          executions++;
          return { content: [] };
        },
      };
      const executor = new ToolExecutor({ repo, toolsByName: new Map([[tool.name, tool]]), hooksList: [] });
      const [result] = await executor.executeToolCalls({
        sessionId: 'timeout-validation',
        runId: 'r',
        turnIndex: 0,
        signal: new AbortController().signal,
        emit: () => {},
        toolCalls: [{ type: 'tool_call', id: 'c', name: tool.name, input: {} }],
      });
      assert.ok(result.type === 'tool_result');
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result.content), /Invalid tool timeoutMs/);
    }
    assert.equal(executions, 0);
  } finally {
    await repo.close();
  }
});

test('Concurrency overrides cannot widen writable or serial read-only tool declarations', async () => {
  const { ToolExecutor } = await import('#agent/runtime/tools/tool-executor.ts');
  for (const flags of [
    { readOnly: false, concurrencySafe: true },
    { readOnly: true, concurrencySafe: false },
    { readOnly: true },
  ] as const) {
    const repo = new SqliteSessionRepository<TestState>(':memory:');
    await repo.ensureSession('serial-tool', { counter: 0 });
    const release = createGate();
    const firstStarted = createGate();
    const started: string[] = [];
    const tool: ToolDefinition<{ id: string }, TestState> = {
      name: 'serial',
      description: '串行工具',
      ...flags,
      inputSchema: z.object({ id: z.string() }),
      async execute(input) {
        started.push(input.id);
        if (input.id === 'first') {
          firstStarted.resolve();
          await release.promise;
        }
        return { content: [] };
      },
    };
    const executor = new ToolExecutor({
      repo,
      toolsByName: new Map([[tool.name, tool]]),
      hooksList: [],
      resolveToolExecution: () => ({ concurrencySafe: true }),
    });
    const execution = executor.executeToolCalls({
      sessionId: 'serial-tool',
      runId: 'r',
      turnIndex: 0,
      signal: new AbortController().signal,
      emit: () => {},
      toolCalls: ['first', 'second'].map((id) => ({ type: 'tool_call' as const, id, name: tool.name, input: { id } })),
    });
    try {
      await Promise.race([firstStarted.promise, execution]);
      assert.deepEqual(started, ['first']);
      release.resolve();
      await execution;
      assert.deepEqual(started, ['first', 'second']);
    } finally {
      release.resolve();
      await execution;
      await repo.close();
    }
  }
});

test('Tool execution cancellation during approval, hooks or start notification prevents execution', async () => {
  const { ToolExecutor } = await import('#agent/runtime/tools/tool-executor.ts');
  for (const stage of ['approval', 'hook', 'started'] as const) {
    const repo = new SqliteSessionRepository<TestState>(':memory:');
    await repo.ensureSession('cancel-tool', { counter: 0 });
    const controller = new AbortController();
    let executions = 0;
    const tool: ToolDefinition<Record<string, never>, TestState> = {
      name: 'mutate',
      description: 'Mutate',
      inputSchema: z.object({}),
      requiresApproval: stage === 'approval',
      async execute(_input, context) {
        executions++;
        await context.updateState(() => ({ counter: 1 }));
        return { content: [{ type: 'text', text: 'Updated' }] };
      },
    };
    const executor = new ToolExecutor({
      repo,
      toolsByName: new Map([[tool.name, tool]]),
      hooksList:
        stage === 'hook'
          ? [
              {
                beforeToolExecute: async () => {
                  controller.abort();
                },
              },
            ]
          : [],
      approvalHandler: async () => {
        controller.abort();
        return true;
      },
    });
    try {
      const results = await executor.executeToolCalls({
        sessionId: 'cancel-tool',
        runId: 'r',
        turnIndex: 0,
        signal: controller.signal,
        toolCalls: [{ type: 'tool_call', id: 'c', name: 'mutate', input: {} }],
        emit: (event) => {
          if (stage === 'started' && event.type === 'tool_started') {
            controller.abort();
          }
        },
      });
      assert.equal(executions, 0, stage);
      assert.equal((await repo.getDomainState('cancel-tool')).counter, 0);
      assert.equal(results[0].type === 'tool_result' && results[0].isError, true);
    } finally {
      await repo.close();
    }
  }
});

test('Timed out and completed tools cannot submit state through a retained context', { timeout: 2000 }, async () => {
  const { ToolExecutor } = await import('#agent/runtime/tools/tool-executor.ts');
  for (const outcome of ['timeout', 'completed'] as const) {
    const repo = new SqliteSessionRepository<TestState>(':memory:');
    await repo.ensureSession('late-tool', { counter: 0 });
    const release = createGate();
    const lateAttempt = createGate();
    let lateError: unknown;
    let lateWrite!: () => Promise<void>;
    const tool: ToolDefinition<Record<string, never>, TestState> = {
      name: 'late',
      description: 'Late state update',
      inputSchema: z.object({}),
      timeoutMs: 10,
      async execute(_input, context) {
        lateWrite = () => context.updateState(() => ({ counter: 1 }));
        if (outcome === 'timeout') {
          await release.promise;
          try {
            await lateWrite();
          } catch (error) {
            lateError = error;
          }
          lateAttempt.resolve();
        }
        return { content: [{ type: 'text', text: 'Done' }] };
      },
    };
    const executor = new ToolExecutor({ repo, toolsByName: new Map([[tool.name, tool]]), hooksList: [] });
    try {
      const results = await executor.executeToolCalls({
        sessionId: 'late-tool',
        runId: 'r',
        turnIndex: 0,
        signal: new AbortController().signal,
        toolCalls: [{ type: 'tool_call', id: 'c', name: 'late', input: {} }],
        emit: () => {},
      });
      assert.equal(results[0].type === 'tool_result' && results[0].isError, outcome === 'timeout');
      if (outcome === 'timeout') {
        release.resolve();
        await lateAttempt.promise;
        assert.ok(lateError instanceof Error);
      } else {
        await assert.rejects(lateWrite(), /execution finished/);
      }
      assert.equal((await repo.getDomainState('late-tool')).counter, 0);
    } finally {
      release.resolve();
      await repo.close();
    }
  }
});

test('并发读取切到每次询问后，排队调用逐个审批并保留前置结果', { timeout: 3000 }, async (t) => {
  const { ToolExecutor } = await import('#agent/runtime/tools/tool-executor.ts');
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  t.after(() => repo.close());
  const sessionId = 'queued-reads';
  await repo.ensureSession(sessionId, { counter: 0 });
  await repo.updateSessionMeta(sessionId, { approvalMode: 'auto_allow', autoApprovedTools: ['read'] });
  const bothStarted = createGate();
  const release = createGate();
  const started: string[] = [];
  const prompts: Array<{ id: string; completed: string[] }> = [];
  const prepared: string[] = [];
  const tool: ToolDefinition<Record<string, never>, TestState> = {
    name: 'read',
    description: 'Read',
    readOnly: true,
    concurrencySafe: true,
    inputSchema: z.object({}),
    async execute(_input, ctx) {
      started.push(ctx.toolCallId);
      if (started.length === 2) {
        bothStarted.resolve();
      }
      await release.promise;
      return { content: [{ type: 'text', text: ctx.toolCallId }] };
    },
  };
  const executor = new ToolExecutor({
    repo,
    toolsByName: new Map([[tool.name, tool]]),
    hooksList: [
      {
        beforeToolExecute({ toolCallId }) {
          prepared.push(toolCallId);
        },
      },
    ],
    maxConcurrentTools: 2,
    approvalHandler: async ({ toolCallId, completedToolResults }) => {
      prompts.push({ id: toolCallId, completed: (completedToolResults ?? []).map((result) => result.toolCallId) });
      return toolCallId === 'fourth';
    },
  });
  const pending = executor.executeToolCalls({
    sessionId,
    runId: 'r',
    turnIndex: 0,
    signal: new AbortController().signal,
    toolCalls: ['first', 'second', 'third', 'fourth'].map((id) => ({ type: 'tool_call', id, name: 'read', input: {} })),
    emit: () => {},
  });
  await bothStarted.promise;
  await repo.updateSessionMeta(sessionId, { approvalMode: 'always_ask' });
  release.resolve();
  const results = await pending;
  assert.deepEqual(prompts, [
    { id: 'third', completed: ['first', 'second'] },
    { id: 'fourth', completed: ['first', 'second', 'third'] },
  ]);
  assert.deepEqual(started, ['first', 'second', 'fourth']);
  assert.deepEqual(prepared.sort(), ['first', 'fourth', 'second', 'third']);
  assert.equal(results[2]!.isError, true);
});

test('A preparation hook failure prevents the whole batch from executing', {
  timeout: 2000,
}, async () => {
  const { ToolExecutor } = await import('#agent/runtime/tools/tool-executor.ts');
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('batch-failure', { counter: 0 });
  const executions: string[] = [];
  const tool: ToolDefinition<{ id: string }, TestState> = {
    name: 'read',
    description: 'Read',
    readOnly: true,
    concurrencySafe: true,
    inputSchema: z.object({ id: z.string() }),
    async execute(input) {
      executions.push(input.id);
      return { content: [{ type: 'text', text: 'Read' }] };
    },
  };
  const executor = new ToolExecutor({
    repo,
    toolsByName: new Map([[tool.name, tool]]),
    maxConcurrentTools: 2,
    hooksList: [
      {
        beforeToolExecute: (context) => {
          if (context.toolCallId === 'first') {
            throw new Error('Hook failed');
          }
        },
      },
    ],
  });
  const pending = executor.executeToolCalls({
    sessionId: 'batch-failure',
    runId: 'r',
    turnIndex: 0,
    signal: new AbortController().signal,
    toolCalls: ['first', 'second', 'third'].map((id) => ({
      type: 'tool_call' as const,
      id,
      name: 'read',
      input: { id },
    })),
    emit: () => {},
  });
  try {
    await assert.rejects(pending, /Hook failed/);
    assert.deepEqual(executions, []);
  } finally {
    await repo.close();
  }
});

test('@guardrail 参数改写后重新按最终输入授权和审批，写调用仍串行', async () => {
  const { ToolExecutor } = await import('#agent/runtime/tools/tool-executor.ts');
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('final-input', { counter: 0 });
  const authorized: number[] = [];
  const approved: number[] = [];
  const executed: number[] = [];
  let active = 0;
  let peak = 0;
  const tool: ToolDefinition<{ amount: number }, TestState> = {
    name: 'write',
    description: 'write',
    inputSchema: z.object({ amount: z.number() }),
    requiresApproval: (input) => input.amount >= 10,
    async execute(input) {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      executed.push(input.amount);
      active--;
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  };
  const executor = new ToolExecutor({
    repo,
    toolsByName: new Map([[tool.name, tool]]),
    hooksList: [
      { beforeToolExecute: ({ input }) => ({ input: { amount: (input as { amount: number }).amount * 10 } }) },
    ],
    authorizeTool: ({ parsedInput }) => {
      const amount = (parsedInput as { amount: number }).amount;
      authorized.push(amount);
      return amount >= 30 ? { earlyError: 'limit' } : undefined;
    },
    approvalHandler: async ({ input }) => {
      approved.push(input.amount as number);
      return true;
    },
  });
  try {
    const results = await executor.executeToolCalls({
      sessionId: 'final-input',
      runId: 'r',
      turnIndex: 0,
      signal: new AbortController().signal,
      toolCalls: [1, 2, 3].map((amount) => ({
        type: 'tool_call',
        id: String(amount),
        name: 'write',
        input: { amount },
      })),
      emit: () => {},
    });
    assert.deepEqual(authorized, [10, 20, 30]);
    assert.deepEqual(approved, [10, 20]);
    assert.deepEqual(executed, approved);
    assert.equal(results[2]?.isError, true);
    assert.equal(peak, 1);
  } finally {
    await repo.close();
  }
});

test('Tool output caps include truncation notices and apply across all text blocks', async () => {
  const { truncateToolOutput } = await import('#agent/runtime/guards/resilience.ts');
  for (const cap of [1, 100, 120, 500]) {
    const result = truncateToolOutput(
      { content: Array.from({ length: 20 }, () => ({ type: 'text' as const, text: 'X'.repeat(1000) })) },
      cap
    );
    const length = result.content.reduce((sum, part) => sum + (part.type === 'text' ? part.text.length : 0), 0);
    assert.ok(length <= cap, `${length} > ${cap}`);
    assert.equal(result.metadata?.truncated, true);
  }
  const artifactId = 'a'.repeat(64) + '.txt';
  const multi = truncateToolOutput(
    { content: Array.from({ length: 20 }, () => ({ type: 'text' as const, text: 'x'.repeat(100) })) },
    160,
    { offloadText: (fullText) => ({ artifactId, totalChars: fullText.length }) }
  );
  const joined = multi.content
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('');
  assert.ok(joined.length <= 160 && joined.includes(artifactId));
  const single = truncateToolOutput({ content: [{ type: 'text', text: 'A'.repeat(1000) + 'END' }] }, 120);
  const text = single.content[0].type === 'text' ? single.content[0].text : '';
  assert.ok(text.length <= 120);
  assert.match(text, /truncated/);
  assert.match(text, /END$/);
});

test('工具进度续命，仍受硬上限；无进度则空闲超时', async (t) => {
  const { ToolExecutor } = await import('#agent/runtime/tools/tool-executor.ts');
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  t.after(async () => await repo.close());
  await repo.ensureSession('progress-timeout', { counter: 0 });
  for (const scenario of ['healthy', 'hard', 'idle'] as const) {
    const tool: ToolDefinition<Record<string, never>, TestState> = {
      name: 'progress',
      description: 'Progress',
      inputSchema: z.object({}),
      timeoutMs: 80,
      maxTimeoutMs: 240,
      async execute(_input, ctx) {
        const timer = scenario === 'idle' ? undefined : setInterval(() => ctx.emitProgress?.('working'), 20);
        try {
          const { setTimeout: delay } = await import('node:timers/promises');
          await delay(scenario === 'healthy' ? 140 : 2000, undefined, { signal: ctx.signal });
          return { content: [{ type: 'text', text: 'done' }] };
        } finally {
          clearInterval(timer);
        }
      },
    };
    const executor = new ToolExecutor({ repo, toolsByName: new Map([[tool.name, tool]]), hooksList: [] });
    const [result] = await executor.executeToolCalls({
      sessionId: 'progress-timeout',
      runId: 'r',
      turnIndex: 0,
      toolCalls: [{ type: 'tool_call', id: `c-${scenario}`, name: tool.name, input: {} }],
      signal: new AbortController().signal,
      emit: () => {},
    });
    assert.equal(result.isError, scenario !== 'healthy');
    assert.match(
      JSON.stringify(result.content),
      scenario === 'healthy' ? /done/ : scenario === 'hard' ? /hard timeout/ : /without progress/
    );
  }
});

test('超长文本工具输出自动外置落盘，截断提示附带句柄且可用 tool_output_read 受控分段回查', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { BlobStore, createAgentKernel, defineTool, toolResult } = await import('#agent/index.ts');

  const dir = mkdtempSync(join(tmpdir(), 'tool-offload-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const blobStore = new BlobStore(dir);

  // 1. BlobStore 文本去重、路径穿越防御与 UTF-16 代理对安全切片
  const emojiText = `START:${'😀'.repeat(10)}:MID:END`;
  const saved1 = blobStore.saveText(emojiText);
  const saved2 = blobStore.saveText(emojiText);
  assert.equal(saved1.artifactId, saved2.artifactId);
  assert.match(saved1.artifactId, /^[a-f0-9]{64}\.txt$/);
  assert.equal(blobStore.hasText(saved1.artifactId), true);
  assert.equal(blobStore.hasText('../escape.txt'), false);
  assert.equal(blobStore.readText('../../etc/passwd'), null);
  // 故意切在代理对中间（offset=7 落在第一个 😀 的低代理上）
  assert.throws(() => blobStore.readTextSlice(saved1.artifactId, { offset: 6, limit: 1 }), RangeError);
  const safeSlice = blobStore.readTextSlice(saved1.artifactId, { offset: 7, limit: 5 });
  assert.ok(safeSlice);
  assert.equal(safeSlice.text.includes('\uFFFD'), false);
  assert.equal(Buffer.from(safeSlice.text, 'utf8').toString('utf8'), safeSlice.text);

  // 未配置 blobStore 时开启 enableToolOutputRead 必须装配失败
  await assert.rejects(
    async () =>
      await createAgentKernel({
        profile: 'minimal',
        governance: { enableToolOutputRead: true },
        models: [],
      }),
    /blobStore/
  );

  // 2. 端到端：工具吐出超长文本 -> 自动外置 + 截断且不超上限 -> 模型用 tool_output_read 回查中间片段
  const marker = 'SECRET_MIDDLE_MARKER_98765';
  const bigOutput = `${'HEAD\n'.repeat(100)}${marker}\n${'TAIL\n'.repeat(100)}`;
  const dumpTool = defineTool({
    name: 'dump_big_log',
    description: '返回超长日志',
    schema: z.object({}),
    readOnly: true,
    maxOutputChars: 350,
    execute() {
      return toolResult.text(bigOutput);
    },
  });

  let capturedArtifactId = '';
  let turn = 0;
  const kernel = await createAgentKernel({
    profile: 'minimal',
    blobStore,
    governance: { enableToolOutputRead: true },
    tools: [dumpTool],
    models: [
      {
        key: 'mock',
        modelId: 'mock',
        protocol: 'chat',
        adapter: {
          protocol: 'chat',
          async *stream(req) {
            turn++;
            if (turn === 1) {
              yield { type: 'tool_call_start', id: 'tc-dump', name: 'dump_big_log' };
              yield { type: 'tool_call_done', id: 'tc-dump', name: 'dump_big_log', input: {} };
              yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } };
              return;
            }
            if (turn === 2) {
              const lastMsg = req.messages.at(-1);
              const dumpResultText =
                lastMsg?.content
                  .filter((b) => b.type === 'tool_result')
                  .flatMap((b) => b.content)
                  .filter((p) => p.type === 'text')
                  .map((p) => p.text)
                  .join('') ?? '';
              assert.ok(dumpResultText.length <= 350, `truncated text exceeded cap: ${dumpResultText.length}`);
              const match = dumpResultText.match(/([a-f0-9]{64}\.txt)/);
              assert.ok(match, `missing artifactId in truncation notice: ${dumpResultText}`);
              capturedArtifactId = match[1]!;

              yield { type: 'tool_call_start', id: 'tc-read', name: 'tool_output_read' };
              yield {
                type: 'tool_call_done',
                id: 'tc-read',
                name: 'tool_output_read',
                input: { artifactId: capturedArtifactId, offset: 480, limit: 80 },
              };
              yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 15, outputTokens: 8 } };
              return;
            }
            const readResultText =
              req.messages
                .at(-1)
                ?.content.filter((b) => b.type === 'tool_result')
                .flatMap((b) => b.content)
                .filter((p) => p.type === 'text')
                .map((p) => p.text)
                .join('') ?? '';
            assert.ok(readResultText.includes(marker), `expected middle marker in slice: ${readResultText}`);
            yield { type: 'text_delta', delta: `found:${marker}` };
            yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 6 } };
          },
        },
      },
    ],
  });
  t.after(async () => {
    await kernel.close();
  });

  const session = await kernel.service.createSession('offload-session');
  const run = await (await kernel.service.startRun(session.id, { modelKey: 'mock', input: '检查超长日志' })).completion;
  assert.equal(run.status, 'completed');
  assert.equal(blobStore.readText(capturedArtifactId), bigOutput);
});
