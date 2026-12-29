import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { InternalMessage, ModelCallRecord } from '#agent/protocol/types.ts';
import type { DurablePendingApproval, SessionRepository } from '#agent/storage/session-repository.ts';

type AwaitableRepository<TState> = Required<SessionRepository<TState>>;

type State = { counter: number };

export interface RepositoryFixture {
  repo: AwaitableRepository<State>;
  /** 使下次事件插入失败；用于验证消息、执行记录和事件跨表原子性。 */
  rejectEventWrites(): void | Promise<void>;
  allowEventWrites(): void | Promise<void>;
  /** 读取实际工具登记的状态，不依赖特定数据库的表名。 */
  executionStatus(runId: string, callId: string): string | null | Promise<string | null>;
  /** 文件仓储关闭后重开；内存仓储不提供。 */
  reopen?(): AwaitableRepository<State> | Promise<AwaitableRepository<State>>;
  dispose(): void | Promise<void>;
}

function message(
  sessionId: string,
  id: string,
  parentId?: string | null
): Omit<InternalMessage, 'parentId'> & {
  parentId?: string | null;
} {
  return { id, sessionId, parentId, role: 'user', content: [{ type: 'text', text: id }], createdAt: 1 };
}

function approval(sessionId: string, runId: string, assistantMessageId: string): DurablePendingApproval {
  return {
    sessionId,
    runId,
    assistantMessageId,
    toolCallId: 'save',
    toolName: 'save',
    input: { value: 'approved value' },
    allowSessionAutoApprove: false,
    createdAt: 10,
    expiresAt: 100,
    resumeContext: {
      turnIndex: 2,
      modelSelection: { modelKey: 'catalog-entry' },
      completedToolResults: [
        { type: 'tool_result', toolCallId: 'read', toolName: 'read', isError: false, content: [] },
      ],
    },
  };
}

/** 数据库无关的可观察行为；适配器仅提供建库、故障注入与关闭接缝。 */
export async function repositoryConformance(
  t: TestContext,
  create: () => RepositoryFixture | Promise<RepositoryFixture>
): Promise<void> {
  async function scenario(name: string, check: (fixture: RepositoryFixture) => Promise<void>) {
    await t.test(name, async () => {
      const fixture = await create();
      try {
        await check(fixture);
      } finally {
        await fixture.dispose();
      }
    });
  }

  await scenario('会话幂等创建、领域状态和元数据独立更新，返回值不能改写存储', async ({ repo }) => {
    const created = await repo.ensureSession('s', { counter: 1 }, 'original');
    assert.equal(created.title, 'original');
    created.domainState.counter = 999;
    const existing = await repo.ensureSession('s', { counter: 2 }, 'replacement');
    assert.equal(existing.title, 'original');
    assert.deepEqual(existing.domainState, { counter: 1 });
    await repo.setDomainState('s', { counter: 3 });
    await repo.updateSessionMeta('s', { title: 'renamed', approvalMode: 'read_only', autoApprovedTools: ['read'] });
    const updated = await repo.updateSessionMeta('s', { systemPrompt: 'instructions' });
    assert.equal(updated.title, 'renamed');
    assert.equal(updated.approvalMode, 'read_only');
    assert.deepEqual(updated.autoApprovedTools, ['read']);
    assert.deepEqual(await repo.getDomainState('s'), { counter: 3 });
    await repo.setContextSummary('s', 'summary', null);
    assert.equal((await repo.getSession('s'))?.contextSummary, 'summary');
    await repo.setContextSummary('s', null, null);
    assert.equal((await repo.getSession('s'))?.contextSummary, null);
    assert.equal(await repo.getSession('missing'), null);
  });

  await scenario('活动模式只取当前分支最后一次可信切换，子代理固定模式优先', async ({ repo }) => {
    await repo.ensureSession('s', { counter: 0 });
    const delta = (activeModeId: string, toolName = 'switch_mode', isError = false) => ({
      type: 'tool_result' as const,
      toolName,
      toolCallId: activeModeId,
      isError,
      content: [],
      governanceDelta: { activeModeId },
    });
    await repo.appendMessage({ ...message('s', 'one'), role: 'tool', content: [delta('first'), delta('second')] });
    await repo.appendMessage({
      ...message('s', 'two'),
      role: 'tool',
      content: [delta('untrusted', 'call_loaded_tool'), delta('failed', 'switch_mode', true)],
    });
    await repo.appendMessage({ ...message('s', 'three'), role: 'tool', content: [delta('latest')] });
    assert.equal(await repo.isModeInUse('latest', 'default'), true);
    await repo.switchBranchLeaf('s', 'two');
    for (const mode of ['untrusted', 'failed', 'default', 'latest', 'first']) {
      assert.equal(await repo.isModeInUse(mode, 'default'), false, mode);
    }
    assert.equal(await repo.isModeInUse('second', 'default'), true);
    await repo.createSubagentSession('child', { counter: 0 }, 'child', {
      role: 'subagent',
      parentSessionId: 's',
      rootSessionId: 's',
      depth: 1,
      modeId: 'fixed',
    });
    assert.equal(await repo.isModeInUse('fixed', 'default'), true);
    assert.equal(await repo.isModeInUse('second', 'default', ['child']), false);
    await repo.switchBranchLeaf('s', null);
    assert.equal(await repo.isModeInUse('default', 'default'), true);
  });

  await scenario('消息树按因果顺序还原，分叉与跨会话非法父节点不会污染激活分支', async ({ repo }) => {
    await repo.ensureSession('s', { counter: 0 });
    await repo.ensureSession('other', { counter: 0 });
    await repo.appendMessage(message('s', 'root'));
    await repo.appendMessage(message('s', 'left'));
    await repo.appendMessage(message('s', 'right', 'root'));
    assert.deepEqual(
      (await repo.getActiveBranchMessages('s')).map((m) => m.id),
      ['root', 'right']
    );
    await repo.switchBranchLeaf('s', 'left');
    assert.deepEqual(
      (await repo.getActiveBranchMessages('s')).map((m) => m.id),
      ['root', 'left']
    );
    await assert.rejects(async () => repo.appendMessage(message('other', 'illegal', 'root')));
    await assert.rejects(async () => repo.switchBranchLeaf('other', 'left'));
    assert.deepEqual(await repo.getAllSessionMessages('other'), []);
    assert.equal((await repo.getSession('other'))?.activeLeafId, null);
    assert.deepEqual(
      (await repo.getAllSessionMessages('s')).map((m) => m.id),
      ['root', 'left', 'right']
    );
    await repo.switchBranchLeaf('s', null);
    assert.deepEqual(await repo.getActiveBranchMessages('s'), []);
    assert.equal((await repo.getAllSessionMessages('s')).length, 3);
  });

  await scenario('消息、工具登记与事件提交失败一起回滚，重试只产生一次提交', async (fixture) => {
    const { repo } = fixture;
    await repo.ensureSession('s', { counter: 0 });
    const runId = await repo.createRun('s', 'r');
    const committed = await repo.commitMessageWithEvent({
      ...message('s', 'call'),
      runId,
      role: 'assistant',
      content: [{ type: 'tool_call', id: 'save', name: 'save', input: {} }],
    });
    await repo.recordToolExecutionIntent({
      sessionId: 's',
      runId,
      assistantMessageId: 'call',
      toolCallId: 'save',
      toolName: 'save',
      readOnly: false,
      status: 'in_flight',
    });
    const result = {
      ...message('s', 'result'),
      runId,
      role: 'tool' as const,
      content: [{ type: 'tool_result' as const, toolCallId: 'save', toolName: 'save', isError: false, content: [] }],
    };
    await fixture.rejectEventWrites();
    await assert.rejects(async () => repo.commitMessageWithEvent(result), /event rejected/);
    assert.equal((await repo.getSession('s'))?.activeLeafId, 'call');
    assert.equal((await repo.getAllSessionMessages('s')).length, 1);
    assert.equal((await repo.getActiveBranchMessages('s')).length, 1);
    assert.equal(await repo.getEventCursor(), committed.cursor);
    assert.equal(await fixture.executionStatus(runId, 'save'), 'in_flight');
    await fixture.allowEventWrites();
    const saved = await repo.commitMessageWithEvent(result);
    assert.equal(await fixture.executionStatus(runId, 'save'), 'completed');
    assert.deepEqual(await repo.getEventsAfter(committed.cursor), [saved]);
    assert.deepEqual(
      (await repo.getSessionEvents('s')).map((e) => e.seq),
      [1, 2]
    );
  });

  await scenario('参考消息批次与事件原子提交，失败不推进叶子，来源元信息可往返', async (fixture) => {
    let repo = fixture.repo;
    await repo.ensureSession('references', { counter: 0 });
    await repo.createRun('references', 'reference-run', 'user-message');
    const batch = [
      {
        ...message('references', 'reference-one'),
        runId: 'reference-run',
        reference: { source: 'memory', key: 'language:v2' },
        content: [{ type: 'text' as const, text: '用户偏好 Go。' }],
      },
      {
        ...message('references', 'reference-two'),
        runId: 'reference-run',
        reference: { source: 'project', key: 'database:v1' },
        content: [{ type: 'text' as const, text: '项目使用 PostgreSQL。' }],
      },
      { ...message('references', 'user-message'), runId: 'reference-run' },
    ];
    await fixture.rejectEventWrites();
    await assert.rejects(async () => repo.commitMessageBatchWithEvents(batch), /event rejected/);
    assert.deepEqual(await repo.getAllSessionMessages('references'), []);
    assert.equal((await repo.getSession('references'))?.activeLeafId, null);
    await fixture.allowEventWrites();
    const committed = await repo.commitMessageBatchWithEvents(batch);
    assert.deepEqual(
      committed.map((event) => [event.message.id, event.message.parentId, event.message.reference?.source]),
      [
        ['reference-one', null, 'memory'],
        ['reference-two', 'reference-one', 'project'],
        ['user-message', 'reference-two', undefined],
      ]
    );
    assert.equal((await repo.getSession('references'))?.activeLeafId, 'user-message');
    const totalUsage = { inputTokens: 0, outputTokens: 0 };
    await repo.finishRun('reference-run', 'completed', totalUsage);
    await repo.appendEvent('references', 'reference-run', {
      type: 'run_finished',
      runId: 'reference-run',
      status: 'completed',
      totalUsage,
    });
    const beforeReopen = await repo.getEventsAfter(0);
    if (fixture.reopen) {
      repo = await fixture.reopen();
      assert.deepEqual(
        (await repo.getActiveBranchMessages('references')).map((message) => [
          message.id,
          message.reference?.source,
          message.reference?.key,
        ]),
        [
          ['reference-one', 'memory', 'language:v2'],
          ['reference-two', 'project', 'database:v1'],
          ['user-message', undefined, undefined],
        ]
      );
      assert.deepEqual(await repo.getEventsAfter(0), beforeReopen);
    }
    assert.deepEqual(
      (await repo.getEventsAfter(0)).map((event) =>
        event.type === 'message_committed' ? (event.message.reference?.key ?? event.message.id) : event.type
      ),
      ['language:v2', 'database:v1', 'user-message', 'run_finished']
    );
  });

  await scenario('参考收件箱拒绝无法核对分支代次的锚点和跨会话、跨运行的尾随消息', async ({ repo }) => {
    await repo.ensureSession('owner', { counter: 0 });
    await repo.ensureSession('other', { counter: 0 });
    await repo.appendMessage(message('owner', 'imported'));
    await repo.switchBranchLeaf('owner', null);
    await repo.switchBranchLeaf('owner', 'imported');
    const now = Date.now();
    await assert.rejects(
      repo.enqueueReferenceInbox({
        sessionId: 'owner',
        anchorMessageId: 'imported',
        maxPendingItems: 1,
        effectiveReferences: [],
        items: [
          { id: 'late', source: 'project', text: '旧分支', tokenCount: 30, createdAt: now, expiresAt: now + 60_000 },
        ],
      }),
      { code: 'REFERENCE_ANCHOR_STALE' }
    );
    await repo.createRun('owner', 'current');
    await repo.createRun('other', 'another');
    for (const [sessionId, runId] of [
      ['other', 'current'],
      ['owner', 'another'],
    ]) {
      await assert.rejects(
        repo.commitReferenceInbox({
          sessionId: 'owner',
          runId: 'current',
          now,
          expectedLeafId: 'imported',
          decisions: [],
          trailingMessages: [{ ...message(sessionId, 'foreign'), runId }],
        }),
        /session and run/
      );
    }
    await assert.rejects(
      repo.commitReferenceInbox({
        sessionId: 'owner',
        runId: 'current',
        now,
        expectedLeafId: 'imported',
        decisions: [],
        trailingMessages: [{ ...message('owner', 'detached', null), runId: 'current' }],
      }),
      /active branch/
    );
    assert.equal((await repo.getSession('owner'))?.activeLeafId, 'imported');
    assert.equal((await repo.getSession('other'))?.activeLeafId, null);
    assert.equal((await repo.summarizeReferenceInbox('owner', now)).pending, 0);
  });

  await scenario('参考收件箱原子入箱与消费，失败不推进叶子也不丢队列项', async (fixture) => {
    let repo = fixture.repo;
    await repo.ensureSession('inbox', { counter: 0 });
    await repo.createRun('inbox', 'inbox-run', 'user-anchor');
    await repo.commitMessageWithEvent({
      ...message('inbox', 'user-anchor'),
      runId: 'inbox-run',
    });
    const now = Date.now();
    const expiresAt = now + 60_000;
    const inbox = { sessionId: 'inbox', anchorMessageId: 'user-anchor', maxPendingItems: 4, effectiveReferences: [] };
    const item = { source: 'memory', key: 'deploy:v1', text: '部署资料', tokenCount: 20, createdAt: now, expiresAt };
    function enqueue(id: string, key = item.key) {
      return repo.enqueueReferenceInbox({ ...inbox, items: [{ ...item, id, key }] });
    }
    const enqueued = await repo.enqueueReferenceInbox({
      ...inbox,
      sourceRunId: 'inbox-run',
      items: [{ ...item, id: 'pending-one' }],
    });
    assert.deepEqual(enqueued, { queued: 1, duplicates: 0 });
    assert.deepEqual(await enqueue('pending-retry'), { queued: 0, duplicates: 1 });
    await assert.rejects(
      repo.enqueueReferenceInbox({
        ...inbox,
        items: [
          { ...item, id: 'pending-new', key: 'other' },
          { ...item, id: 'pending-conflict', text: '不同正文' },
        ],
      }),
      { code: 'REFERENCE_CONFLICT' }
    );
    const pending = await repo.listPendingReferenceInbox('inbox', now);
    assert.deepEqual(
      pending.map((item) => [item.id, item.anchorMessageId, item.sourceRunId, item.branchVersion]),
      [['pending-one', 'user-anchor', 'inbox-run', 0]]
    );
    // 诊断聚合只给数量、等待时长与原因，不复制正文。
    const pendingSummary = await repo.summarizeReferenceInbox('inbox', now + 500);
    assert.deepEqual(
      [
        pendingSummary.pending,
        pendingSummary.pendingTokens,
        pendingSummary.oldestPendingAgeMs,
        pendingSummary.counts.pending,
      ],
      [1, 20, 500, 1]
    );
    assert.equal(JSON.stringify(pendingSummary).includes('部署资料'), false);

    // 事件写入失败时回滚整批，包括尾随输入，重试相同的提交。
    const batch = {
      sessionId: 'inbox',
      runId: 'inbox-run',
      now,
      expectedLeafId: 'user-anchor',
      decisions: [{ itemId: 'pending-one', action: 'commit' as const, messageId: 'reference-one', createdAt: now }],
      trailingMessages: [{ ...message('inbox', 'user-after'), runId: 'inbox-run', createdAt: now }],
    };
    await fixture.rejectEventWrites();
    await assert.rejects(repo.commitReferenceInbox(batch), /event rejected/);
    await fixture.allowEventWrites();
    assert.equal((await repo.getSession('inbox'))?.activeLeafId, 'user-anchor');
    assert.equal((await repo.getAllSessionMessages('inbox')).length, 1);
    assert.deepEqual(await repo.listPendingReferenceInbox('inbox', now), pending);

    const committed = await repo.commitReferenceInbox(batch);
    assert.deepEqual(
      committed.committed.map((event) => [event.message.id, event.message.parentId, event.message.reference?.key]),
      [
        ['reference-one', 'user-anchor', 'deploy:v1'],
        ['user-after', 'reference-one', undefined],
      ]
    );
    assert.equal((await repo.getSession('inbox'))?.activeLeafId, 'user-after');
    assert.deepEqual(await repo.listPendingReferenceInbox('inbox', now), []);
    // 消费后诊断显示已提交数量，且不再有待投递项。
    const committedSummary = await repo.summarizeReferenceInbox('inbox', now);
    assert.equal(committedSummary.pending, 0);
    assert.equal(committedSummary.oldestPendingAgeMs, null);
    assert.equal(committedSummary.counts.committed, 1);
    // 消费不会重复提交同一项。
    assert.deepEqual(
      (
        await repo.commitReferenceInbox({
          sessionId: 'inbox',
          runId: 'inbox-run',
          now,
          expectedLeafId: 'user-after',
          decisions: [{ itemId: 'pending-one', action: 'commit', messageId: 'duplicate', createdAt: now }],
          trailingMessages: [],
        })
      ).committed,
      []
    );

    // 同一锚点的传输重试，即使已不在有效窗口中也不能再次入箱。
    assert.deepEqual(await enqueue('retry-committed'), { queued: 0, duplicates: 1 });

    // 与窗口资料重复的回调也要保留回执，旧锚点不能在摘要后再次投递。
    const existing = { source: 'memory', key: 'initial:v1', text: '窗口中的资料' };
    const retry = { ...inbox, anchorMessageId: 'user-after', items: [{ ...item, ...existing, id: 'receipt' }] };
    for (const effectiveReferences of [[existing], []]) {
      assert.deepEqual(await repo.enqueueReferenceInbox({ ...retry, effectiveReferences }), {
        queued: 0,
        duplicates: 1,
      });
    }
    assert.equal((await repo.summarizeReferenceInbox('inbox', now)).reasons.duplicate, 1);

    // 选取后、提交前过期的资料也必须留在消息树外。
    await repo.enqueueReferenceInbox({
      ...inbox,
      items: [
        { id: 'expires', source: 'project', text: '过期资料', tokenCount: 20, createdAt: now - 100, expiresAt: now },
      ],
    });
    const expired = await repo.commitReferenceInbox({
      sessionId: 'inbox',
      runId: 'inbox-run',
      now: now - 1,
      expectedLeafId: 'user-after',
      decisions: [{ itemId: 'expires', action: 'commit', messageId: 'too-late', createdAt: expiresAt }],
      trailingMessages: [],
    });
    assert.deepEqual(expired, { committed: [], skipped: [{ itemId: 'expires', reason: 'expired' }] });
    assert.equal((await repo.getSession('inbox'))?.activeLeafId, 'user-after');
    assert.equal((await repo.summarizeReferenceInbox('inbox', expiresAt)).counts.expired, 1);

    // 分支切换递增代次并失效旧待投递项。
    await enqueue('pending-two', 'deploy:v2');
    const beforeSwitch = await repo.getAllSessionMessages('inbox');
    await repo.switchBranchLeaf('inbox', 'user-anchor');
    assert.deepEqual(await repo.listPendingReferenceInbox('inbox', Date.now()), []);
    const afterSwitch = await repo.summarizeReferenceInbox('inbox', Date.now());
    assert.equal(afterSwitch.reasons.branch_switched, 1);
    assert.equal(JSON.stringify(afterSwitch).includes(item.text), false);
    await assert.rejects(enqueue('pending-three', 'deploy:v3'), { code: 'REFERENCE_ANCHOR_STALE' });
    assert.deepEqual(await repo.getAllSessionMessages('inbox'), beforeSwitch);

    await repo.finishRun('inbox-run', 'completed', { inputTokens: 0, outputTokens: 0 });
    const beforeReopen = await repo.getAllSessionMessages('inbox');
    if (fixture.reopen) {
      repo = await fixture.reopen();
      assert.deepEqual(await repo.getAllSessionMessages('inbox'), beforeReopen);
      assert.deepEqual(await repo.listPendingReferenceInbox('inbox', Date.now()), []);
    }
    await repo.deleteSession('inbox');
    assert.equal(await repo.getSession('inbox'), null);
  });

  await scenario(
    '审批领取原子防重，错误调用 ID 或事件写入失败均不消耗快照',
    async ({ repo, rejectEventWrites, allowEventWrites }) => {
      await repo.ensureSession('s', { counter: 0 });
      await repo.createRun('s', 'r');
      await repo.appendMessage({ ...message('s', 'call'), runId: 'r', role: 'assistant' });
      const snapshot = approval('s', 'r', 'call');
      await repo.ensureSession('other', { counter: 0 });
      await assert.rejects(repo.savePendingApproval({ ...snapshot, sessionId: 'other' }));
      assert.equal(await repo.getPendingApproval('r'), null);
      await repo.savePendingApproval(snapshot);
      assert.equal((await repo.getRun('r'))?.status, 'waiting_approval');
      assert.deepEqual(await repo.getSessionPendingApproval('s'), snapshot);
      const event = { type: 'tool_approval_resolved', runId: 'r', toolCallId: 'save', decision: 'approved' } as const;
      assert.equal(await repo.claimPendingApproval({ ...event, toolCallId: 'wrong-id' }), null);
      await rejectEventWrites();
      await assert.rejects(repo.claimPendingApproval(event));
      await allowEventWrites();
      assert.deepEqual(await repo.getPendingApproval('r'), snapshot);
      assert.equal((await repo.getRun('r'))?.status, 'waiting_approval');
      const claims = await Promise.all([repo.claimPendingApproval(event), repo.claimPendingApproval(event)]);
      assert.equal(claims.filter(Boolean).length, 1);
      assert.deepEqual(await repo.getEventsAfter(0), claims.filter(Boolean));
      assert.equal((await repo.getRun('r'))?.status, 'running');
      assert.equal(await repo.getPendingApproval('r'), null);
      assert.deepEqual(await repo.listPendingApprovals(), []);
      await repo.savePendingApproval(snapshot);
      await repo.finishRun('r', 'cancelled', { inputTokens: 2, outputTokens: 1 });
      assert.equal(await repo.getPendingApproval('r'), null);
      assert.equal((await repo.getRun('r'))?.status, 'cancelled');
    }
  );

  await scenario('事件分页、过滤与订阅合并有序去重，删除后全局游标不回退', async ({ repo }) => {
    const s = await repo.ensureSession('s', { counter: 0 });
    const other = await repo.ensureSession('other', { counter: 0 });
    const first = await repo.appendSessionEvent('s', { type: 'session_created', sessionId: 's', session: s });
    const second = await repo.appendSessionEvent('other', {
      type: 'session_created',
      sessionId: 'other',
      session: other,
    });
    await repo.createRun('s', 'r');
    const third = await repo.appendRunEventWithSessionEvent('s', 'r', {
      type: 'turn_started',
      runId: 'r',
      turnIndex: 0,
    });
    await repo.createRun('other', 'other-run');
    await repo.appendRunEventWithSessionEvent('other', 'other-run', {
      type: 'turn_started',
      runId: 'other-run',
      turnIndex: 0,
    });
    assert.deepEqual(await repo.getEventsAfter(0, 2), [first, second]);
    assert.deepEqual(await repo.getEventsAfter(second.cursor!, 1, { sessionId: 's' }), [third]);
    assert.deepEqual(await repo.getEventsAfter(0, 100, { runId: 'r', types: ['turn_started'] }), [third]);
    assert.deepEqual(await repo.getSubscriptionEventsAfter('s', 0, 100), [first, second, third]);
    const cursor = await repo.getEventCursor();
    await repo.deleteSession('s');
    await repo.deleteSession('other');
    assert.equal(await repo.getEventCursor(), cursor);
    assert.deepEqual(await repo.getEventsAfter(0), []);
    const next = await repo.ensureSession('next', { counter: 0 });
    const afterDelete = await repo.appendSessionEvent('next', {
      type: 'session_created',
      sessionId: 'next',
      session: next,
    });
    assert.ok(afterDelete.cursor! > cursor);
  });

  await scenario('调用账目分页不缩减全页汇总，后代会话范围与失败调用用量保持一致', async ({ repo }) => {
    await repo.ensureSession('s', { counter: 0 });
    await repo.createSubagentSession('child', { counter: 0 }, 'child', {
      parentSessionId: 's',
      rootSessionId: 's',
      depth: 1,
      role: 'subagent',
      modeId: 'ask',
    });
    await repo.ensureSession('other', { counter: 0 });
    const call = (sessionId: string, id: string, usage: ModelCallRecord['usage']): ModelCallRecord => ({
      id,
      sessionId,
      runId: null,
      rootRunId: null,
      kind: 'primary',
      model: 'fixture',
      protocol: 'chat',
      status: id === 'failed' ? 'failed' : 'completed',
      usage,
      estimatedInputTokens: 1,
      estimatedOutputTokens: 1,
      maxOutputTokens: 10,
      startedAt: 1,
      endedAt: 2,
    });
    for (const item of [
      call('s', 'first', { inputTokens: 10, outputTokens: 4 }),
      call('s', 'failed', { inputTokens: 2, outputTokens: 1 }),
      call('child', 'child-call', null),
      call('other', 'unrelated', { inputTokens: 100, outputTokens: 100 }),
    ]) {
      await repo.appendSessionEvent(item.sessionId, {
        type: 'model_call_finished',
        sessionId: item.sessionId,
        call: item,
      });
    }
    const first = await repo.queryModelCalls({ sessionId: 's', includeDescendants: true, limit: 1 });
    assert.equal(first.hasMore, true);
    assert.equal(first.totalUsage.inputTokens, 12);
    assert.equal(first.totalUsage.outputTokens, 5);
    assert.equal(first.unreportedCalls, 1);
    const second = await repo.queryModelCalls({
      sessionId: 's',
      includeDescendants: true,
      after: first.nextCursor,
      limit: 1,
    });
    assert.equal(second.calls[0].id, 'failed');
    assert.deepEqual(second.totalUsage, first.totalUsage);
    const direct = await repo.queryModelCalls({ sessionId: 's' });
    assert.equal(direct.calls.length, 2);
    assert.equal(direct.unreportedCalls, 0);
  });

  await scenario('技能 upsert 保留创建时间，会话级联删除清理审批、运行与消息且不删除全局技能', async ({ repo }) => {
    await repo.ensureSession('s', { counter: 0 });
    await repo.createRun('s', 'r');
    await repo.appendMessage({ ...message('s', 'call'), runId: 'r' });
    await repo.savePendingApproval(approval('s', 'r', 'call'));
    const skill = {
      definition: { name: 'skill', description: 'first', instructions: 'instructions' },
      createdAt: 1,
      updatedAt: 1,
    };
    await repo.saveImportedSkill(skill);
    await repo.saveImportedSkill({
      ...skill,
      definition: { ...skill.definition, description: 'updated' },
      createdAt: 2,
      updatedAt: 2,
    });
    const stored = await repo.listImportedSkills();
    assert.equal(stored.length, 1);
    assert.equal(stored[0].createdAt, 1);
    assert.equal(stored[0].updatedAt, 2);
    assert.equal(stored[0].definition.description, 'updated');
    await repo.deleteSession('s');
    assert.equal(await repo.getRun('r'), null);
    assert.equal(await repo.getPendingApproval('r'), null);
    assert.deepEqual(await repo.getAllSessionMessages('s'), []);
    assert.deepEqual(await repo.listSessions(), []);
    assert.equal((await repo.listImportedSkills()).length, 1);
    await repo.deleteImportedSkill('skill');
    assert.deepEqual(await repo.listImportedSkills(), []);
  });

  await scenario('重启修复区分尚未执行、只读中断与写入副作用未知，不重复生成终态', async (fixture) => {
    if (!fixture.reopen) {
      return;
    }
    let repo = fixture.repo;
    await repo.ensureSession('s', { counter: 0 });
    const runId = await repo.createRun('s', 'interrupted');
    await repo.commitMessageWithEvent({
      ...message('s', 'calls'),
      runId,
      role: 'assistant',
      content: ['pending', 'read', 'write'].map((id) => ({ type: 'tool_call' as const, id, name: id, input: {} })),
    });
    for (const id of ['pending', 'read', 'write']) {
      await repo.recordToolExecutionIntent({
        sessionId: 's',
        runId,
        assistantMessageId: 'calls',
        toolCallId: id,
        toolName: id,
        readOnly: id === 'read',
        status: id === 'pending' ? 'pending_approval' : 'in_flight',
      });
    }
    repo = await fixture.reopen();
    const run = await repo.getRun(runId);
    assert.equal(run?.status, 'failed');
    assert.equal(run.error?.code, 'RUN_INTERRUPTED');
    assert.deepEqual(run.error?.interruptedWriteTools, ['write']);
    const leaf = (await repo.getActiveBranchMessages('s')).at(-1);
    assert.equal(leaf?.role, 'tool');
    assert.deepEqual(
      leaf.content.map((b) => b.type === 'tool_result' && b.recoveryKind),
      ['not_started', 'read_only_interrupted', 'write_side_effect_unknown']
    );
    const events = await repo.getEventsAfter(0);
    assert.deepEqual(
      events.map((e) => e.type),
      ['message_committed', 'message_committed', 'run_error', 'run_finished']
    );
    repo = await fixture.reopen();
    assert.deepEqual(await repo.getEventsAfter(0), events);
  });

  await scenario('终态已写入时重开只补缺失的错误或结束事件', async (fixture) => {
    if (!fixture.reopen) {
      return;
    }
    let repo = fixture.repo;
    await repo.ensureSession('s', { counter: 0 });
    const totalUsage = { inputTokens: 10, outputTokens: 4 };
    const error = { code: 'RUN_FAILED', message: '写入失败', retryable: false };
    for (const runId of ['missing-error', 'missing-finish']) {
      await repo.createRun('s', runId);
      await repo.finishRun(runId, 'failed', totalUsage, error);
      await repo.appendRunEventWithSessionEvent(
        's',
        runId,
        runId === 'missing-error'
          ? { type: 'run_finished', runId, status: 'failed', totalUsage }
          : { type: 'run_error', runId, error }
      );
    }
    repo = await fixture.reopen();
    const events = await repo.getEventsAfter(0);
    for (const id of ['missing-error', 'missing-finish']) {
      const matching = events.filter((e) => 'runId' in e && e.runId === id);
      assert.deepEqual(matching.map((e) => e.type).sort(), ['run_error', 'run_finished']);
      assert.deepEqual((await repo.getRun(id))?.error, error);
    }
    repo = await fixture.reopen();
    assert.deepEqual(await repo.getEventsAfter(0), events);
  });

  await scenario('文件重开保留持久审批、分支、用量和游标，第二次重开不会重复修复', async (fixture) => {
    if (!fixture.reopen) {
      return;
    }
    let repo = fixture.repo;
    await repo.ensureSession('s', { counter: 7 });
    await repo.createRun('s', 'waiting');
    await repo.appendMessage({ ...message('s', 'call'), runId: 'waiting', role: 'assistant' });
    const pending = approval('s', 'waiting', 'call');
    await repo.savePendingApproval(pending);
    await repo.appendRunEventWithSessionEvent('s', 'waiting', { type: 'turn_started', runId: 'waiting', turnIndex: 0 });
    await repo.createRun('s', 'done');
    const totalUsage = { inputTokens: 12, outputTokens: 3 };
    await repo.finishRun('done', 'completed', totalUsage);
    const event = await repo.appendRunEventWithSessionEvent('s', 'done', {
      type: 'run_finished',
      runId: 'done',
      status: 'completed',
      totalUsage,
    });
    for (let i = 0; i < 2; i++) {
      repo = await fixture.reopen();
      assert.deepEqual(await repo.getPendingApproval('waiting'), pending);
      assert.equal((await repo.getRun('waiting'))?.status, 'waiting_approval');
      assert.equal((await repo.getRun('done'))?.totalUsage?.inputTokens, 12);
      assert.deepEqual(await repo.getDomainState('s'), { counter: 7 });
      assert.deepEqual(
        (await repo.getActiveBranchMessages('s')).map((m) => m.id),
        ['call']
      );
      assert.equal(await repo.getEventCursor(), event.cursor);
    }
  });
}
