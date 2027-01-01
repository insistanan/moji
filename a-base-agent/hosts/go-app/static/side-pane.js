const SIDE_MAX_DEPTH = 2;
const DRAG_SESSION_MIME = 'application/x-seed-session';

const sideState = {
  open: false,
  sessionId: null,
  snapshot: null,
  capabilities: null,
  sse: null,
  selectionVersion: 0,
  sessionUpdateVersion: 0,
  streamRunId: null,
  streamTurnIndex: 0,
  streamText: '',
  streamThinking: '',
  activeTools: [],
  pendingApproval: null,
  pendingQuestion: null,
  lastRunError: null,
  compacting: false,
  sending: new Set(),
  drafts: new Map(),
  showInherited: branchPrefs.sideShowInherited,
};

function sideDraftFor(id) {
  if (!id) {
    return { text: '', attachments: [] };
  }
  if (!sideState.drafts.has(id)) {
    sideState.drafts.set(id, { text: '', attachments: [] });
  }
  return sideState.drafts.get(id);
}

function familyRootIdOf(session) {
  return session?.side?.rootSessionId || session?.subagent?.rootSessionId || session?.id || null;
}

function getFamilySessions(rootId) {
  if (!rootId) {
    return [];
  }
  const members = state.sessions.filter((s) => !s.subagent && (s.id === rootId || s.side?.rootSessionId === rootId));
  return orderFamilySessions(rootId, members);
}

function orderFamilySessions(rootId, members) {
  const byParent = new Map();
  let root = null;
  for (const s of members) {
    if (s.id === rootId) {
      root = s;
    } else {
      const pid = s.side?.parentSessionId || rootId;
      if (!byParent.has(pid)) {
        byParent.set(pid, []);
      }
      byParent.get(pid).push(s);
    }
  }
  for (const list of byParent.values()) {
    list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }
  const ordered = [];
  const visited = new Set();
  const visit = (node) => {
    if (!node) {
      return;
    }
    visited.add(node.id);
    ordered.push(node);
    for (const child of byParent.get(node.id) || []) {
      visit(child);
    }
  };
  visit(root);
  for (const s of members) {
    if (!visited.has(s.id)) {
      ordered.push(s);
    }
  }
  return ordered;
}

function currentFamilyRootId() {
  const active = state.snapshot?.session || state.sessions.find((s) => s.id === state.activeSessionId);
  return familyRootIdOf(active);
}

function applySidePaneWidth(px) {
  const clamped = Math.max(300, Math.min(Math.round(window.innerWidth * 0.72), Math.round(px)));
  document.body.style.setProperty('--side-width', `${clamped}px`);
}

function syncSideInheritedPreference() {
  sideState.showInherited = branchPrefs.sideShowInherited;
  if (sideState.open && sideState.snapshot) {
    renderSideTimeline();
  }
}

function updateMainSideControls() {
  const family = getFamilySessions(currentFamilyRootId());
  const sideCount = family.filter((s) => Boolean(s.side)).length;
  const badge = $('sideToggleCount');
  if (badge) {
    badge.textContent = sideCount ? String(sideCount) : '';
    badge.hidden = !sideCount;
  }
  const toggleBtn = $('btnToggleSide');
  if (toggleBtn) {
    toggleBtn.classList.toggle('active', sideState.open);
    toggleBtn.disabled = !state.activeSessionId || Boolean(state.snapshot?.session?.subagent);
  }
  const activeDepth = state.snapshot?.session?.side?.depth ?? 0;
  const levelPill = $('mainLevelBadge');
  if (levelPill) {
    levelPill.textContent = activeDepth > 0 ? `侧边 L${activeDepth}` : '';
    levelPill.hidden = activeDepth === 0;
  }
}

function setSidePaneOpen(open) {
  sideState.open = Boolean(open);
  document.body.classList.toggle('side-open', sideState.open);
  $('sidePane').hidden = !sideState.open;
  $('sideResizer').hidden = !sideState.open;
  if (sideState.open && small.matches) {
    nav(false);
    panel(false);
  }
  updateMainSideControls();
}

function closeSidePane() {
  setSidePaneOpen(false);
}

function disconnectSidePane() {
  sideState.selectionVersion++;
  sideState.sessionId = null;
  sideState.snapshot = null;
  sideState.capabilities = null;
  sideState.sse?.close();
  sideState.sse = null;
  resetStreamFields(sideState);
  sideState.lastRunError = null;
  sideState.compacting = false;
  closeSidePane();
}

function syncSidePaneForMainSession(mainSession) {
  updateMainSideControls();
  if (!mainSession) {
    disconnectSidePane();
    return;
  }
  const rootId = familyRootIdOf(mainSession);
  if (sideState.sessionId) {
    const currentSide = state.sessions.find((s) => s.id === sideState.sessionId);
    if (!currentSide || familyRootIdOf(currentSide) !== rootId) {
      disconnectSidePane();
      return;
    }
    if (sideState.sessionId === mainSession.id) {
      const other = getFamilySessions(rootId).find((s) => s.id !== mainSession.id);
      if (other) {
        void selectSideSession(other.id);
      } else {
        disconnectSidePane();
      }
      return;
    }
    renderSideTabs();
  }
}

function sideSourceSession(id) {
  return (
    (id === state.activeSessionId && state.snapshot?.session) ||
    (id === sideState.sessionId && sideState.snapshot?.session) ||
    state.sessions.find((session) => session.id === id)
  );
}

function reusableSideSession(rootId) {
  const current = state.sessions.find((s) => s.id === sideState.sessionId);
  if (current && familyRootIdOf(current) === rootId) {
    return current;
  }
  return getFamilySessions(rootId).findLast((s) => s.id !== state.activeSessionId && s.side);
}

async function forkSideSession(sourceSessionId, sourceSession, leafMessageId, initialPrompt) {
  const wsId = spaceOf(sourceSession) || state.directory?.selected;
  const payload = { kind: 'side' };
  if (leafMessageId !== undefined) {
    payload.leafMessageId = leafMessageId;
  }
  if (initialPrompt) {
    payload.title = Array.from(initialPrompt.replace(/\s+/g, ' ')).slice(0, 28).join('');
  }
  const forked = await post(sessionPath(sourceSessionId) + '/fork', payload);
  const newSession = forked.session;
  if (wsId && state.directory?.bindings) {
    state.directory.bindings[newSession.id] = wsId;
  }
  state.sessions = [newSession, ...state.sessions.filter((s) => s.id !== newSession.id)];
  renderSessions();
  return newSession;
}

async function showSideSession(id, initialPrompt, mainVersion) {
  setSidePaneOpen(true);
  if (id === sideState.sessionId && sideState.snapshot) {
    renderSideTabs();
  } else {
    const selected = await selectSideSession(id);
    if (!selected || selected !== sideState.selectionVersion) {
      return;
    }
  }
  if (!sideState.open || state.selectionVersion !== mainVersion || sideState.sessionId !== id) {
    return;
  }
  if (!initialPrompt) {
    $('sidePromptInput').focus();
    return;
  }
  const draft = sideDraftFor(id);
  if ($('sidePromptInput').value === initialPrompt && !draft.attachments.length && !sideState.streamRunId) {
    await sendSideMessage();
  }
}

async function openSideConversation({
  sourceSessionId = state.activeSessionId,
  leafMessageId,
  initialPrompt = '',
  reuseExisting = false,
} = {}) {
  if (!sourceSessionId) {
    return;
  }
  const sourceSession = sideSourceSession(sourceSessionId);
  if (sourceSession?.subagent) {
    setStatus('子代理会话不支持开启侧边对话');
    return;
  }
  const mainVersion = state.selectionVersion;
  if (reuseExisting && !initialPrompt && leafMessageId === undefined) {
    const existing = reusableSideSession(familyRootIdOf(sourceSession));
    if (existing) {
      return showSideSession(existing.id, '', mainVersion);
    }
  }

  const currentDepth = sourceSession?.side?.depth ?? 0;
  if (currentDepth >= SIDE_MAX_DEPTH) {
    setStatus(`侧边对话最多支持 ${SIDE_MAX_DEPTH + 1} 层（最多连续切 ${SIDE_MAX_DEPTH} 次）`);
    return;
  }
  const sideVersion = sideState.selectionVersion;
  const wasOpen = sideState.open;
  const session = await forkSideSession(sourceSessionId, sourceSession, leafMessageId, initialPrompt);
  if (initialPrompt) {
    sideDraftFor(session.id).text = initialPrompt;
  }
  if (
    mainVersion !== state.selectionVersion ||
    sideVersion !== sideState.selectionVersion ||
    (wasOpen && !sideState.open)
  ) {
    return;
  }
  await showSideSession(session.id, initialPrompt, mainVersion);
}

async function openSideFromMain(arg) {
  const promptText = (arg || '').trim();
  await openSideConversation({
    sourceSessionId: state.activeSessionId,
    initialPrompt: promptText,
    reuseExisting: !promptText,
  });
}

async function promoteSessionToMain(targetSessionId) {
  if (!targetSessionId || targetSessionId === state.activeSessionId) {
    return;
  }
  const prevMainId = state.activeSessionId;
  const keepSideOpen = sideState.open || Boolean(prevMainId);
  await selectSession(targetSessionId);
  if (keepSideOpen && prevMainId && prevMainId !== targetSessionId) {
    if (state.sessions.some((s) => s.id === prevMainId)) {
      setSidePaneOpen(true);
      await selectSideSession(prevMainId);
    }
  }
  updateMainSideControls();
  renderInspector();
  setStatus('已切换中间主对话');
}

async function selectSideSession(id) {
  const version = ++sideState.selectionVersion;
  if (sideState.sessionId) {
    sideDraftFor(sideState.sessionId).text = $('sidePromptInput').value;
  }
  sideState.sse?.close();
  sideState.sse = null;
  sideState.sessionId = id;
  sideState.snapshot = null;
  sideState.capabilities = null;
  sideState.sessionUpdateVersion++;
  resetStreamFields(sideState);
  sideState.lastRunError = null;
  sideState.compacting = false;

  const d = sideDraftFor(id);
  $('sidePromptInput').value = d.text || '';
  renderSideAttachments();
  renderSideTabs();
  renderSideHeader();
  renderSideTimeline();
  renderSideControls();

  let snap;
  try {
    snap = await api(sessionPath(id));
    if (snap?.session?.id !== id) {
      throw new Error('未能加载所选侧边对话，请重新打开。');
    }
  } catch (error) {
    if (version === sideState.selectionVersion) {
      setStatus(error.message || '加载侧边对话失败');
    }
    return;
  }
  if (version !== sideState.selectionVersion) {
    return;
  }
  applySideSnapshot(snap);
  $('sideTimelineScroll').scrollTop = $('sideTimelineScroll').scrollHeight;
  connectSideSSE(id);
  return version;
}

function connectSideSSE(id) {
  sideState.sse?.close();
  const es = new EventSource(sessionPath(id) + '/events');
  sideState.sse = es;
  es.addEventListener('connected', () => {
    if (sideState.sse === es && $('sideRunBadge').textContent === '重连中…') {
      renderSideControls();
    }
  });
  es.addEventListener('session_snapshot', (ev) => {
    if (sideState.sse === es) {
      try {
        applySideSnapshot(JSON.parse(ev.data));
      } catch (error) {
        console.error('处理侧边会话快照失败', error);
      }
    }
  });
  es.addEventListener('agent_event', (ev) => {
    if (sideState.sse === es) {
      try {
        handleSideAgentEvent(JSON.parse(ev.data));
      } catch (error) {
        console.error('处理侧边会话事件失败', error);
      }
    }
  });
  es.onerror = () => {
    if (sideState.sse === es) {
      $('sideRunBadge').textContent = '重连中…';
      $('sideRunBadge').hidden = false;
    }
  };
}

function applySideSnapshot(snap) {
  if (!snap || snap.session?.id !== sideState.sessionId) {
    return;
  }
  sideState.sessionUpdateVersion++;
  sideState.snapshot = snap;
  applySnapshotStreamFields(sideState, snap);
  if (Array.isArray(snap.sessions)) {
    state.sessions = snap.sessions;
    renderSessions();
  }
  renderSideTabs();
  renderSideHeader();
  renderSideTimeline();
  renderSideApproval();
  renderSideQuestion();
  renderSideControls();
  updateMainSideControls();
  void refreshSideCapabilities();
}

async function refreshSideSnapshot() {
  const id = sideState.sessionId;
  const version = sideState.selectionVersion;
  if (!id) {
    return;
  }
  const updateVersion = ++sideState.sessionUpdateVersion;
  try {
    const snap = await api(sessionPath(id));
    if (version === sideState.selectionVersion && updateVersion === sideState.sessionUpdateVersion) {
      applySideSnapshot(snap);
    }
  } catch (error) {
    console.warn('刷新侧边快照失败', error);
  }
}

async function refreshSideCapabilities() {
  const id = sideState.sessionId;
  const version = sideState.selectionVersion;
  if (!id) {
    return;
  }
  try {
    const caps = await api(sessionPath(id) + '/capabilities');
    if (version === sideState.selectionVersion && id === sideState.sessionId) {
      sideState.capabilities = caps;
      renderSideHeader();
    }
  } catch {
    // 忽略瞬态能力查询错误
  }
}

function handleSideAgentEvent(ev) {
  if (ev.type === 'session_created' || ev.type === 'session_updated') {
    if (ev.session?.id === sideState.sessionId && sideState.snapshot) {
      sideState.snapshot.session = ev.session;
      renderSideHeader();
      renderSideTabs();
    }
    return;
  }
  if (ev.type === 'session_deleted') {
    removeSideSession(ev.sessionId);
    return;
  }
  if (ev.sessionId && ev.sessionId !== sideState.sessionId) {
    return;
  }
  sideState.sessionUpdateVersion++;

  const handled = applySharedRunEvent(sideState, ev, {
    sessionId: sideState.sessionId,
    onRunStarted: () => {
      renderSideApproval();
      renderSideQuestion();
      renderSideControls();
      renderSideTimeline();
    },
    onTurnStarted: () => renderSideStreamingDraft(),
    onStreamDelta: () => renderSideStreamingDraft(),
    onMessageCommitted: () => renderSideTimeline(),
    onToolStarted: () => renderSideStreamingDraft(),
    onToolFinished: () => {
      renderSideStreamingDraft();
      if (ev.toolName !== 'question') {
        void loadWorkspace();
      }
    },
    onApprovalChanged: () => {
      renderSideApproval();
      renderSideControls();
      renderSideStreamingDraft();
    },
    onQuestionChanged: () => {
      renderSideQuestion();
      renderSideControls();
      renderSideStreamingDraft();
    },
    onRunError: () => renderSideTimeline(),
    onRunFinished: () => {
      renderSideApproval();
      renderSideQuestion();
      renderSideControls();
      void refreshSideSnapshot();
    },
  });
  if (handled) {
    return;
  }

  switch (ev.type) {
    case 'branch_switched':
      void refreshSideSnapshot();
      break;
    case 'compaction_started':
      sideState.compacting = true;
      renderSideControls();
      break;
    case 'compaction_finished':
    case 'compaction_failed':
      sideState.compacting = false;
      void refreshSideSnapshot();
      break;
    case 'mode_switched':
      void refreshSideCapabilities();
      break;
  }
}

function removeSideSession(sessionId) {
  sideState.drafts.delete(sessionId);
  if (sessionId === sideState.sessionId) {
    const fallback = getFamilySessions(currentFamilyRootId()).find(
      (s) => s.id !== state.activeSessionId && s.id !== sessionId
    );
    if (fallback) {
      void selectSideSession(fallback.id);
    } else {
      disconnectSidePane();
    }
  }
}

function attachSessionDrag(el, sessionIdOrGetter) {
  const resolveId = typeof sessionIdOrGetter === 'function' ? sessionIdOrGetter : () => sessionIdOrGetter;
  if (typeof sessionIdOrGetter !== 'function') {
    el.draggable = true;
  }
  el.addEventListener('dragstart', (e) => {
    const id = resolveId();
    if (!id) {
      e.preventDefault();
      return;
    }
    e.dataTransfer.setData(DRAG_SESSION_MIME, id);
    e.dataTransfer.effectAllowed = 'move';
  });
  el.addEventListener('dragend', () => {
    document.body.classList.remove('drop-main-active');
  });
}

function renderSideTabs() {
  const bar = $('sideTabs');
  bar.replaceChildren();
  const family = getFamilySessions(currentFamilyRootId());
  for (const s of family) {
    const isMain = s.id === state.activeSessionId;
    const isCurrentSide = s.id === sideState.sessionId;
    const depth = s.side?.depth ?? 0;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'side-tab' + (isCurrentSide ? ' active' : '') + (isMain ? ' in-main' : '');
    chip.title = `${s.title || s.id}${isMain ? '（当前在中间主对话）' : '（点击切换，拖拽到中间设为主对话）'}`;
    chip.append(
      createTextEl('span', depth === 0 ? '主' : `L${depth}`, 'side-level-tag'),
      createTextEl('span', s.title || s.id, 'truncate')
    );
    if (!isMain) {
      attachSessionDrag(chip, s.id);
      chip.onclick = () => {
        if (s.id !== sideState.sessionId) {
          void selectSideSession(s.id);
        }
      };
    } else {
      chip.disabled = true;
    }
    bar.append(chip);
  }
  const activeDepth = state.snapshot?.session?.side?.depth ?? 0;
  const addBtn = button(
    '',
    () => openSideConversation({ sourceSessionId: state.activeSessionId, reuseExisting: false }),
    'plus',
    true
  );
  addBtn.title = activeDepth >= SIDE_MAX_DEPTH ? '当前主对话已达三层侧边上限' : '从当前主对话新开侧边对话';
  addBtn.disabled = activeDepth >= SIDE_MAX_DEPTH || Boolean(state.snapshot?.session?.subagent);
  bar.append(addBtn);
}

function renderSideHeader() {
  const session = sideState.snapshot?.session || state.sessions.find((s) => s.id === sideState.sessionId);
  const depth = session?.side?.depth ?? 0;
  const modeName = sideState.capabilities?.activeModeId ? ` · ${sideState.capabilities.activeModeId}` : '';
  $('sideTitle').textContent = session ? `${session.title || session.id}` : '侧边对话';
  $('sideDepthBadge').textContent = (depth > 0 ? `L${depth}` : '主会话') + modeName;

  const canNest = Boolean(session) && depth < SIDE_MAX_DEPTH;
  $('btnSideNest').disabled = !canNest;
  $('btnSideNest').title = canNest ? '从此侧边对话再开下一层侧边（/side）' : '已达最多三层侧边上限';
  $('btnSidePromote').disabled = !sideState.sessionId || sideState.sessionId === state.activeSessionId;
  $('btnSideTree').disabled = !sideState.snapshot;
  $('btnSideDelete').disabled = !sideState.sessionId || Boolean(sideState.streamRunId);

  const head = $('sideDragHandle');
  if (head) {
    head.draggable = Boolean(sideState.sessionId && sideState.sessionId !== state.activeSessionId);
    head.dataset.dragSessionId = sideState.sessionId || '';
  }
}

function appendInheritanceToggle(el, boundaryIdx) {
  const banner = createTextEl('div', '', 'side-boundary-bar');
  const toggle = createTextEl(
    'button',
    `${sideState.showInherited ? '收起' : '展开'}继承的父对话上下文（${boundaryIdx + 1} 条）`,
    'ghost sm'
  );
  toggle.type = 'button';
  toggle.onclick = () => {
    sideState.showInherited = !sideState.showInherited;
    renderSideTimeline();
  };
  banner.append(toggle);
  el.append(banner);
}

function appendSideMessageHeader(box, msg, isInherited) {
  const authorLabel = msg.reference
    ? `参考资料 · ${msg.reference.source}`
    : msg.role === 'assistant'
      ? msg.model
        ? `Seed · ${msg.model}`
        : 'Seed'
      : msg.role === 'tool'
        ? '工具返回'
        : isInherited
          ? '我'
          : '';
  if (authorLabel) {
    const head = createTextEl('div', '', 'msg-header');
    head.append(createTextEl('span', authorLabel, 'msg-author'));
    if (isInherited) {
      head.append(createTextEl('span', '继承', 'compacted-pill'));
    }
    box.append(head);
  }
}

async function resumeSideBranch(messageId) {
  await post(sessionPath(sideState.sessionId) + '/branch', { leafMessageId: messageId });
  await refreshSideSnapshot();
}

function appendSideMessages(el, branch, startIdx, boundaryIdx) {
  const actions = {
    leafId: branch.at(-1)?.id,
    canChangeBranch: !sideState.streamRunId && !sideState.compacting,
    canOpenSide: false,
    regenerate: sendSideMessage,
    resume: resumeSideBranch,
  };
  const imageAliases = indexBranchImages(branch);
  for (let i = startIdx; i < branch.length; i++) {
    const msg = branch[i];
    const isInherited = boundaryIdx >= 0 && i <= boundaryIdx;
    const box = document.createElement('div');
    box.dataset.message = msg.id;

    const drafts = failedReplyGroup(branch, i, boundaryIdx);
    if (drafts) {
      i += drafts.length - 1;
      box.className = 'msg assistant' + (isInherited ? ' inherited' : '');
      box.append(renderFailedReplies(drafts));
      el.append(box);
      continue;
    }

    if (msg.branchSummary) {
      box.className = 'msg branch-summary' + (isInherited ? ' inherited' : '');
      box.append(buildBranchSummaryCard(msg, false));
      el.append(box);
      continue;
    }

    box.className = 'msg ' + (msg.reference ? 'reference' : msg.role) + (isInherited ? ' inherited' : '');
    appendSideMessageHeader(box, msg, isInherited);
    renderMessageBlocks(box, msg, { phase: 'summary', imageAliases });
    appendTimelineActions(box, msg, actions);
    el.append(box);
  }
}

function renderSideTimeline() {
  const el = $('sideTimeline');
  el.replaceChildren();
  const snap = sideState.snapshot;
  if (!snap) {
    el.append(createTextEl('div', '正在加载侧边对话…', 'muted side-empty'));
    return;
  }

  const branch = (snap.activeBranch || []).filter((m) => !isModeSwitchMessage(m));
  const boundaryId = snap.session?.side?.forkBoundaryMessageId || null;
  const boundaryIdx = boundaryId ? branch.findIndex((m) => m.id === boundaryId) : -1;

  if (boundaryIdx >= 0) {
    appendInheritanceToggle(el, boundaryIdx);
  }

  const startIdx = boundaryIdx >= 0 && !sideState.showInherited ? boundaryIdx + 1 : 0;
  if (startIdx >= branch.length && !sideState.streamRunId && !sideState.lastRunError) {
    el.append(
      createTextEl(
        'div',
        '已继承当前分支上下文与全部工具能力。直接提问，或输入 /tree 切换分支、/side 继续下钻。',
        'muted side-empty'
      )
    );
  }

  appendSideMessages(el, branch, startIdx, boundaryIdx);
  if (!sideState.streamRunId && sideState.lastRunError) {
    appendTimelineError(el, '运行失败', sideState.lastRunError.message || '运行异常终止');
  }

  renderSideStreamingDraft(false);
}

function renderSideStreamingDraft(forceStick) {
  const waitingText = sideState.pendingApproval ? '等待审批' : sideState.pendingQuestion ? '等待回答' : '';
  renderStreamingDraftCard({
    scroller: $('sideTimelineScroll'),
    timelineEl: $('sideTimeline'),
    draftId: 'sideStreamingDraft',
    target: sideState,
    waitingText,
    forceStick,
    useRaf: false,
  });
}

function renderSideApproval() {
  renderApprovalCard($('sideApprovalContainer'), sideState.pendingApproval, {
    titlePrefix: '侧边对话待审批',
    workspaceFallback: state.workspaceDir || $('workspaceDirLabel')?.textContent || '',
    onSubmit: (approval, decision, feedback) =>
      submitToolApproval({
        target: sideState,
        approval,
        decision,
        feedback,
        errorPrefix: '侧边审批提交失败',
        onCleared: () => {
          renderSideApproval();
          renderSideControls();
        },
      }),
  });
}

function renderSideQuestion() {
  renderQuestionCard({
    container: $('sideQuestionContainer'),
    pending: sideState.pendingQuestion,
    target: sideState,
    focusTarget: $('sidePromptInput'),
    onResolved: () => {
      renderSideQuestion();
      renderSideControls();
      renderSideStreamingDraft();
    },
    onErrorRefresh: () => {
      void refreshSideSnapshot();
    },
  });
}

function renderSideAttachments() {
  const wrap = $('sideAttachments');
  wrap.replaceChildren();
  const d = sideDraftFor(sideState.sessionId);
  for (const [i] of d.attachments.entries()) {
    wrap.append(
      button(
        `图片 ${i + 1}`,
        () => {
          d.attachments.splice(i, 1);
          renderSideAttachments();
        },
        'x'
      )
    );
  }
}

function renderSideControls() {
  const running = Boolean(sideState.streamRunId);
  const busy = !sideState.snapshot || sideState.compacting || sideState.sending.has(sideState.sessionId);
  $('btnSideSend').hidden = running;
  $('btnSideSend').disabled = busy;
  $('btnSideSteer').hidden = !running;
  $('btnSideAbort').hidden = !running;
  $('btnSideAttach').disabled = busy || running;
  $('sideRunBadge').textContent = running ? '运行中' : sideState.compacting ? '压缩中' : '';
  $('sideRunBadge').hidden = !running && !sideState.compacting;
}

function openSideBranchTree() {
  if (!sideState.sessionId || !sideState.snapshot) {
    return;
  }
  const session = sideState.snapshot.session;
  openBranchTree({
    sessionId: sideState.sessionId,
    title: session?.title || sideState.sessionId,
    snapshot: sideState.snapshot,
    running: Boolean(sideState.streamRunId),
    canForkSide: (session?.side?.depth ?? 0) < SIDE_MAX_DEPTH,
    onAbort: async () => {
      if (sideState.streamRunId) {
        await post('/api/host/runs/' + encodeURIComponent(sideState.streamRunId) + '/abort');
        await waitUntilSessionIdle(sideState.sessionId);
      }
    },
    onSwitched: async (result) => {
      await refreshSideSnapshot();
      setStatus(result?.summaryMessage ? '侧边对话已切换分支并生成旧分支摘要' : '侧边对话已切换分支');
    },
    onPrefillDraft: (text) => {
      if (text) {
        $('sidePromptInput').value = text;
        sideDraftFor(sideState.sessionId).text = text;
        $('sidePromptInput').focus();
      }
    },
    onForkSide: async (leafMessageId) => {
      await openSideConversation({
        sourceSessionId: sideState.sessionId,
        leafMessageId,
        reuseExisting: false,
      });
    },
  });
}

async function handleSideSlashCommand(input) {
  const parsed = parseSlashCommand(input);
  if (!parsed) {
    return false;
  }
  const { name: cmd } = parsed;
  const arg = (parsed.arg || '').trim();
  const clear = () => {
    $('sidePromptInput').value = '';
    sideDraftFor(sideState.sessionId).text = '';
  };
  if (cmd === 'tree') {
    clear();
    openSideBranchTree();
    return true;
  }
  if (cmd === 'side' || cmd === 'btw') {
    clear();
    await openSideConversation({ sourceSessionId: sideState.sessionId, initialPrompt: arg, reuseExisting: false });
    return true;
  }
  if (cmd === 'promote' || cmd === 'main') {
    clear();
    await promoteSessionToMain(sideState.sessionId);
    return true;
  }
  if (cmd === 'abort') {
    clear();
    if (sideState.streamRunId) {
      await post('/api/host/runs/' + encodeURIComponent(sideState.streamRunId) + '/abort');
    }
    return true;
  }
  if (cmd === 'compact') {
    clear();
    if (!sideState.streamRunId && !sideState.compacting) {
      sideState.compacting = true;
      renderSideControls();
      try {
        await api(sessionPath(sideState.sessionId) + '/compact', { method: 'POST' });
        await refreshSideSnapshot();
      } finally {
        sideState.compacting = false;
        renderSideControls();
      }
    }
    return true;
  }
  if (cmd === 'settings') {
    clear();
    openBranchSettings();
    return true;
  }
  return false;
}

function currentSidePrompt(version, text) {
  return version === sideState.selectionVersion && $('sidePromptInput').value === text;
}

async function steerSideMessage(id, input, version, text) {
  if (!input) {
    return;
  }
  const owner = sideDraftFor(id);
  await post(sessionPath(id) + '/steer', { runId: sideState.streamRunId, input });
  if (owner.text === text) {
    owner.text = '';
  }
  if (currentSidePrompt(version, text)) {
    $('sidePromptInput').value = '';
    setStatus('已加入侧边对话插话队列');
  }
}

function clearSubmittedSideDraft(id, owner, submittedText, attachments) {
  const currentText = sideState.sessionId === id ? $('sidePromptInput').value : owner.text;
  if (currentText !== submittedText || sideState.drafts.get(id) !== owner) {
    return;
  }
  owner.text = '';
  owner.attachments = owner.attachments.filter((item) => !attachments.includes(item));
  if (sideState.sessionId === id) {
    $('sidePromptInput').value = '';
    renderSideAttachments();
  }
}

async function submitSideRun(id, owner, input, existingUserMessageId) {
  if (!state.model?.hasApiKey) {
    return $('modelButton').click();
  }
  if (!existingUserMessageId && owner.attachments.length && state.model.imageInput === 'no') {
    throw new Error('当前模型不支持图片，请更换模型或移除图片。');
  }
  const request = existingUserMessageId
    ? { existingUserMessageId }
    : { input, attachments: owner.attachments.map(({ mimeType, data }) => ({ mimeType, data })) };
  request.reasoningEffort = $('reasoning').value;
  const submittedText = $('sidePromptInput').value;
  const attachments = owner.attachments.slice();
  sideState.sending.add(id);
  renderSideControls();
  try {
    const receipt = await post(sessionPath(id) + '/runs', request);
    if (!receipt || typeof receipt.runId !== 'string' || !receipt.runId.trim()) {
      throw new Error('未能确认侧边对话是否已开始，草稿已保留');
    }
    if (!existingUserMessageId) {
      clearSubmittedSideDraft(id, owner, submittedText, attachments);
    }
    if (sideState.sessionId === id && !sideState.streamRunId) {
      await refreshSideSnapshot();
    }
  } finally {
    sideState.sending.delete(id);
    if (sideState.sessionId === id) {
      renderSideControls();
    }
  }
}

function sideRunBusy(id) {
  return sideState.compacting || sideState.sending.has(id);
}

async function switchSideModeAndSend({ id, owner, input, mode, version, text }) {
  await post(sessionPath(id) + '/mode', { mode: mode[1] || mode[2] });
  if (!currentSidePrompt(version, text)) {
    return;
  }
  await refreshSideCapabilities();
  if (!currentSidePrompt(version, text) || sideState.streamRunId || sideRunBusy(id)) {
    return;
  }
  const rest = input.slice(mode[0].length).trim();
  $('sidePromptInput').value = rest;
  owner.text = rest;
  if (rest) {
    return submitSideRun(id, owner, rest);
  }
}

async function sendSideMessage(existingUserMessageId) {
  const id = sideState.sessionId;
  if (!id || sideState.snapshot?.session?.id !== id) {
    return;
  }
  const version = sideState.selectionVersion;
  const text = $('sidePromptInput').value;
  const input = text.trim();
  if (!existingUserMessageId && input && (await handleSideSlashCommand(input))) {
    return;
  }
  if (!currentSidePrompt(version, text)) {
    return;
  }
  if (sideState.streamRunId) {
    return steerSideMessage(id, input, version, text);
  }
  if (sideRunBusy(id)) {
    return;
  }
  const owner = sideDraftFor(id);
  if (!existingUserMessageId && !input && !owner.attachments.length) {
    return;
  }
  const mode = !existingUserMessageId && input.match(MODE_SWITCH_PATTERN);
  if (mode) {
    return switchSideModeAndSend({ id, owner, input, mode, version, text });
  }
  return submitSideRun(id, owner, input, existingUserMessageId);
}

async function attachSideImages(files) {
  const id = sideState.sessionId;
  if (!id || sideState.streamRunId) {
    return;
  }
  const owner = sideDraftFor(id);
  const added = await readValidatedImageFiles(files, owner.attachments);
  owner.attachments.push(...added);
  renderSideAttachments();
}

function initSidePane() {
  applySidePaneWidth(branchPrefs.sideWidth);
  bindSidePaneDrag();
  bindSidePaneActions();
  bindSideInput();
}

function bindSidePaneDrag() {
  const resizer = $('sideResizer');
  resizer.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    resizer.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startWidth = $('sidePane').getBoundingClientRect().width;
    const onMove = (moveEvent) => {
      const nextWidth = startWidth + (startX - moveEvent.clientX);
      applySidePaneWidth(nextWidth);
      branchPrefs.sideWidth = Math.max(300, Math.min(1000, Math.round(nextWidth)));
    };
    const onUp = () => {
      resizer.removeEventListener('pointermove', onMove);
      resizer.removeEventListener('pointerup', onUp);
      resizer.removeEventListener('pointercancel', onUp);
      saveBranchPrefs();
    };
    resizer.addEventListener('pointermove', onMove);
    resizer.addEventListener('pointerup', onUp);
    resizer.addEventListener('pointercancel', onUp);
  });

  const sideHead = $('sideDragHandle');
  attachSessionDrag(sideHead, () => sideHead.dataset.dragSessionId);

  const mainEl = document.querySelector('main');
  mainEl.addEventListener('dragover', (e) => {
    if (e.dataTransfer.types.includes(DRAG_SESSION_MIME)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      document.body.classList.add('drop-main-active');
    }
  });
  mainEl.addEventListener('dragleave', (e) => {
    if (!mainEl.contains(e.relatedTarget)) {
      document.body.classList.remove('drop-main-active');
    }
  });
  mainEl.addEventListener(
    'drop',
    action(async (e) => {
      const draggedId = e.dataTransfer.getData(DRAG_SESSION_MIME);
      document.body.classList.remove('drop-main-active');
      if (draggedId) {
        e.preventDefault();
        await promoteSessionToMain(draggedId);
      }
    })
  );
}

function bindSidePaneActions() {
  $('btnToggleSide').onclick = action(async () => {
    if (sideState.open) {
      closeSidePane();
      return;
    }
    await openSideConversation({ sourceSessionId: state.activeSessionId, reuseExisting: true });
  });
  $('btnOpenTreeHeader').onclick = action(() => openMainBranchTree());
  $('btnSideTree').onclick = action(() => openSideBranchTree());
  $('btnSideNest').onclick = action(() =>
    openSideConversation({ sourceSessionId: sideState.sessionId, reuseExisting: false })
  );
  $('btnSidePromote').onclick = action(() => promoteSessionToMain(sideState.sessionId));
  $('btnSideSettings').onclick = action(() => openBranchSettings());
  $('btnSideClose').onclick = () => closeSidePane();
  $('btnSideDelete').onclick = action(deleteSideConversation);

  $('btnSideSend').onclick = action(() => sendSideMessage());
  $('btnSideSteer').onclick = action(() => sendSideMessage());
  $('btnSideAbort').onclick = action(async () => {
    if (sideState.streamRunId) {
      await post('/api/host/runs/' + encodeURIComponent(sideState.streamRunId) + '/abort');
    }
  });
  $('btnSideAttach').onclick = () => $('sideUpload').click();
  $('sideUpload').onchange = action(async (e) => {
    const files = Array.from(e.target.files);
    e.target.value = '';
    await attachSideImages(files);
  });
}

async function deleteSideConversation() {
  if (!sideState.sessionId || !confirm('删除这个侧边对话及其子侧边记录？')) {
    return;
  }
  const targetId = sideState.sessionId;
  const res = await api(sessionPath(targetId), { method: 'DELETE' });
  if (Array.isArray(res?.sessions)) {
    state.sessions = res.sessions;
    const alive = new Set(res.sessions.map((s) => s.id));
    for (const draftId of sideState.drafts.keys()) {
      if (!alive.has(draftId)) {
        sideState.drafts.delete(draftId);
      }
    }
  } else {
    state.sessions = state.sessions.filter((s) => s.id !== targetId);
    sideState.drafts.delete(targetId);
  }
  renderSessions();
  const fallback = getFamilySessions(currentFamilyRootId()).find((s) => s.id !== state.activeSessionId);
  if (fallback) {
    await selectSideSession(fallback.id);
  } else {
    disconnectSidePane();
  }
  updateMainSideControls();
}

function bindSideInput() {
  const sideInput = $('sidePromptInput');
  sideInput.oninput = () => {
    if (sideState.sessionId) {
      sideDraftFor(sideState.sessionId).text = sideInput.value;
    }
  };
  sideInput.onkeydown = (e) => {
    if (e.isComposing || e.shiftKey) {
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      void action(() => sendSideMessage())();
    }
  };

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === '/') {
      e.preventDefault();
      if (!sideState.open) {
        void action(() => openSideConversation({ sourceSessionId: state.activeSessionId, reuseExisting: true }))();
        return;
      }
      if (document.activeElement === sideInput) {
        promptField.focus();
      } else {
        sideInput.focus();
      }
    }
  });
}
