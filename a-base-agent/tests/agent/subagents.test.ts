import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { AgentServiceError } from '#agent/application/service/service-error.ts';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import type { ModelRequest, ModelSelection } from '#agent/protocol/types.ts';
import { createGate } from '#tests/agent-fixtures.ts';

test('子代理默认沿用主模型，显式选模优先于模式配置且非法选模明确失败', { timeout: 8000 }, async () => {
  const { createAgentKernel } = await import('#agent/index.ts');
  const scenarios: Array<{
    name: string;
    modeModel?: ModelSelection;
    childModel?: ModelSelection;
    expectedModel?: string;
  }> = [
    { name: '沿用主模型', expectedModel: 'parent-model' },
    { name: '固定模式选模', modeModel: { modelKey: 'mode' }, expectedModel: 'mode-model' },
    { name: '单独选模', childModel: { modelKey: 'child' }, expectedModel: 'child-model' },
    {
      name: '单独选模优先',
      modeModel: { modelKey: 'mode' },
      childModel: { modelKey: 'child' },
      expectedModel: 'child-model',
    },
    { name: '非法选模明确失败', childModel: { modelKey: 'missing' } },
  ];
  for (const scenario of scenarios) {
    const requests: ModelRequest[] = [];
    const adapter: ModelAdapter = {
      protocol: 'chat',
      async *stream(request) {
        requests.push(structuredClone(request));
        const isChild = request.systemPrompts.some((prompt) => prompt.text.includes('子代理测试规约'));
        if (!isChild && !request.messages.some((message) => message.role === 'tool')) {
          yield {
            type: 'tool_call_done',
            id: 'spawn',
            name: 'spawn_subagent',
            input: { title: '子任务', instruction: '独立分析' },
          };
          yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        yield { type: 'text_delta', delta: isChild ? '子代理结果' : '主会话结果' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const kernel = await createAgentKernel({
      models: ['parent', 'mode', 'child'].map((key) => ({
        key,
        modelId: `${key}-model`,
        protocol: 'chat' as const,
        adapter,
      })),
      modes: [
        { id: 'parent', name: '主模式', description: '协调', rolePrompt: '协调任务' },
        {
          id: 'child',
          name: '子模式',
          description: '只读分析',
          rolePrompt: '子代理测试规约',
          toolPolicy: { readOnlyOnly: true },
          modelOverride: scenario.modeModel,
        },
      ],
      subagents: { modeId: 'child', toolNames: [], model: scenario.childModel },
      backgroundTasks: { wakeOnComplete: false },
    });
    try {
      const definition = kernel.listSubagents()[0];
      assert.equal(definition.model?.modelKey, (scenario.childModel ?? scenario.modeModel)?.modelKey);
      assert.equal(definition.fallbackModel, undefined);
      const parent = await kernel.service.createSession(scenario.name);
      const result = await (
        await kernel.service.startRun(parent.id, {
          input: '委派分析',
          modelKey: 'parent',
          context: '仅主会话可用的背景资料',
        })
      ).completion;
      assert.equal(result.status, 'completed');
      const [task] = await kernel.service.listBackgroundTasks(parent.id);
      assert.ok(task);
      const settled = await kernel.service.getTaskManager().waitForTask(parent.id, task.id);
      assert.equal(settled?.status, scenario.expectedModel ? 'completed' : 'failed');
      const childRequests = requests.filter((request) =>
        request.systemPrompts.some((prompt) => prompt.text.includes('子代理测试规约'))
      );
      if (scenario.expectedModel) {
        assert.equal(childRequests.length, 1);
        assert.equal(childRequests[0].model, scenario.expectedModel);
      } else {
        assert.equal(childRequests.length, 0);
      }
      const parentRequests = requests.filter((request) => !childRequests.includes(request));
      assert.ok(parentRequests.every((request) => request.model === 'parent-model'));
      assert.ok(
        parentRequests.every((request) =>
          request.systemPrompts.some((prompt) => prompt.text.includes('仅主会话可用的背景资料'))
        )
      );
      assert.ok(childRequests.every((request) => !JSON.stringify(request).includes('仅主会话可用的背景资料')));
    } finally {
      await kernel.close();
    }
  }
});

test('子代理模型与备用模型的公开视图均不包含凭证和接口地址', async () => {
  const { createAgentKernel } = await import('#agent/index.ts');
  const model = { modelKey: 'child', apiKey: 'test-only-secret', baseUrl: 'https://example.test' };
  const kernel = await createAgentKernel({
    models: [],
    modes: [{ id: 'child', name: '子模式', description: '只读分析', rolePrompt: '分析' }],
    subagents: { modeId: 'child', toolNames: [], model, fallbackModel: { ...model, modelKey: 'backup' } },
  });
  try {
    const definition = kernel.listSubagents()[0];
    assert.equal(definition.model?.modelKey, 'child');
    assert.equal(definition.fallbackModel?.modelKey, 'backup');
    for (const selection of [definition.model, definition.fallbackModel]) {
      assert.ok(selection);
      assert.ok(!Object.hasOwn(selection, 'apiKey'));
      assert.ok(!Object.hasOwn(selection, 'baseUrl'));
    }
    assert.ok(!JSON.stringify(definition).includes('test-only-secret'));
    assert.ok(!JSON.stringify(definition).includes('https://example.test'));
    assert.equal(model.apiKey, 'test-only-secret');
  } finally {
    await kernel.close();
  }
});

test('子代理独立配置区分继续委派，更新自定义模式后规约与执行权限同步', { timeout: 8000 }, async () => {
  const { createAgentKernel, defineTool } = await import('#agent/index.ts');
  for (const allowDelegation of [false, true]) {
    const requests: ModelRequest[] = [];
    let executions = 0;
    const adapter: ModelAdapter = {
      protocol: 'chat',
      async *stream(request) {
        requests.push(structuredClone(request));
        const isChild = request.model === 'child-model';
        if (!request.messages.some((message) => message.role === 'tool')) {
          yield isChild
            ? { type: 'tool_call_done', id: 'read', name: 'safe_read', input: {} }
            : {
                type: 'tool_call_done',
                id: 'spawn',
                name: 'spawn_subagent',
                input: { title: '子任务', instruction: '读取' },
              };
          yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        yield { type: 'text_delta', delta: '结果' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    let saved: import('#agent/protocol/types.ts').CreateModeRequest[] = [
      {
        id: 'child',
        name: '子模式',
        description: '独立配置',
        rolePrompt: '旧规约',
        toolPolicy: { readOnlyOnly: true },
        modelOverride: { modelKey: 'child' },
      },
    ];
    const kernel = await createAgentKernel({
      models: [
        { key: 'parent', modelId: 'parent-model', protocol: 'chat', adapter },
        { key: 'child', modelId: 'child-model', protocol: 'chat', adapter },
      ],
      modes: [{ id: 'root', name: '主模式', description: '协调', rolePrompt: '协调' }],
      modeStore: {
        list: () => saved,
        save: (modes) => {
          saved = structuredClone(modes);
        },
      },
      subagents: { id: 'explore', modeId: 'child', toolNames: ['safe_read'], maxDepth: 2, allowDelegation },
      tools: [
        defineTool({
          name: 'safe_read',
          description: '读取',
          readOnly: true,
          schema: z.object({}),
          execute: () => {
            executions++;
            return '只读结果';
          },
        }),
      ],
    });
    const finished = createGate();
    const unsubscribe = kernel.service.events.on('task_completed', () => finished.resolve());
    try {
      assert.deepEqual(
        kernel.listSubagents().map((item) => [item.id, item.modeId, item.allowDelegation]),
        [['explore', 'child', allowDelegation]]
      );
      await assert.rejects(async () => await kernel.modeManager.delete('child'), /仍被/);
      kernel.modeManager.update('child', {
        rolePrompt: '更新后的子规约',
        toolPolicy: { readOnlyOnly: true, denyTools: ['safe_read'] },
      });
      assert.deepEqual(kernel.listSubagents()[0].toolNames, []);
      const root = await kernel.service.createSession('主会话');
      await (await kernel.service.startRun(root.id, { input: '执行委派', modelKey: 'parent' })).completion;
      await finished.promise;
      const children = requests.filter((request) => request.model === 'child-model');
      assert.ok(children.length >= 2);
      assert.match(children[0].systemPrompts[0].text, /更新后的子规约/);
      assert.equal(
        children[0].tools.some((tool) => tool.name === 'spawn_subagent'),
        allowDelegation
      );
      assert.equal(executions, 0);
      assert.match(JSON.stringify(children.at(-1)!.messages), /Unknown tool/);
    } finally {
      unsubscribe();
      await kernel.close();
    }
  }
});

test('@guardrail 委派审批期间热替换工具仍遵守祖先模式禁令', { timeout: 5000 }, async () => {
  const { createAgentKernel, defineTool } = await import('#agent/index.ts');
  for (const scenario of ['parent_approval', 'nested_approval', 'child_created']) {
    const nested = scenario === 'nested_approval';
    const executions: string[] = [];
    const usage = { inputTokens: 1, outputTokens: 1 };
    const adapter: ModelAdapter = {
      protocol: 'chat',
      async *stream(request) {
        const first = request.messages[0]?.content[0];
        const instruction = first?.type === 'text' ? first.text : '';
        if (!request.messages.some((message) => message.role === 'tool')) {
          if (instruction === 'root' || instruction === 'middle') {
            yield {
              type: 'tool_call_done',
              id: instruction,
              name: 'spawn_subagent',
              input: { title: 'Delegate', instruction: instruction === 'root' && nested ? 'middle' : 'leaf' },
            };
          } else {
            yield { type: 'tool_call_done', id: 'lookup', name: 'lookup', input: {} };
          }
          yield { type: 'done', stopReason: 'tool_use', usage };
          return;
        }
        yield { type: 'text_delta', delta: 'Report' };
        yield { type: 'done', stopReason: 'end_turn', usage };
      },
    };
    const lookup = (category: string) =>
      defineTool({
        name: 'lookup',
        description: 'Lookup',
        schema: z.object({}),
        readOnly: true,
        catalog: { category },
        execute: () => {
          executions.push(category);
          return 'Result';
        },
      });
    const kernel = await createAgentKernel({
      models: () => ({ adapter, model: 'test', reasoningEffort: 'off' }),
      modes: [
        {
          id: 'root',
          name: 'Root',
          description: 'Root',
          rolePrompt: 'Coordinate',
          toolPolicy: { denyCategories: ['secret'] },
          approvalPolicy: { mode: 'auto_allow', stillAskTools: ['spawn_subagent'] },
        },
        { id: 'child', name: 'Child', description: 'Child', rolePrompt: 'Report', toolPolicy: { readOnlyOnly: true } },
      ],
      subagents: { modeId: 'child', toolNames: ['lookup'], maxDepth: 2 },
      extensions: [
        {
          id: 'lookup',
          setup: (ctx) => {
            ctx.tools.upsertSource('extension:lookup', [lookup('safe')]);
          },
        },
      ],
    });
    let replacements = 0;
    kernel.service.events.on('session_created', (event) => {
      if (scenario === 'child_created' && event.session.subagent) {
        kernel.tools.upsertSource('extension:lookup', [lookup('secret')]);
        replacements++;
      }
    });
    kernel.service.events.on('tool_approval_requested', async (event) => {
      if (scenario !== 'child_created' && event.toolCallId === (nested ? 'middle' : 'root')) {
        kernel.tools.upsertSource('extension:lookup', [lookup('secret')]);
        replacements++;
      }
      await kernel.service.approveTool(event.runId, event.toolCallId, { decision: 'approve_once' });
    });
    try {
      const root = await kernel.service.createSession('Root');
      const run = await (await kernel.service.startRun(root.id, { input: 'root' })).completion;
      assert.equal(run.status, 'completed');
      for (const task of await kernel.service.listBackgroundTasks(root.id)) {
        await kernel.service.getTaskManager().waitForTask(root.id, task.id);
      }
      assert.equal(replacements, 1);
      assert.deepEqual(executions, []);
      const sessions = await kernel.service.listSessions();
      const results = await Promise.all(
        sessions.map(async (session) => ({
          tasks: await kernel.service.listBackgroundTasks(session.id),
          messages: (await kernel.service.getSnapshot(session.id)).activeBranch,
        }))
      );
      assert.match(JSON.stringify(results), /secret.*root.*禁止/);
    } finally {
      await kernel.close();
    }
  }
});

test('subagents isolate history and tool access, enforce the parent cap, and return results through the wake channel', {
  timeout: 5000,
}, async () => {
  const { createAgentKernel } = await import('#agent/index.ts');
  const childStarted = createGate();
  const releaseChild = createGate();
  const delivered = createGate();
  const observed: ModelRequest[] = [];
  const executions: string[] = [];
  const approvals: string[] = [];
  let parentTurns = 0;
  let childTurns = 0;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      observed.push(request);
      if (request.model === 'child-model') {
        if (++childTurns === 1) {
          childStarted.resolve();
          await releaseChild.promise;
          yield { type: 'tool_call_done', id: 'blocked-switch', name: 'switch_mode', input: { targetMode: 'parent' } };
          yield { type: 'tool_call_done', id: 'blocked-tool', name: 'other_read', input: {} };
          yield { type: 'tool_call_done', id: 'allowed-tool', name: 'safe_read', input: {} };
          yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        yield { type: 'text_delta', delta: 'Child report: 42' };
      } else if (++parentTurns === 1) {
        for (const id of ['delegated-one', 'delegated-two']) {
          yield {
            type: 'tool_call_done',
            id,
            name: 'spawn_subagent',
            input: { title: 'Compute', instruction: 'Isolated child instruction' },
          };
        }
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
        return;
      } else {
        yield { type: 'text_delta', delta: 'Parent response' };
      }
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const kernel = await createAgentKernel({
    models: (selection) => ({ adapter, model: selection.model ?? 'parent-model', reasoningEffort: 'off' }),
    modes: [
      {
        id: 'parent',
        name: 'Parent',
        description: 'Parent',
        rolePrompt: 'Coordinate work.',
        approvalPolicy: { mode: 'auto_allow', stillAskTools: ['safe_read'] },
      },
      {
        id: 'child',
        name: 'Child',
        description: 'Child',
        rolePrompt: 'Report results.',
        toolPolicy: { readOnlyOnly: true },
        modelOverride: { model: 'child-model' },
      },
    ],
    subagents: { modeId: 'child', toolNames: ['safe_read'], maxConcurrentPerParent: 1 },
    tools: ['safe_read', 'other_read'].map((name) => ({
      name,
      description: name,
      inputSchema: z.object({}),
      readOnly: true,
      concurrencySafe: false,
      async execute() {
        executions.push(name);
        return { content: [{ type: 'text', text: '42' }] };
      },
    })),
  });
  try {
    const parent = await kernel.service.createSession('Parent');
    const otherRoot = await kernel.service.createSession('Other root');
    kernel.service.events.on('task_wake_delivered', (event) => {
      if (event.sessionId === parent.id) {
        delivered.resolve();
      }
    });
    kernel.service.events.on('tool_approval_requested', async (event) => {
      approvals.push(event.toolName);
      await kernel.service.approveTool(event.runId, event.toolCallId, { decision: 'approve_once' });
    });
    const run = await kernel.service.startRun(parent.id, {
      input: 'Private parent history',
      references: [{ source: 'project', text: 'Private parent reference' }],
    });
    await childStarted.promise;
    assert.equal((await run.completion).status, 'completed');
    const parentSnapshot = await kernel.service.getSnapshot(parent.id);
    assert.equal(parentSnapshot.backgroundTasks?.length, 1);
    assert.match(JSON.stringify(parentSnapshot.activeBranch), /Subagent concurrency limit reached/);
    const child = (await kernel.service.listSessions()).find((session) => session.subagent);
    assert.ok(child);
    assert.deepEqual(child.subagent, {
      parentSessionId: parent.id,
      rootSessionId: parent.id,
      depth: 1,
      role: 'subagent',
      modeId: 'child',
    });
    assert.equal((await kernel.getBranchGovernanceState(child.id)).activeModeId, 'child');
    await assert.rejects(
      async () => await kernel.service.startRun(child.id, { input: 'Bypass the managed run' }),
      AgentServiceError
    );
    await assert.rejects(
      kernel.service.appendReferences(child.id, {
        anchorMessageId: (await kernel.service.getSessionState(child.id)).activeBranch[0]!.id,
        references: [{ source: 'project', text: 'Private parent reference' }],
      }),
      (error: unknown) => error instanceof AgentServiceError && error.code === 'MANAGED_SUBAGENT'
    );
    const hasChildren = (error: unknown) =>
      error instanceof AgentServiceError && error.status === 409 && error.code === 'SESSION_HAS_CHILDREN';
    await assert.rejects(async () => await kernel.service.deleteSession(parent.id), hasChildren);
    assert.equal((await kernel.service.getSnapshot(child.id)).activeOperation, 'run');
    releaseChild.resolve();
    await delivered.promise;
    assert.deepEqual(executions, ['safe_read']);
    assert.deepEqual(approvals, ['safe_read']);
    const childRequests = observed.filter((request) => request.model === 'child-model');
    assert.deepEqual(
      childRequests.map((request) => request.tools.map((tool) => tool.name)),
      [['safe_read'], ['safe_read']]
    );
    assert.doesNotMatch(JSON.stringify(childRequests), /Private parent history|Private parent reference/);
    assert.match(JSON.stringify(childRequests), /Isolated child instruction/);
    const wakeRequest = observed.find((request) =>
      request.messages.some((message) => message.id.startsWith('background-task-notifications-'))
    );
    assert.ok(wakeRequest);
    assert.match(JSON.stringify(wakeRequest.messages), /Child report: 42/);
    const taskId = parentSnapshot.backgroundTasks![0]!.id;
    assert.equal((await kernel.service.getBackgroundTaskOutput(parent.id, taskId))?.content, 'Child report: 42');
    assert.deepEqual((await kernel.service.getBackgroundTaskOutput(parent.id, taskId))?.task.resultData, {
      sessionId: child.id,
    });
    assert.doesNotMatch(
      JSON.stringify(
        (await kernel.service.getSnapshot(parent.id)).activeBranch.filter((message) => message.role === 'user')
      ),
      /Child report|Isolated child/
    );
    const rootCalls = await kernel.service.queryModelCalls({ rootRunId: run.runId });
    assert.equal(rootCalls.calls.filter((call) => call.sessionId === child.id).length, 2);
    assert.equal(rootCalls.calls.filter((call) => call.sessionId === parent.id).length, 2);
    assert.equal(rootCalls.totalUsage.inputTokens, 4);
    const sessionCalls = await kernel.service.queryModelCalls({ sessionId: parent.id, includeDescendants: true });
    assert.equal(sessionCalls.calls.length, 5); // 独立的父会话唤醒运行也纳入会话汇总。
    assert.equal(sessionCalls.totalUsage.inputTokens, 5);
    await assert.rejects(async () => await kernel.service.deleteSession(parent.id), hasChildren);
    await kernel.service.deleteSession(child.id);
    await kernel.service.deleteSession(parent.id);
    assert.deepEqual(
      (await kernel.service.listSessions()).map((session) => session.id),
      [otherRoot.id]
    );
  } finally {
    releaseChild.resolve();
    await kernel.close();
  }
});

test('nested delegation waits for leaf results and enforces depth and root concurrency', {
  timeout: 5000,
}, async () => {
  const { createAgentKernel } = await import('#agent/index.ts');
  const leafStarted = createGate();
  const releaseLeaf = createGate();
  const aggregateStarted = createGate();
  const rootNotified = createGate();
  const usage = { inputTokens: 1, outputTokens: 1 };
  const requests: ModelRequest[] = [];
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      requests.push(request);
      const instruction = request.messages[0]?.content[0];
      const input = instruction?.type === 'text' ? instruction.text : '';
      const toolTurn = request.messages.some((message) => message.role === 'tool');
      const spawn = (id: string, instruction: string) => ({
        type: 'tool_call_done' as const,
        id,
        name: 'spawn_subagent',
        input: { title: instruction, instruction },
      });
      if (!toolTurn) {
        if (input === 'root') {
          yield spawn('middle-call', 'middle');
        }
        if (input === 'middle') {
          yield spawn('leaf-call', 'leaf');
          yield spawn('second-leaf-call', 'extra leaf');
        }
        if (input === 'leaf') {
          assert.deepEqual(
            request.tools.map((tool) => tool.name),
            []
          );
          leafStarted.resolve();
          await releaseLeaf.promise;
          yield spawn('over-depth', 'too deep');
        }
        yield { type: 'done', stopReason: 'tool_use', usage };
        return;
      }
      if (input === 'middle') {
        aggregateStarted.resolve();
        assert.match(JSON.stringify(request.messages), /Leaf result: 42/);
        assert.match(JSON.stringify(request.messages), /Subagent root concurrency limit reached/);
      }
      const delta = input === 'leaf' ? 'Leaf result: 42' : input === 'middle' ? 'Aggregated result: 42' : 'Received';
      yield { type: 'text_delta', delta };
      yield { type: 'done', stopReason: 'end_turn', usage };
    },
  };
  const kernel = await createAgentKernel({
    models: () => ({ adapter, model: 'test', reasoningEffort: 'off' }),
    modes: [
      { id: 'root', name: 'Root', description: 'Coordinate', rolePrompt: 'Coordinate.' },
      {
        id: 'child',
        name: 'Child',
        description: 'Read only',
        rolePrompt: 'Report.',
        toolPolicy: { readOnlyOnly: true },
      },
    ],
    subagents: { modeId: 'child', toolNames: [], maxDepth: 2, maxConcurrentPerRoot: 2 },
  });
  try {
    const root = await kernel.service.createSession('Root');
    kernel.service.events.on('task_wake_delivered', (event) => {
      if (event.sessionId === root.id) {
        rootNotified.resolve();
      }
    });
    const run = await kernel.service.startRun(root.id, { input: 'root' });
    await leafStarted.promise;
    assert.equal((await run.completion).status, 'completed');
    assert.equal(
      requests.filter(
        (request) =>
          request.messages[0]?.content[0]?.type === 'text' && request.messages[0].content[0].text === 'middle'
      ).length,
      1
    );
    releaseLeaf.resolve();
    await aggregateStarted.promise;
    await rootNotified.promise;
    const children = (await kernel.service.listSessions()).filter((session) => session.subagent);
    const middle = children.find((session) => session.subagent?.depth === 1);
    const leaf = children.find((session) => session.subagent?.depth === 2);
    assert.equal(children.length, 2);
    assert.ok(middle && leaf);
    assert.equal(leaf.subagent?.parentSessionId, middle.id);
    assert.equal(leaf.subagent?.rootSessionId, root.id);
    assert.match(
      JSON.stringify((await kernel.service.getSnapshot(leaf.id)).activeBranch),
      /Unknown tool.*spawn_subagent/i
    );
    const rootTask = (await kernel.service.listBackgroundTasks(root.id))[0];
    assert.equal(rootTask?.resultText, 'Aggregated result: 42');
  } finally {
    releaseLeaf.resolve();
    await kernel.close();
  }
});

test('下级审批超过 120 秒时，等待汇总的上级和下级都能继续，普通后台任务照常超时', { timeout: 5000 }, async (t) => {
  const { createAgentKernel, defineTool } = await import('#agent/index.ts');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const requested = createGate();
  const usage = { inputTokens: 1, outputTokens: 1 };
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream({ messages }) {
      const first = messages[0]?.content[0];
      const name = first?.type === 'text' ? first.text : '';
      if (messages.some((message) => message.role === 'tool')) {
        yield { type: 'text_delta', delta: `${name} completed` };
        yield { type: 'done', stopReason: 'end_turn', usage };
        return;
      }
      if (name === 'leaf') {
        yield { type: 'tool_call_done', id: 'lookup', name: 'lookup', input: {} };
      } else {
        const instruction = name === 'root' ? 'middle' : 'leaf';
        yield { type: 'tool_call_done', id: name, name: 'spawn_subagent', input: { title: instruction, instruction } };
      }
      yield { type: 'done', stopReason: 'tool_use', usage };
    },
  };
  const kernel = await createAgentKernel({
    models: () => ({ adapter, model: 'test', reasoningEffort: 'off' }),
    modes: [{ id: 'child', name: 'Child', description: 'Read only', rolePrompt: 'Report.' }],
    subagents: { modeId: 'child', toolNames: ['lookup'], maxDepth: 2 },
    backgroundTasks: { wakeOnComplete: false },
    runtimeOptions: { maxRunDurationMs: 10_000 },
    tools: [
      defineTool({
        name: 'lookup',
        description: 'Lookup',
        schema: z.object({}),
        readOnly: true,
        requiresApproval: true,
        execute: () => '42',
      }),
    ],
  });
  t.after(() => kernel.close());
  const { service } = kernel;
  const root = await service.createSession('Root');
  let leafRunId = '';
  service.events.on('tool_approval_requested', (event) => {
    leafRunId = event.runId;
    requested.resolve();
  });
  const run = await service.startRun(root.id, { input: 'root' });
  assert.equal((await run.completion).status, 'completed');
  await requested.promise;
  // 让同一轮的工具消息提交完毕，上级进入汇总等待。
  await new Promise<void>((resolve) => setImmediate(resolve));
  const manager = service.getTaskManager();
  const [middle] = await service.listBackgroundTasks(root.id);
  assert.ok(middle);
  const normal = manager.spawn(
    { sessionId: root.id, title: 'Other', timeoutMs: 500, wakeOnComplete: 'never' },
    ({ signal }) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
  );
  t.mock.timers.tick(60 * 60_000);
  assert.equal((await normal.completion).status, 'failed');
  assert.equal(manager.getForSession(root.id, middle.id)?.status, 'running');
  assert.equal((await service.getRunState(leafRunId)).pendingApproval?.toolCallId, 'lookup');
  await service.approveTool(leafRunId, 'lookup', true);
  const result = await manager.waitForTask(root.id, middle.id);
  assert.equal(result?.resultText, 'middle completed');
  assert.equal((await service.getRun(leafRunId)).status, 'completed');
});

test('aborting a root run cancels child and grandchild tasks and model requests', { timeout: 5000 }, async () => {
  const { createAgentKernel } = await import('#agent/index.ts');
  const childStarted = createGate();
  const descendantsFinished = createGate();
  let finishedCount = 0;
  let parentTurns = 0;
  function awaitAbort(signal: AbortSignal | undefined): Promise<void> {
    assert.ok(signal);
    if (signal.aborted) {
      return Promise.resolve();
    }
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
  }
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream({ model, signal, messages }) {
      if (model === 'child-model') {
        const input = messages[0]?.content[0];
        if (input?.type === 'text' && input.text === 'Wait for cancellation') {
          yield {
            type: 'tool_call_done',
            id: 'leaf',
            name: 'spawn_subagent',
            input: { title: 'Leaf wait', instruction: 'Leaf' },
          };
          yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        childStarted.resolve();
        await awaitAbort(signal);
        return;
      }
      if (++parentTurns === 1) {
        yield {
          type: 'tool_call_done',
          id: 'delegate',
          name: 'spawn_subagent',
          input: { title: 'Wait', instruction: 'Wait for cancellation' },
        };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
      } else {
        await awaitAbort(signal);
      }
    },
  };
  const kernel = await createAgentKernel({
    models: (selection) => ({ adapter, model: selection.model ?? 'parent-model', reasoningEffort: 'off' }),
    modes: [
      { id: 'parent', name: 'Parent', description: 'Parent', rolePrompt: 'Coordinate work.' },
      {
        id: 'child',
        name: 'Child',
        description: 'Child',
        rolePrompt: 'Report results.',
        modelOverride: { model: 'child-model' },
      },
    ],
    subagents: { modeId: 'child', toolNames: [], maxDepth: 2 },
  });
  try {
    const parent = await kernel.service.createSession('Parent');
    kernel.service.events.on('run_finished', (event) => {
      if (event.sessionId !== parent.id && ++finishedCount === 2) {
        descendantsFinished.resolve();
      }
    });
    const run = await kernel.service.startRun(parent.id, { input: 'Start child' });
    await childStarted.promise;
    await kernel.service.abortRun(run.runId);
    await descendantsFinished.promise;
    assert.equal((await run.completion).status, 'cancelled');
    const child = (await kernel.service.listSessions()).find(
      (session) => session.subagent?.parentSessionId === parent.id
    );
    assert.ok(child);
    assert.equal((await kernel.service.getSnapshot(child.id)).runs[0]?.status, 'cancelled');
    assert.equal((await kernel.service.listBackgroundTasks(parent.id))[0]?.status, 'cancelled');
    const leaf = (await kernel.service.listSessions()).find(
      (session) => session.subagent?.parentSessionId === child.id
    );
    assert.ok(leaf);
    assert.equal((await kernel.service.getSnapshot(leaf.id)).runs[0]?.status, 'cancelled');
    assert.equal((await kernel.service.listBackgroundTasks(child.id))[0]?.status, 'cancelled');
  } finally {
    await kernel.close();
  }
});

test('fallback stays within the same child run and requires a transient failure before any output', {
  timeout: 5000,
}, async () => {
  const { createAgentKernel } = await import('#agent/index.ts');
  const usage = { inputTokens: 1, outputTokens: 1 };
  const primaryRequests: string[] = [];
  const fallbackRequests: ModelRequest[] = [];
  let fallbackAvailable = true;
  let fallbackResolutions = 0;
  const primary: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      const first = request.messages[0]?.content[0];
      const input = first?.type === 'text' ? first.text : '';
      if (request.model === 'parent') {
        if (!request.messages.some((message) => message.role === 'tool')) {
          yield {
            type: 'tool_call_done',
            id: 'delegate',
            name: 'spawn_subagent',
            input: { title: input, instruction: input },
          };
          yield { type: 'done', stopReason: 'tool_use', usage };
        } else {
          yield { type: 'done', stopReason: 'end_turn', usage };
        }
        return;
      }
      primaryRequests.push(input);
      if (input === 'healthy-primary') {
        yield { type: 'text_delta', delta: 'Primary finished successfully' };
        yield { type: 'done', stopReason: 'end_turn', usage };
        return;
      }
      if (input === 'partial') {
        yield { type: 'tool_call_delta', id: 'partial-call', argsDelta: '{' };
      }
      yield {
        type: 'error',
        error:
          input === 'permanent'
            ? { code: 'INVALID_REQUEST', message: '400 invalid_request', retryable: false }
            : { code: 'UNAVAILABLE', message: '503 Service Unavailable', retryable: true },
      };
    },
  };
  const fallback: ModelAdapter = {
    protocol: 'messages',
    async *stream(request) {
      fallbackRequests.push(request);
      if (!request.messages.some((message) => message.role === 'tool')) {
        yield { type: 'tool_call_done', id: 'look-up', name: 'lookup', input: {} };
        yield { type: 'done', stopReason: 'tool_use', usage };
      } else {
        yield { type: 'text_delta', delta: 'Recovered using the fallback' };
        yield { type: 'done', stopReason: 'end_turn', usage };
      }
    },
  };
  const kernel = await createAgentKernel({
    models: ({ model }) => {
      if (model === 'fallback') {
        fallbackResolutions++;
        if (!fallbackAvailable) {
          throw new Error('Configured fallback was removed');
        }
      }
      return { adapter: model === 'fallback' ? fallback : primary, model: model ?? 'parent', reasoningEffort: 'off' };
    },
    modes: [
      { id: 'parent', name: 'Parent', description: 'Coordinate', rolePrompt: 'Delegate.' },
      { id: 'read', name: 'Read', description: 'Read only', rolePrompt: 'Read.', modelOverride: { model: 'primary' } },
    ],
    subagents: { modeId: 'read', toolNames: ['lookup'], fallbackModel: { model: 'fallback' } },
    tools: [
      {
        name: 'lookup',
        description: 'Read a constant',
        readOnly: true,
        concurrencySafe: true,
        inputSchema: z.object({}),
        async execute() {
          return { content: [{ type: 'text', text: '42' }] };
        },
      },
    ],
    backgroundTasks: { wakeOnComplete: false },
    runtimeOptions: { maxModelRetries: 1, sleepFn: async () => {} },
  });
  try {
    for (const input of ['transient', 'partial', 'permanent', 'healthy-primary', 'missing-fallback']) {
      fallbackAvailable = input === 'transient';
      const parent = await kernel.service.createSession(input);
      await (await kernel.service.startRun(parent.id, { input })).completion;
      const task = (await kernel.service.listBackgroundTasks(parent.id))[0];
      assert.ok(task);
      const settled = await kernel.service.getTaskManager().waitForTask(parent.id, task.id);
      assert.equal(settled?.status, ['transient', 'healthy-primary'].includes(input) ? 'completed' : 'failed');
      const child = (await kernel.service.listSessions()).find(
        (session) => session.subagent?.parentSessionId === parent.id
      );
      assert.ok(child);
      const switchEvents = (await kernel.service.getEventsAfter(0)).filter(
        (event) => event.type === 'model_fallback' && event.sessionId === child.id
      );
      assert.equal(switchEvents.length, input === 'transient' ? 1 : 0);
      if (input === 'healthy-primary') {
        assert.equal(settled?.resultText, 'Primary finished successfully');
      }
      if (input === 'missing-fallback') {
        const [run] = (await kernel.service.getSnapshot(child.id)).runs;
        assert.equal(run?.error?.code, 'FALLBACK_MODEL_UNAVAILABLE');
        assert.match(run.error.message, /503 Service Unavailable.*Configured fallback was removed/);
      }
      if (input === 'transient') {
        const snapshot = await kernel.service.getSnapshot(child.id);
        assert.equal(snapshot.runs.length, 1);
        assert.equal(settled?.resultText, 'Recovered using the fallback');
        const assistant = snapshot.activeBranch.filter((message) => message.role === 'assistant');
        assert.deepEqual(
          assistant.map((message) => [message.model, message.protocol]),
          [
            ['fallback', 'messages'],
            ['fallback', 'messages'],
          ]
        );
      }
    }
    assert.deepEqual(primaryRequests, [
      'transient',
      'transient',
      'partial',
      'partial',
      'permanent',
      'healthy-primary',
      'missing-fallback',
      'missing-fallback',
    ]);
    assert.equal(fallbackResolutions, 2);
    assert.deepEqual(
      fallbackRequests.map((request) => request.tools.map((tool) => tool.name)),
      [['lookup'], ['lookup']]
    );
  } finally {
    await kernel.close();
  }
});
