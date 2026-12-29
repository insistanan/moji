import assert from 'node:assert/strict';
import test from 'node:test';
import { approvalAdapter, approvedIncrement, createGate, createServiceFixture } from '#tests/agent-fixtures.ts';

const sessionId = 'service-test';

test('状态轮询在叶子变更、切换分支与相同边界重写摘要后重新估算', async () => {
  const { service, repo } = await createServiceFixture(approvalAdapter());
  const tokens = async () => (await service.getSessionState(sessionId)).estimatedTokens;
  try {
    for (const id of ['a', 'b']) {
      await repo.appendMessage({
        sessionId,
        id,
        role: 'user',
        createdAt: 1,
        content: [{ type: 'text', text: id.repeat(5000) }],
      });
    }
    const both = await tokens();
    assert.equal(await tokens(), both);
    await repo.setContextSummary(sessionId, 'short', 'a');
    const short = await tokens();
    assert.ok(short < both);
    await repo.setContextSummary(sessionId, 'long '.repeat(500), 'a');
    assert.ok((await tokens()) > short);
    await repo.setContextSummary(sessionId, null, null);
    await repo.switchBranchLeaf(sessionId, 'a');
    assert.ok((await tokens()) < both);
    await repo.switchBranchLeaf(sessionId, 'b');
    assert.equal(await tokens(), both);
  } finally {
    await service.close();
    await repo.close();
  }
});

test('并发创建同名会话只允许一次创建和一次广播', async () => {
  const { service, repo } = await createServiceFixture(approvalAdapter());
  try {
    const id = 'same-session';
    const first = service.createSession('first', id);
    await assert.rejects(service.createSession('second', id), { status: 409 });
    assert.equal((await first).title, 'first');
    assert.equal(
      (await service.getEventsAfter(0)).filter((e) => e.type === 'session_created' && e.sessionId === id).length,
      1
    );
  } finally {
    await service.close();
    await repo.close();
  }
});

test('@guardrail 异步读库期间即占用会话，提交成功前不广播，失败后释放操作权', async () => {
  const { service, repo } = await createServiceFixture(approvalAdapter());
  const entered = createGate();
  const release = createGate();
  const read = repo.getSession.bind(repo);
  repo.getSession = async (id) => {
    entered.resolve();
    await release.promise;
    return read(id);
  };
  const publishing = createGate();
  const commit = createGate();
  const append = repo.appendSessionEvent.bind(repo);
  repo.appendSessionEvent = async (id, event) => {
    publishing.resolve();
    await commit.promise;
    return append(id, event);
  };
  const updates: Array<string | null> = [];
  service.events.on('session_updated', (event) => {
    updates.push(event.session.title);
  });
  try {
    const updating = service.updateSession(sessionId, { title: '已提交' });
    await entered.promise;
    await assert.rejects(service.startRun(sessionId, { input: '并发运行' }), { code: 'SESSION_BUSY' });
    release.resolve();
    await publishing.promise;
    assert.deepEqual(updates, []);
    commit.resolve();
    await updating;
    assert.deepEqual(updates, ['已提交']);
    repo.appendSessionEvent = async () => {
      throw new Error('事件写入失败');
    };
    await assert.rejects(service.updateSession(sessionId, { title: '失败' }), /事件写入失败/);
    assert.deepEqual(updates, ['已提交']);
    repo.appendSessionEvent = append;
    await service.updateSession(sessionId, { title: '重试' });
    assert.deepEqual(updates, ['已提交', '重试']);
  } finally {
    release.resolve();
    commit.resolve();
    await service.close();
    await repo.close();
  }
});

for (const outcome of ['commit', 'cancel', 'reject'] as const) {
  test(`@guardrail 写工具必须等待执行意图持久化：${outcome}`, async () => {
    let executions = 0;
    const { service, repo } = await createServiceFixture(approvalAdapter(), 0, [
      {
        ...approvedIncrement,
        requiresApproval: false,
        execute(input, ctx) {
          executions++;
          return approvedIncrement.execute(input, ctx);
        },
      },
    ]);
    const entered = createGate();
    const release = createGate();
    const save = repo.recordToolExecutionIntent.bind(repo);
    repo.recordToolExecutionIntent = async (intent) => {
      if (intent.status === 'in_flight') {
        entered.resolve();
        await release.promise;
        if (outcome === 'reject') {
          throw new Error('无法登记执行意图');
        }
      }
      await save(intent);
    };
    try {
      const run = await service.startRun(sessionId, { input: 'increment' });
      await entered.promise;
      assert.equal(executions, 0);
      if (outcome === 'cancel') {
        await service.abortRun(run.runId);
      }
      release.resolve();
      const result = await run.completion;
      assert.equal(result.status, { commit: 'completed', cancel: 'cancelled', reject: 'failed' }[outcome]);
      assert.equal(executions, outcome === 'commit' ? 1 : 0);
      assert.equal((await repo.getDomainState(sessionId)).counter, executions);
    } finally {
      release.resolve();
      await service.close();
      await repo.close();
    }
  });
}

test('仓储审批方法不完整时仍可在线审批，停机不会留下无法恢复的挂起运行', async () => {
  for (const missing of [
    ['claimPendingApproval'],
    ['getPendingApproval'],
    ['getSessionPendingApproval'],
    ['savePendingApproval'],
    ['getPendingApproval', 'getSessionPendingApproval', 'claimPendingApproval'],
  ]) {
    const { service, repo } = await createServiceFixture(approvalAdapter(), 0, [approvedIncrement]);
    for (const method of missing) {
      Object.defineProperty(repo, method, { value: undefined });
    }
    const requested = createGate();
    service.events.on('tool_approval_requested', () => requested.resolve());
    try {
      const run = await service.startRun(sessionId, { input: 'increment' });
      await requested.promise;
      assert.deepEqual(await repo.listPendingApprovals(), []);
      assert.equal((await service.getSnapshot(sessionId)).pendingApproval?.toolCallId, 'approval-call');
      if (missing.includes('getPendingApproval')) {
        await service.close({ preservePendingApprovals: true });
        assert.equal((await run.completion).status, 'cancelled');
      } else {
        await service.approveTool(run.runId, 'approval-call', true);
        assert.equal((await run.completion).status, 'completed');
        assert.equal((await repo.getDomainState(sessionId)).counter, 1);
      }
    } finally {
      await service.close();
      await repo.close();
    }
  }
});

test('在线与重启审批共用截止时间、授权范围和拒绝反馈规则', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { AgentService } = await import('#agent/application/service/agent-service.ts');
  const cases = [
    { offset: -1, action: 'approve_session', expected: 'approved_session' },
    { offset: 0, action: 'approve_session', expected: 'timed_out' },
    { offset: 1, action: 'approve_session', expected: 'timed_out' },
    { offset: null, action: 'approve_session', expected: 'approved' },
    { offset: null, action: 'deny', expected: 'denied' },
  ] as const;
  for (const { restart, offset, action, expected } of [false, true].flatMap((restart) =>
    cases.map((scenario) => ({ restart, ...scenario }))
  )) {
    const adapter = approvalAdapter();
    const tool = { ...approvedIncrement, allowSessionAutoApprove: offset !== null };
    const fixture = await createServiceFixture(adapter, offset === null ? 0 : 60_000, [tool]);
    const { repo } = fixture;
    let service = fixture.service;
    const requested = createGate();
    service.events.on('tool_approval_requested', requested.resolve);
    try {
      const run = await service.startRun(sessionId, { input: 'increment' });
      await requested.promise;
      const pending = (await service.getRunState(run.runId)).pendingApproval;
      assert.ok(pending);
      if (restart) {
        await service.close({ preservePendingApprovals: true });
        service = new AgentService({
          repo,
          createInitialState: () => ({ counter: 0 }),
          resolveModel: () => ({ adapter, model: 'test-model', reasoningEffort: 'off' }),
          runtime: { tools: [tool], buildSystemPrompts: () => [] },
        });
        assert.deepEqual((await service.getRunState(run.runId)).pendingApproval, pending);
      }
      const finished = createGate();
      service.events.on('run_finished', finished.resolve);
      if (offset === null) {
        assert.equal(pending.expiresAt, undefined);
        t.mock.timers.tick(120_000);
      } else {
        assert.ok(pending.expiresAt);
        t.mock.timers.tick(pending.expiresAt - Date.now() + offset);
      }
      await service.approveTool(run.runId, pending.toolCallId, { decision: action, feedback: '  先确认  ' });
      await finished.promise;
      const decisions = (await repo.getEventsAfter(0)).filter((event) => event.type === 'tool_approval_resolved');
      assert.deepEqual(
        decisions.map((event) => event.decision),
        [expected]
      );
      assert.equal(decisions[0].feedback, expected === 'denied' ? '先确认' : undefined);
      const approved = expected === 'approved' || expected === 'approved_session';
      assert.equal((await repo.getDomainState(sessionId)).counter, approved ? 1 : 0);
      const remembered = (await repo.getSession(sessionId))?.autoApprovedTools ?? [];
      assert.deepEqual(remembered, expected === 'approved_session' ? [tool.name] : []);
      assert.equal(await repo.getPendingApproval(run.runId), null);
    } finally {
      await service.close();
      await repo.close();
    }
  }
});

test('重启后取消挂起审批在结束广播前释放会话，追加故障也保留取消结果', async () => {
  const { AgentService } = await import('#agent/application/service/agent-service.ts');
  for (const failAppend of [false, true]) {
    const adapter = approvalAdapter();
    const { service, repo } = await createServiceFixture(adapter, 0, [approvedIncrement]);
    const requested = createGate();
    service.events.on('tool_approval_requested', requested.resolve);
    const run = await service.startRun(sessionId, { input: '等待批准' });
    await requested.promise;
    await service.close({ preservePendingApprovals: true });
    const resumed = new AgentService({
      repo,
      createInitialState: () => ({ counter: 0 }),
      resolveModel: () => ({ adapter, model: 'test-model', reasoningEffort: 'off' }),
      runtime: { tools: [approvedIncrement], buildSystemPrompts: () => [] },
    });
    try {
      const append = repo.appendRunEventWithSessionEvent.bind(repo);
      repo.appendRunEventWithSessionEvent = async (sid, id, event) => {
        if (failAppend && id === run.runId && event.type === 'run_finished') {
          throw new Error('追加失败');
        }
        return append(sid, id, event);
      };
      const startNext = () => resumed.startRun(sessionId, { input: '下一轮' });
      let next: ReturnType<typeof startNext> | undefined;
      resumed.events.on('run_finished', (event) => {
        if (event.runId === run.runId) {
          next = startNext();
        }
      });
      await resumed.abortRun(run.runId);
      assert.equal(Boolean(next), !failAppend);
      const following = await (next ?? startNext());
      assert.equal((await following.completion).status, 'completed');
      const cancelled = await resumed.getRun(run.runId);
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(cancelled.totalUsage?.inputTokens, 1);
      const events = (await repo.getEventsAfter(0)).filter((event) => 'runId' in event && event.runId === run.runId);
      const decisions = events.filter((event) => event.type === 'tool_approval_resolved');
      assert.deepEqual(
        decisions.map((event) => event.decision),
        ['cancelled']
      );
      const terminal = events.filter((event) => event.type === 'run_finished' || event.type === 'run_error');
      assert.deepEqual(
        terminal.map((event) => event.type),
        failAppend ? [] : ['run_finished']
      );
      assert.equal(await repo.getPendingApproval(run.runId), null);
      assert.equal((await repo.getDomainState(sessionId)).counter, 0);
    } finally {
      await resumed.close();
      await repo.close();
    }
  }
});

test('审批领取尚未落库时，超时、提交和取消只保留最先作出的决定', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  for (const first of ['approved', 'timed_out', 'cancelled']) {
    const { repo, service } = await createServiceFixture(approvalAdapter(), 60_000, [approvedIncrement]);
    const requested = createGate();
    const release = createGate();
    const claim = repo.claimPendingApproval.bind(repo);
    const decisions: string[] = [];
    repo.claimPendingApproval = async (event) => {
      decisions.push(event.decision);
      await release.promise;
      return claim(event);
    };
    service.events.on('tool_approval_requested', requested.resolve);
    try {
      const run = await service.startRun(sessionId, { input: 'increment' });
      await requested.promise;
      const approve = () => service.approveTool(run.runId, 'approval-call', true);
      const approval = first === 'approved' ? approve() : undefined;
      if (first === 'cancelled') {
        await service.abortRun(run.runId);
      }
      t.mock.timers.tick(60_000);
      if (first !== 'cancelled') {
        await service.abortRun(run.runId);
      }
      await assert.rejects(approve(), { code: 'APPROVAL_NOT_FOUND' });
      release.resolve();
      await approval;
      assert.equal((await run.completion).status, 'cancelled');
      assert.deepEqual(decisions, [first]);
      const events = (await repo.getEventsAfter(0)).filter((event) => event.type === 'tool_approval_resolved');
      assert.deepEqual(
        events.map((event) => event.decision),
        [first]
      );
      assert.equal(await repo.getPendingApproval(run.runId), null);
      assert.equal((await repo.getDomainState(sessionId)).counter, 0);
    } finally {
      release.resolve();
      await service.close();
      await repo.close();
    }
  }
});

test('@guardrail 审批快照与结算按顺序持久化，结算中重复提交不能领取同一运行', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { service, repo } = await createServiceFixture(approvalAdapter(), 60_000, [approvedIncrement]);
  const saving = createGate();
  const saved = createGate();
  const requested = createGate();
  const settling = createGate();
  const settled = createGate();
  const save = repo.savePendingApproval.bind(repo);
  const claim = repo.claimPendingApproval.bind(repo);
  repo.savePendingApproval = async (record) => {
    saving.resolve();
    await saved.promise;
    await save(record);
  };
  repo.claimPendingApproval = async (event) => {
    settling.resolve();
    await settled.promise;
    return claim(event);
  };
  const events: string[] = [];
  service.events.on('tool_approval_requested', () => {
    events.push('requested');
    requested.resolve();
  });
  service.events.on('tool_approval_resolved', () => {
    events.push('resolved');
  });
  service.events.on('tool_started', () => {
    events.push('started');
  });
  try {
    const run = await service.startRun(sessionId, { input: 'increment' });
    await saving.promise;
    assert.deepEqual(events, []);
    t.mock.timers.tick(500);
    saved.resolve();
    await requested.promise;
    const durable = await repo.getPendingApproval(run.runId);
    assert.ok(durable?.expiresAt);
    assert.equal(durable.expiresAt - Date.now(), 59_500);
    assert.equal((await service.getSnapshot(sessionId)).pendingApproval?.expiresAt, durable.expiresAt);
    const approval = service.approveTool(run.runId, 'approval-call', true);
    await settling.promise;
    assert.deepEqual(events, ['requested']);
    await assert.rejects(service.approveTool(run.runId, 'approval-call', true), { code: 'APPROVAL_NOT_FOUND' });
    settled.resolve();
    await approval;
    assert.equal((await run.completion).status, 'completed');
    assert.deepEqual(events, ['requested', 'resolved', 'started']);
  } finally {
    saved.resolve();
    settled.resolve();
    await service.close();
    await repo.close();
  }
});
