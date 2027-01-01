/**
 * 主对话与侧边对话共享的核心渲染与运行时状态原语。
 * 保持纯函数与显式参数传递，避免主/侧各自复制状态机导致语义漂移。
 */

const MODE_SWITCH_PATTERN = /^\/(?:mode\s+(\S+)|(code|plan|debug|ask))(?=\s|$)/;

function parseSlashCommand(input) {
  const match = input.match(/^\/(\S+)(?:\s+([\s\S]+))?$/);
  return match ? { name: match[1].toLowerCase(), arg: match[2] } : null;
}

function isModeSwitchMessage(msg) {
  return Boolean(msg && !msg.runId && msg.content?.some((p) => p.governanceDelta?.modeSwitch));
}

function extractTextContent(blocks) {
  return (blocks || [])
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

function formatRunErrorStatus(error) {
  return error?.message ? `运行失败：${error.message}` : '运行失败';
}

function resetStreamFields(target) {
  target.streamRunId = null;
  target.streamTurnIndex = 0;
  target.retryAttempt = null;
  target.streamText = '';
  target.streamThinking = '';
  target.activeTools = [];
  target.pendingApproval = null;
  target.pendingQuestion = null;
}

/** 将快照中的运行、流草稿、待审批、待回答与失败状态归一化写入状态对象。 */
function applySnapshotStreamFields(target, snap) {
  target.streamRunId = snap.activeRunId || snap.streamingDraft?.runId || null;
  const draft = snap.streamingDraft?.runId === target.streamRunId ? snap.streamingDraft : null;
  target.streamTurnIndex = draft?.turnIndex ?? 0;
  target.retryAttempt = draft?.retryAttempt ?? null;
  target.streamText = draft?.text || '';
  target.streamThinking = draft?.thinking || '';
  target.activeTools = Array.isArray(draft?.activeTools) ? draft.activeTools.map((t) => ({ ...t })) : [];
  target.pendingApproval = snap.pendingApproval || null;
  target.pendingQuestion = snap.pendingQuestion?.runId === target.streamRunId ? snap.pendingQuestion : null;
  target.compacting = snap.activeOperation === 'compact' || Boolean(snap.compactionProgress);

  applyLatestRunError(target, snap.runs);
}

function applyLatestRunError(target, runs) {
  const latestRun = Array.isArray(runs) ? runs[0] : null;
  if (!target.streamRunId && latestRun?.status === 'failed' && latestRun.error) {
    target.lastRunError = latestRun.error;
  } else if (target.streamRunId || (latestRun && latestRun.status !== 'failed')) {
    target.lastRunError = null;
  }
}

function applyModelEvent(target, ev, hooks) {
  if (ev.runId !== target.streamRunId || ev.turnIndex !== target.streamTurnIndex) {
    return true;
  }
  if (ev.type !== 'model_stream') {
    target.streamThinking = '';
    target.streamText = '';
    target.activeTools = [];
    target.retryAttempt = ev.type === 'model_retry' ? ev.attempt : null;
    hooks.onStreamDelta?.();
    return ev.type === 'model_retry';
  }
  const inner = ev.event;
  if (inner?.type === 'usage') {
    return true;
  }
  if (inner?.type === 'thinking_delta') {
    target.streamThinking += inner.delta || '';
  } else if (inner?.type === 'text_delta') {
    target.streamText += inner.delta || '';
  } else if (!target.retryAttempt) {
    return true;
  }
  target.retryAttempt = null;
  hooks.onStreamDelta?.();
  return true;
}

function commitRunMessage(target, ev, hooks) {
  const msg = ev.message;
  hooks.validateMessage?.(msg);
  if (target.snapshot && msg && (!hooks.sessionId || msg.sessionId === hooks.sessionId)) {
    if (!target.snapshot.activeBranch.some((m) => m.id === msg.id)) {
      target.snapshot.activeBranch.push(msg);
    }
    if (target.snapshot.allMessages && !target.snapshot.allMessages.some((m) => m.id === msg.id)) {
      target.snapshot.allMessages.push(msg);
    }
    if (msg.role === 'assistant' && msg.runId === target.streamRunId) {
      target.streamThinking = '';
      target.streamText = '';
    }
  }
  hooks.onMessageCommitted?.(ev);
}

function applyRunToolEvent(target, ev, hooks) {
  if (ev.type === 'tool_started') {
    if (!target.activeTools.some((t) => t.id === ev.toolCallId)) {
      target.activeTools.push({ id: ev.toolCallId, name: ev.toolName, status: 'running' });
    }
    hooks.onToolStarted?.(ev);
    return;
  }
  const tool = target.activeTools.find((x) => x.id === ev.toolCallId);
  if (tool) {
    tool.status = 'done';
    tool.durationMs = ev.durationMs;
    tool.isError = Boolean(ev.output?.isError);
  }
  hooks.onToolFinished?.(ev);
}

function applyRunApproval(target, ev, hooks) {
  if (ev.type === 'tool_approval_requested') {
    if (ev.runId !== target.streamRunId) {
      return;
    }
    target.pendingApproval = {
      runId: ev.runId,
      toolCallId: ev.toolCallId,
      toolName: ev.toolName,
      input: ev.input,
      allowSessionAutoApprove: ev.allowSessionAutoApprove,
    };
    hooks.onApprovalChanged?.(ev);
  } else if (target.pendingApproval?.runId === ev.runId && target.pendingApproval.toolCallId === ev.toolCallId) {
    target.pendingApproval = null;
    hooks.onApprovalChanged?.(ev);
  }
}

function applyRunQuestion(target, ev, hooks) {
  if (ev.type === 'question_requested') {
    if (ev.runId === target.streamRunId && ev.pendingQuestion?.runId === ev.runId) {
      target.pendingQuestion = ev.pendingQuestion;
      hooks.onQuestionChanged?.(ev);
    }
  } else if (target.pendingQuestion?.runId === ev.runId && target.pendingQuestion.questionId === ev.questionId) {
    target.pendingQuestion = null;
    hooks.onQuestionChanged?.(ev);
  }
}

function applyRunLifecycle(target, ev, hooks) {
  switch (ev.type) {
    case 'run_started':
      resetStreamFields(target);
      target.streamRunId = ev.runId;
      target.lastRunError = null;
      if (target.snapshot) {
        target.snapshot.activeOperation = 'run';
      }
      hooks.onRunStarted?.(ev);
      return;

    case 'turn_started':
      target.streamTurnIndex = ev.turnIndex ?? 0;
      target.retryAttempt = null;
      target.streamThinking = '';
      target.streamText = '';
      target.activeTools = [];
      hooks.onTurnStarted?.(ev);
      return;
    case 'run_error':
      target.lastRunError = ev.error || { code: 'ERROR', message: '运行失败' };
      hooks.onRunError?.(ev);
      return;
    case 'run_finished':
      if (!target.streamRunId || ev.runId !== target.streamRunId) {
        return;
      }
      hooks.beforeRunFinished?.(ev);
      resetStreamFields(target);
      if (target.snapshot && target.snapshot.activeOperation === 'run') {
        target.snapshot.activeOperation = null;
      }
      hooks.onRunFinished?.(ev);
  }
}

function applyCurrentRunEvent(target, ev, hooks) {
  if (ev.runId && target.streamRunId && ev.runId !== target.streamRunId) {
    return;
  }
  if (ev.type === 'tool_started' || ev.type === 'tool_finished') {
    applyRunToolEvent(target, ev, hooks);
  } else {
    applyRunLifecycle(target, ev, hooks);
  }
}

const sharedRunHandlers = new Map([
  ['run_started', applyRunLifecycle],
  ['run_finished', applyRunLifecycle],
  ['turn_started', applyCurrentRunEvent],
  ['run_error', applyCurrentRunEvent],
  ['tool_started', applyCurrentRunEvent],
  ['tool_finished', applyCurrentRunEvent],
  ['message_committed', commitRunMessage],
  ['tool_approval_requested', applyRunApproval],
  ['tool_approval_resolved', applyRunApproval],
  ['question_requested', applyRunQuestion],
  ['question_resolved', applyRunQuestion],
]);

// false 表示调用方还需处理该事件，例如展示模型切换提示。
function applySharedRunEvent(target, ev, hooks = {}) {
  if (ev.type === 'model_stream' || ev.type === 'model_retry' || ev.type === 'model_fallback') {
    return applyModelEvent(target, ev, hooks);
  }
  const handle = sharedRunHandlers.get(ev.type);
  if (!handle) {
    return false;
  }
  handle(target, ev, hooks);
  return true;
}

/** 连续的失败草稿合并展示，不跨越压缩或侧边对话继承边界。 */
function failedReplyGroup(messages, start, boundary) {
  const first = messages[start];
  if (first.role !== 'assistant' || first.modelOutcome !== 'failed') {
    return null;
  }
  let end = start + 1;
  while (first.runId && end < messages.length && end !== boundary + 1) {
    const next = messages[end];
    if (next.runId !== first.runId || next.role !== 'assistant' || next.modelOutcome !== 'failed') {
      break;
    }
    end++;
  }
  return messages.slice(start, end);
}

function renderFailedReplies(drafts) {
  const details = document.createElement('details');
  details.className = 'thinking';
  const title = drafts.length === 1 ? '查看未完成的回复' : `查看 ${drafts.length} 次未完成的回复`;
  details.append(createTextEl('summary', title));
  for (const [index, draft] of drafts.entries()) {
    const label = drafts.length > 1 ? `第 ${index + 1} 份草稿` : '草稿';
    details.append(createTextEl('div', draft.model ? `${label} · ${draft.model}` : label, 'msg-header'));
    for (const part of draft.content) {
      if (part.type === 'text') {
        details.append(createTextEl('div', part.text, 'think-body'));
      } else if (part.type === 'thinking' && part.thinking) {
        const thinking = document.createElement('details');
        thinking.append(createTextEl('summary', '思考过程'), createTextEl('div', part.thinking, 'think-body'));
        details.append(thinking);
      } else if (part.type === 'tool_call') {
        details.append(createTextEl('div', `未执行 · ${part.name}`, 'think-body'));
        details.append(createTextEl('pre', JSON.stringify(part.input, null, 2), 'code'));
      }
    }
    const text = extractTextContent(draft.content);
    if (text) {
      details.append(copyTextButton('复制草稿', text));
    }
  }
  return details;
}

function timelineMessageActions(msg, { canChangeBranch, canOpenSide, leafId }) {
  const canResume = canChangeBranch && msg.id !== leafId;
  if (msg.branchSummary) {
    return { resume: canResume };
  }
  const resume = canResume && msg.role === 'assistant';
  const hasToolCall = (resume || canOpenSide) && (msg.content || []).some((part) => part.type === 'tool_call');
  return {
    regenerate: canChangeBranch && msg.role === 'user' && !msg.reference,
    resume: resume && !hasToolCall,
    side: canOpenSide && !hasToolCall,
  };
}

function appendTimelineActions(box, msg, context) {
  const { regenerate, resume, side } = timelineMessageActions(msg, context);
  const text = extractTextContent(msg.content);
  const actions = createTextEl('div', '', 'msg-actions');
  if (text) {
    actions.append(copyTextButton('复制', text));
  }
  if (regenerate) {
    actions.append(button('重新生成', () => context.regenerate(msg.id), 'rotate-ccw'));
  }
  if (resume) {
    actions.append(button('从这里继续', () => context.resume(msg.id), 'git-branch'));
  }
  if (side) {
    actions.append(
      button(
        '开侧边',
        () =>
          openSideConversation({
            sourceSessionId: state.activeSessionId,
            leafMessageId: msg.id,
            reuseExisting: false,
          }),
        'panel-right'
      )
    );
  }
  if (actions.childElementCount) {
    box.append(actions);
  }
}

function appendTimelineError(el, title, message) {
  const banner = createTextEl('div', '', 'run-error-banner');
  banner.appendChild(createTextEl('div', title, 'run-error-title'));
  banner.appendChild(createTextEl('div', message, 'run-error-msg'));
  el.appendChild(banner);
}

function appendToolCallBlock(box, block) {
  if (block.name === 'question' && typeof block.input?.question === 'string') {
    box.append(createTextEl('div', block.input.question, 'msg-text'));
    return;
  }
  const tb = document.createElement('details');
  tb.className = 'tool-block';
  const tbHead = createTextEl('summary', '', 'tool-block-head');
  tbHead.append(createTextEl('span', `调用工具 · ${block.name}`));
  tb.append(tbHead, createTextEl('pre', JSON.stringify(block.input, null, 2), 'code'));
  box.append(tb);
}

function appendToolResultBlock(box, block, pictures, gallery) {
  const textParts = extractTextContent(block.content);
  if (block.toolName === 'question' && !block.isError) {
    box.append(createTextEl('div', textParts, 'msg-text'));
    return;
  }
  const tb = document.createElement('details');
  tb.className = 'tool-block';
  const tbHead = createTextEl('summary', '', 'tool-block-head');
  tbHead.append(
    createTextEl('span', block.toolName),
    createTextEl('span', block.isError ? '失败' : '成功', block.isError ? 'state-err' : 'state-ok')
  );
  tb.append(tbHead);
  if (textParts) {
    tb.append(createTextEl('pre', textParts, 'code'));
  }
  for (const part of block.content || []) {
    if (pictures.has(part)) {
      tb.append(imageView(pictures.get(part), gallery));
    }
  }
  for (const [, artifactId] of textParts.matchAll(/artifact=([a-f0-9]{64}\.txt)/g)) {
    tb.append(
      button('读取完整输出', () => showOutput('/api/host/artifacts/' + artifactId, block.toolName), 'file-text')
    );
  }
  box.append(tb);
}

function appendMessageText(box, msg, block, contentIndex, budget, options) {
  const body = createTextEl('div', '', 'msg-text');
  if (msg.role === 'assistant') {
    renderMarkdown(body, block.text, {
      phase: options.phase || 'summary',
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.phase === 'assistant'
        ? {
            message: msg,
            contentIndex,
            budget,
            completed: options.completed,
            signal: options.signal,
          }
        : {}),
      aliases: options.imageAliases?.get(msg.id),
    });
  } else {
    body.textContent = block.text;
  }
  box.append(body);
}

/** 统一渲染消息内容块（思考、图片、Markdown 文本、工具调用与结果、artifact 链接）。 */
function renderMessageBlocks(box, msg, options = {}) {
  const pictures = messagePictures(msg);
  const gallery = Array.from(pictures.values());
  const budget = { diagrams: 0 };

  for (const [contentIndex, block] of (msg.content || []).entries()) {
    if (block.type === 'thinking' && block.thinking) {
      const det = document.createElement('details');
      det.className = 'thinking';
      det.append(createTextEl('summary', '思考过程'), createTextEl('div', block.thinking, 'think-body'));
      box.append(det);
    } else if (block.type === 'image') {
      box.append(imageView(pictures.get(block), gallery));
    } else if (block.type === 'text') {
      appendMessageText(box, msg, block, contentIndex, budget, options);
    } else if (block.type === 'tool_call') {
      appendToolCallBlock(box, block);
    } else if (block.type === 'tool_result') {
      appendToolResultBlock(box, block, pictures, gallery);
    }
  }
}

/** 统一渲染审批卡片，主对话与侧边对话共用相同的安全提示、工作区展示和按钮契约。 */
function renderApprovalCard(container, approval, { titlePrefix = '需要审批', workspaceFallback = '', onSubmit }) {
  container.replaceChildren();
  if (!approval) {
    return;
  }
  const box = document.createElement('div');
  box.className = 'approval-box';
  box.append(createTextEl('strong', `${titlePrefix} · ${approval.toolName}`));
  if (approval.toolName === 'workspace_image') {
    box.append(createTextEl('span', '允许后会读取这张图片，图片内容可能发送至模型服务并保留在对话历史中。'));
  } else if (approval.toolName === 'workspace_image_ref') {
    box.append(createTextEl('span', '允许后会读取并保存图片供对话展示，模型只收到图片引用。'));
  }
  const workspace = ['workspace_image', 'workspace_image_ref'].includes(approval.toolName)
    ? approval.input?.workspace
    : workspaceFallback;
  if (workspace) {
    box.append(createTextEl('span', workspace, 'muted mono'));
  }
  box.append(createTextEl('pre', JSON.stringify(approval.input, null, 2), 'code'));

  const fb = document.createElement('input');
  fb.placeholder = '可选：拒绝时的纠偏反馈意见';

  const actions = document.createElement('div');
  actions.className = 'row';
  actions.style.flexWrap = 'wrap';

  const btnOnce = createTextEl('button', '允许本次', 'primary sm');
  btnOnce.onclick = () => onSubmit(approval, 'approve_once', '');

  const btnSess = createTextEl('button', '本会话放行', 'sm');
  btnSess.onclick = () => onSubmit(approval, 'approve_session', '');

  const btnDeny = createTextEl('button', '拒绝', 'danger sm');
  btnDeny.onclick = () => onSubmit(approval, 'deny', fb.value.trim());

  actions.append(btnOnce);
  if (approval.allowSessionAutoApprove !== false) {
    actions.append(btnSess);
  }
  actions.append(btnDeny);

  box.append(fb, actions);
  container.append(box);
}

/** 统一提交工具审批决定并校验会话切换与当前待审批匹配。 */
async function submitToolApproval({ target, approval, decision, feedback, onCleared, errorPrefix }) {
  const version = target.selectionVersion;
  const isCurrent = () =>
    version === target.selectionVersion &&
    target.pendingApproval?.runId === approval.runId &&
    target.pendingApproval.toolCallId === approval.toolCallId;
  try {
    await post('/api/host/runs/' + encodeURIComponent(approval.runId) + '/approve', {
      toolCallId: approval.toolCallId,
      decision,
      ...(feedback ? { feedback } : {}),
    });
    if (isCurrent()) {
      target.sessionUpdateVersion++;
      target.pendingApproval = null;
      onCleared();
    }
  } catch (err) {
    if (isCurrent()) {
      setStatus(`${errorPrefix}: ${err.message}`);
    }
  }
}

function updateLiveTools(toolsRowEl, activeTools) {
  const tools = activeTools.filter((tool) => tool.name !== 'question' || tool.isError);
  let index = 0;
  for (const t of tools) {
    const stateText =
      t.status === 'running'
        ? '执行中...'
        : `${t.isError ? '失败' : '完成'}${t.durationMs != null ? ' ' + t.durationMs + 'ms' : ''}`;
    const label = `${t.name} · ${stateText}`;
    const item = toolsRowEl.children[index++];
    if (!item) {
      toolsRowEl.append(createTextEl('span', label, 'tool-live-item'));
    } else if (item.textContent !== label) {
      item.textContent = label;
    }
  }
  while (toolsRowEl.children.length > index) {
    toolsRowEl.lastElementChild.remove();
  }
  toolsRowEl.style.display = tools.length ? 'flex' : 'none';
}

function createStreamingDraft(draftId, timelineEl) {
  const draftEl = document.createElement('div');
  draftEl.id = draftId;
  draftEl.className = 'msg assistant';

  const head = document.createElement('div');
  head.className = 'msg-header';
  const status = createTextEl('span', '', 'msg-author');
  status.setAttribute('role', 'status');
  head.append(status);
  draftEl.append(head);

  const det = document.createElement('details');
  det.className = 'thinking';
  det.open = true;
  det.style.display = 'none';
  det.append(createTextEl('summary', '思考过程（生成中...）'), createTextEl('div', '', 'think-body'));
  draftEl.append(det);

  const toolsRow = document.createElement('div');
  toolsRow.className = 'tool-live-row';
  toolsRow.style.display = 'none';
  draftEl.append(toolsRow);

  const textWrap = document.createElement('div');
  textWrap.className = 'msg-text';
  textWrap.append(document.createElement('div'), createTextEl('span', '▍', 'cursor-blink'));
  draftEl.append(textWrap);

  timelineEl.append(draftEl);
  return draftEl;
}

function updateDraftText(textBodyEl, text, useRaf) {
  if (useRaf && typeof renderMarkdownDraft === 'function') {
    renderMarkdownDraft(textBodyEl, text);
  } else if (text) {
    renderMarkdown(textBodyEl, text, { phase: 'draft' });
  } else {
    textBodyEl.textContent = '';
  }
}

/** 统一渲染流式草稿（思考、工具活动、草稿文本与贴底滚动），支持主对话与侧边栏各自独立容器。 */
function renderStreamingDraftCard({
  scroller,
  timelineEl,
  draftId,
  target,
  waitingText = '',
  forceStick,
  useRaf = false,
}) {
  const stickBottom = forceStick ?? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90;
  let draftEl = document.getElementById(draftId);

  if (!target.streamRunId) {
    draftEl?.remove();
    if (stickBottom) {
      scroller.scrollTop = scroller.scrollHeight;
    }
    return;
  }

  const hasContent = Boolean(target.streamThinking || target.streamText || target.activeTools.length > 0);
  draftEl ??= createStreamingDraft(draftId, timelineEl);

  const roleEl = draftEl.querySelector('.msg-author');
  const detEl = draftEl.querySelector('details.thinking');
  const thinkBodyEl = detEl.querySelector('.think-body');
  const toolsRowEl = draftEl.querySelector('.tool-live-row');
  const textBodyEl = draftEl.querySelector('.msg-text > div');
  const caretEl = draftEl.querySelector('.cursor-blink');

  updateDraftHeader(roleEl, target, hasContent, waitingText);

  if (target.streamThinking) {
    detEl.style.display = 'block';
    thinkBodyEl.textContent = target.streamThinking;
  } else {
    detEl.style.display = 'none';
    thinkBodyEl.textContent = '';
  }

  updateLiveTools(toolsRowEl, target.activeTools);
  updateDraftText(textBodyEl, target.streamText, useRaf);
  caretEl.style.display = target.streamText || !hasContent ? 'inline-block' : 'none';

  if (stickBottom) {
    scroller.scrollTop = scroller.scrollHeight;
  }
}

function updateDraftHeader(roleEl, target, hasContent, waitingText) {
  const progress = target.retryAttempt ? `第 ${target.retryAttempt} 次重试中` : hasContent ? '输出中' : '思考中';
  const label = `Seed · 第 ${target.streamTurnIndex + 1} 轮 · ${waitingText || progress}`;
  if (roleEl.textContent !== label) {
    roleEl.textContent = label;
  }
}

/** 统一校验与读取本地图片附件，供主/侧输入框共享。 */
async function readValidatedImageFiles(files, existingAttachments) {
  let total = existingAttachments.reduce((sum, img) => sum + (img.size || 0), 0);
  const added = [];
  for (const file of files) {
    if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
      throw new Error('仅支持 PNG、JPEG、WebP 和 GIF。');
    }
    if (
      !file.size ||
      file.size > 10 * 1024 ** 2 ||
      total + file.size > 32 * 1024 ** 2 ||
      existingAttachments.length + added.length >= 10
    ) {
      throw new Error('单张图片不超过 10 MiB，总大小不超过 32 MiB，最多 10 张。');
    }
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
    const preview = new Image();
    preview.src = dataUrl;
    await preview.decode();
    if (
      preview.naturalWidth * preview.naturalHeight > 24000000 ||
      Math.max(preview.naturalWidth, preview.naturalHeight) > 16384
    ) {
      throw new Error('图片不能超过 2400 万像素，单边最多 16384 像素。');
    }
    added.push({ mimeType: file.type, data: dataUrl.split(',')[1], size: file.size });
    total += file.size;
  }
  return added;
}
