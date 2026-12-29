import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

// Load the same classic scripts as the page; no DOM, network or running model is needed for these contracts.
function workbench(bindings: Record<string, unknown> = {}) {
  const context = createContext({ TextEncoder, URL, AbortController, draft: { attachments: [] }, sending: new Map() });
  runInContext('globalThis.window = globalThis', context);
  for (const file of [
    'state',
    'vendor/marked.min',
    'vendor/marked-cjk-friendly.min',
    'markdown',
    'mermaid-renderer',
    'seed-view',
    'choice-card',
    'message-images',
    'conversation-shared',
    'sessions',
    'timeline',
  ]) {
    const url = new URL(`../../hosts/go-app/static/${file}.js`, import.meta.url);
    runInContext(readFileSync(url, 'utf8'), context, { filename: file });
  }
  Object.assign(context, bindings);
  return runInContext(
    `({
    state, parseMarkdown, closedFence, tableText, validateDiagramSource,
    completedReplyIndex, isCompletedReply, canInsertChoice, insertChoice,
    failedReplyGroup, applySharedRunEvent, applySnapshotStreamFields,
    connectSSE, handleAgentEvent, applySnapshot, hintRun: () => completedForHints,
    validateChoices, choiceSummary, indexBranchImages, renderBlock: markdownBlocks.get('seed-view')
  })`,
    context
  );
}

test('连续失败草稿只在同一运行和可见边界内合并，重试从快照和事件恢复', () => {
  const { failedReplyGroup, applySharedRunEvent, applySnapshotStreamFields } = workbench();
  const draft = { role: 'assistant', runId: 'r', modelOutcome: 'failed' };
  const messages = [draft, draft, { ...draft, runId: 'next' }, { ...draft, modelOutcome: 'complete' }];
  assert.equal(failedReplyGroup(messages, 0, -1).length, 2);
  assert.equal(failedReplyGroup(messages, 0, 0).length, 1);
  assert.equal(failedReplyGroup(messages, 3, -1), null);
  const target = { retryAttempt: null, streamText: '', streamThinking: '' };
  const turn = { runId: 'r', turnIndex: 2 };
  const streamingDraft = { ...turn, retryAttempt: 1, text: '过期草稿' };
  applySnapshotStreamFields(target, { activeRunId: 'next', streamingDraft });
  assert.equal(target.retryAttempt, null);
  assert.equal(target.streamText, '');
  applySnapshotStreamFields(target, { activeRunId: 'r', streamingDraft: { ...turn, retryAttempt: 1 } });
  const stale = { type: 'model_stream', ...turn, turnIndex: 1, event: { type: 'text_delta', delta: '旧回复' } };
  applySharedRunEvent(target, stale);
  assert.equal(target.streamText, '');
  assert.equal(target.retryAttempt, 1);
  applySharedRunEvent(target, { type: 'model_stream', ...turn, event: { type: 'usage' } });
  assert.equal(target.retryAttempt, 1);
  applySharedRunEvent(target, { type: 'model_stream', ...turn, event: { type: 'text_delta', delta: '草稿' } });
  assert.equal(target.retryAttempt, null);
  applySharedRunEvent(target, { type: 'model_retry', ...turn, turnIndex: 1, attempt: 2 });
  assert.equal(target.streamText, '草稿');
  applySharedRunEvent(target, { type: 'model_retry', ...turn, attempt: 2 });
  assert.equal(target.streamText, '');
  assert.equal(target.retryAttempt, 2);
  applySharedRunEvent(target, { type: 'run_finished', runId: 'r' });
  assert.equal(target.retryAttempt, null);
});

test('仅增强提交的顶层围栏，中文、表格、源码和外链保持可读', () => {
  const { parseMarkdown, closedFence, tableText } = workbench();
  const fence = '```mermaid\nflowchart LR\nA-->B\n```';
  assert.match(parseMarkdown(fence, true).html, /data-block="0"/);
  assert.match(parseMarkdown(fence, false).html, /<code class="language-mermaid">/);
  assert.doesNotMatch(parseMarkdown(fence.replace(/^/gm, '> '), true).html, /data-block/);
  assert.ok(closedFence('~~~seed-view\n{}\n~~~~\n'));
  assert.ok(!closedFence('~~~~seed-view\n{}\n~~~'));
  assert.ok(!closedFence('```mermaid\nA-->B'));
  const { html } = parseMarkdown(
    '**示例**\n\n| 列 |\n|---|\n| 值 |\n\n![外链](https://example.org/a.png)\n\n<script>hello()</script>',
    true
  );
  assert.match(html, /<strong>示例<\/strong>/);
  assert.match(html, /<table>/);
  assert.match(html, /href="https:\/\/example.org\/a.png"/);
  assert.doesNotMatch(html, /<script|<img/);
  assert.equal(tableText({ rows: [{ cells: [{ textContent: '=1+1' }, { textContent: 'a\nb' }] }] }), "'=1+1\ta b");
});

test('Mermaid 多行菜单保留无属性换行，混入其他标签或指令仍拒绝绘图', () => {
  const { parseMarkdown, validateDiagramSource } = workbench();
  for (const br of ['<br/>', '<br>', '<br />', '<BR/>']) {
    const source = `flowchart LR
    S["今天几人吃？"] --> P1["一人 / 二菜一汤"]
    P1 --> X1["荤 1 + 素 1 + 汤 1${br}约 6.2 万种${br}例：清蒸鲈鱼 + 番茄炒蛋 + 紫菜蛋花汤"]`;
    const { tokens, html } = parseMarkdown(`\`\`\`mermaid\n${source}\n\`\`\``, true);
    assert.match(html, /data-block="0"/);
    assert.equal(tokens[0].text, source);
    assert.doesNotThrow(() => validateDiagramSource(tokens[0].text));
  }
  for (const tag of ['<br class="wide">', '<b>加粗</b>', '<img>', '</br>']) {
    assert.throws(() => validateDiagramSource(`flowchart LR\nA["凉菜<br/>可选 22 条${tag}"]`), /标签/);
  }
  const diagram = 'flowchart LR\nA["凉菜<br/>可选 22 条"] --> B';
  for (const directive of ['click A callback', 'style A fill:red', '%%{init: {}}%%']) {
    assert.throws(() => validateDiagramSource(`${diagram}\n${directive}`), /配置、链接、样式或交互脚本/);
  }
});

test('回复只在所属运行完成时开放，历史选择不能替代提问和审批', () => {
  const { state, completedReplyIndex, isCompletedReply, canInsertChoice, validateChoices, choiceSummary, renderBlock } =
    workbench();
  const message = { role: 'assistant', id: 'reply', runId: 'r', content: [] };
  const run = { id: 'r', sessionId: 's', status: 'completed', leafMessageId: message.id };
  const snapshot = { session: { id: 's' }, runs: [run] };
  state.snapshot = snapshot;
  const completed = completedReplyIndex(snapshot);
  assert.equal(isCompletedReply(message, completed), true);
  assert.equal(isCompletedReply({ ...message, id: 'earlier' }, completed), false);
  assert.equal(isCompletedReply({ ...message, modelOutcome: 'truncated' }, completed), false);
  assert.equal(isCompletedReply({ ...message, content: [{ type: 'tool_call' }] }, completed), false);
  for (const status of ['running', 'failed', 'cancelled', 'waiting_approval']) {
    const index = completedReplyIndex({ ...snapshot, runs: [{ ...run, status }] });
    assert.equal(isCompletedReply(message, index), false);
  }
  assert.equal(isCompletedReply(message, completedReplyIndex({ session: snapshot.session })), false);
  const options = [
    { id: 'a', label: '阅读' },
    { id: 'b', label: '练习' },
  ];
  const group = { id: 'topic', mode: 'multiple', options };
  validateChoices([group]);
  assert.throws(() => validateChoices([{ ...group, options: [options[0], options[0]] }]), /重复/);
  assert.throws(() => validateChoices([{ ...group, submit: '/answer' }]), /不支持的字段/);
  for (const hidden of ['\u2060', '\u2028', '\u202e', '\u{e0061}', '\u{e0100}']) {
    const label = `学${hidden}习`;
    assert.throws(() => validateChoices([{ ...group, label }]), /文字/);
    assert.throws(() => validateChoices([{ ...group, options: [options[0], { id: 'b', label }] }]), /文字/);
  }
  assert.throws(() => renderBlock(null, '{"v":2,"kind":"choices"}'), /版本/);
  assert.throws(() => renderBlock(null, 'x'.repeat(12289)), /12 KiB/);
  assert.equal(canInsertChoice(), true);
  for (const field of ['pendingApproval', 'pendingQuestion']) {
    const pending = { runId: 'new' };
    state[field] = pending;
    assert.equal(isCompletedReply(message, completed), true);
    assert.equal(canInsertChoice(), false);
    assert.equal(choiceSummary([group], new Map([['topic', new Set(['b', 'a'])]])).join(), '阅读、练习');
    assert.equal(state[field], pending);
    state[field] = null;
  }
});

test('提交消息后须等对应运行完成，再从重连快照恢复各自的最终回复', () => {
  // 隔离 DOM 和后台请求，直接走页面的事件与快照处理函数。
  const listeners = new Map<string, (event: { data: string }) => void>();
  class EventStream {
    addEventListener(type: string, callback: (event: { data: string }) => void) {
      listeners.set(type, callback);
    }
  }
  const emit = (type: string, data: unknown) => listeners.get(type)!({ data: JSON.stringify(data) });
  const { state, connectSSE, handleAgentEvent, applySnapshot, isCompletedReply, canInsertChoice, hintRun } = workbench({
    EventSource: EventStream,
    document: { getElementById: () => ({ hidden: true }) },
    hintsToggle: { checked: true },
    completedForHints: undefined,
    renderApproval() {},
    renderRunControls() {},
    renderSteeringQueue() {},
    renderTimeline() {},
    renderTasks() {},
    renderInspector() {},
    renderContextUsage() {},
    loadWorkspace() {},
    refreshSessionSnapshot() {},
    async refreshCapabilities() {},
    report: assert.fail,
  });
  const session = { id: 's' };
  state.activeSessionId = session.id;
  connectSSE(session.id);
  emit('connected', { sessionId: session.id });
  emit('session_snapshot', { session, activeBranch: [], runs: [] });
  const foreign = {
    id: 'other-image',
    role: 'user',
    sessionId: 'other',
    content: [{ type: 'image', mimeType: 'image/png' }],
  };
  assert.throws(() => applySnapshot({ session, activeBranch: [foreign], runs: [] }), /消息与当前对话不匹配/);
  assert.throws(
    () => handleAgentEvent({ type: 'message_committed', sessionId: session.id, message: foreign }),
    /消息与当前对话不匹配/
  );
  assert.equal(state.snapshot.activeBranch.length, 0);
  const first = { role: 'assistant', id: 'a', sessionId: session.id, runId: 'r1', content: [] };
  const final = { ...first, id: 'b' };
  const failed = { ...first, id: 'c', runId: 'r2' };
  const enabled = (message: typeof first) => isCompletedReply(message, state.completedReplies);
  const finish = (runId: string, status: string) => emit('agent_event', { type: 'run_finished', runId, status });
  handleAgentEvent({ type: 'run_started', runId: 'r1' });
  handleAgentEvent({ type: 'message_committed', message: first });
  handleAgentEvent({ type: 'message_committed', message: final });
  assert.equal(enabled(final), false);
  finish('older', 'completed');
  handleAgentEvent({ type: 'run_finished', sessionId: 'other', runId: 'r1', status: 'completed' });
  assert.equal(state.streamRunId, 'r1');
  assert.equal(enabled(final), false);
  finish('r1', 'completed');
  assert.equal(enabled(first), false);
  assert.equal(enabled(final), true);
  assert.equal(hintRun(), 'r1');
  state.sse.onerror();
  const middle = { ...first, id: 'middle', runId: 'replayed' };
  emit('agent_event', { type: 'run_started', runId: middle.runId });
  emit('agent_event', { type: 'message_committed', message: middle });
  finish(middle.runId, 'completed');
  assert.equal(enabled(middle), false);
  assert.equal(enabled(final), true);
  assert.equal(hintRun(), undefined);
  emit('connected', { sessionId: session.id });
  emit('session_snapshot', {
    session,
    activeBranch: [first, final],
    runs: [{ id: 'r1', sessionId: session.id, status: 'completed', leafMessageId: final.id }],
  });
  assert.equal(enabled(final), true);
  assert.equal(hintRun(), undefined);
  handleAgentEvent({ type: 'run_started', runId: 'r2' });
  handleAgentEvent({ type: 'message_committed', message: failed });
  finish('r2', 'failed');
  assert.equal(enabled(failed), false);
  assert.equal(enabled(final), true);
  const cancelled = { ...first, id: 'd', runId: 'r3' };
  handleAgentEvent({ type: 'run_started', runId: cancelled.runId });
  handleAgentEvent({ type: 'message_committed', message: cancelled });
  finish(cancelled.runId, 'cancelled');
  assert.equal(enabled(cancelled), false);
  assert.equal(canInsertChoice(), true);

  state.completedReplies.clear();
  const pendingQuestion = { runId: 'r4', questionId: 'q' };
  applySnapshot({
    session,
    activeRunId: pendingQuestion.runId,
    pendingQuestion,
    activeBranch: [first, final, failed, cancelled],
    runs: [
      { id: 'r4', sessionId: session.id, status: 'running', leafMessageId: null },
      { id: 'r3', sessionId: session.id, status: 'cancelled', leafMessageId: cancelled.id },
      { id: 'r2', sessionId: session.id, status: 'failed', leafMessageId: failed.id },
      { id: 'r1', sessionId: session.id, status: 'completed', leafMessageId: final.id },
    ],
  });
  finish(cancelled.runId, 'completed');
  assert.equal(enabled(first), false);
  assert.equal(enabled(final), true);
  assert.equal(enabled(failed), false);
  assert.equal(enabled(cancelled), false);
  assert.equal(state.pendingQuestion, pendingQuestion);
  assert.equal(canInsertChoice(), false);
});

test('带入选择须确认追加，保护附件和设置，旧分支与重复点击不能改写草稿', () => {
  const draft = { attachments: [{ mimeType: 'image/png' }], context: '资料', schema: '{"type":"object"}' };
  const original = structuredClone(draft);
  const promptField = { value: '', focus() {} };
  const buttons = new Map<string, () => void>();
  // 只替代弹窗和输入控件，执行实际的草稿判定和追加回调。
  const { state, insertChoice } = workbench({
    draft,
    promptField,
    document: { getElementById: () => ({ close: () => buttons.clear() }) },
    createTextEl: (_tag: string, text: string) => text,
    button: (label: string, action: () => void) => buttons.set(label, action),
    sheet() {},
    setPrompt: (text: string) => {
      promptField.value = text;
    },
  });
  state.activeSessionId = 's';
  state.snapshot = { session: { id: 's' }, activeBranch: [{ id: 'leaf' }] };
  const context = { sessionId: 's', signal: new AbortController().signal };
  const text = '我想继续了解工具。';
  const insert = () => insertChoice({ isConnected: true }, context, text);
  insert();
  assert.equal(promptField.value, '');
  buttons.get('取消')!();
  assert.equal(promptField.value, '');
  promptField.value = '已有文字';
  insert();
  buttons.get('追加到草稿')!();
  insert();
  assert.equal(buttons.size, 0);
  assert.equal(promptField.value, `已有文字\n${text}`);
  assert.deepEqual(draft, original);
  promptField.value = '新草稿';
  insert();
  promptField.value = '刚刚编辑过';
  assert.throws(buttons.get('追加到草稿')!, /已更新/);
  buttons.get('取消')!();
  insert();
  state.snapshot.activeBranch = [{ id: 'other' }];
  assert.throws(buttons.get('追加到草稿')!, /已更新/);
  buttons.get('取消')!();
  insert();
  state.activeSessionId = 'other-session';
  assert.throws(buttons.get('追加到草稿')!, /已更新/);
  assert.equal(promptField.value, '刚刚编辑过');
  assert.deepEqual(draft, original);
});

test('图片别名只读取回答之前的最近用户输入和同一次运行内的受控工具', () => {
  const { indexBranchImages } = workbench();
  const image = { type: 'image', mimeType: 'image/png' };
  const ref = 'asset-1234567890abcdef';
  const tool = {
    type: 'tool_result',
    toolName: 'workspace_image',
    isError: false,
    content: [{ type: 'text', text: `seed-image:${ref}` }, image],
  };
  const input = { id: 'first', role: 'user', sessionId: 's', content: [image] };
  const reply = { role: 'assistant', sessionId: 's', runId: 'r', content: [] };
  const source = {
    role: 'tool',
    sessionId: 's',
    runId: 'r',
    id: 'result',
    content: [
      { ...tool, isError: true, content: [{ ...image }] },
      { ...tool, isError: undefined, content: [{ ...image }] },
      { ...tool, toolName: 'other', content: [{ ...image }] },
      tool,
      {
        ...tool,
        toolName: 'workspace_image_ref',
        content: [
          { type: 'text', text: 'seed-image:asset-0123456789abcdef' },
          { ...image, displayOnly: true },
        ],
      },
    ],
  };
  const index = indexBranchImages([
    input,
    { ...input, reference: { source: 'notes' }, id: 'ref', content: [] },
    { ...source, id: 'unknown', content: [{ ...tool, toolName: 'other' }] },
    { ...source, id: 'error', content: [{ ...tool, isError: true }] },
    { ...source, id: 'unconfirmed', content: [{ ...tool, isError: undefined }] },
    { ...reply, id: 'before' },
    source,
    { ...reply, id: 'after' },
    { ...source, id: 'duplicate' },
    { ...reply, id: 'ambiguous' },
    { ...input, id: 'next', content: [] },
    { ...reply, id: 'none', runId: 'new' },
    { ...input, id: 'last' },
    { ...reply, id: 'latest', runId: 'final' },
  ]);
  assert.equal(index.get('before').has(ref), false);
  assert.equal(index.get('after').get('asset-0123456789abcdef').src, '/api/host/sessions/s/messages/result/images/3');
  assert.equal(index.get('after').get(ref).src, '/api/host/sessions/s/messages/result/images/2');
  assert.equal(index.get('after').get('upload-1').src, '/api/host/sessions/s/messages/first/images/1');
  assert.equal(index.get('ambiguous').get(ref), null);
  assert.equal(index.get('none').size, 0);
  assert.equal(index.get('latest').get('upload-1').src, '/api/host/sessions/s/messages/last/images/1');
});
