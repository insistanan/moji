/** 主会话生命周期、SSE 连接、快照应用与增量运行事件处理。 */

/** 运行流、工具与审批只属于当前运行；切换会话、新运行和运行结束时清空。 */
function resetRunStream() {
  resetStreamFields(state);
}

/** 插话队列与编辑态属于当前运行，递增版本使旧查询失效。 */
function resetSteeringState() {
  state.steeringQueue = [];
  state.steeringEdit = null;
  state.steeringQueryVersion++;
}

/** 压缩进行态、失败提示与摘要展示属于当前会话；切换或删除会话时一起清掉，避免残留上一会话的压缩卡片。 */
function resetCompactionState() {
  state.compacting = false;
  state.compactionProgress = null;
  state.compactionMeta = null;
  state.compactionError = null;
  state.expandCompactionSummary = false;
  state.showCompactedHistory = false;
}

/** 切换或清空会话前丢弃上一会话的运行、插话和压缩 UI 状态。 */
function resetSessionRuntime() {
  completedForHints = undefined;
  state.completedReplies.clear();
  // 中断请求跨越旧运行结束与新运行开始，提交锁由请求结束或切换会话释放。
  state.interrupting = false;
  state.steeringSubmitting = false;
  cancelTaskRefresh();
  state.taskQueryVersion++;
  resetRunStream();
  state.lastRunError = null;
  resetSteeringState();
  resetCompactionState();
}

function clearActiveSession() {
  state.selectionVersion++;
  state.activeSessionId = null;
  state.snapshot = null;
  state.capabilities = null;
  state.sse?.close();
  state.sse = null;
  state.workspaceVersion++;
  state.sessionUpdateVersion++;
  persistActiveSessionId(null);
  resetSessionRuntime();
  updateSessionHeader(null);
  $('modeButton').textContent = '未选择';
  renderWorkspaceSnapshot({});
  setStatus('');
  renderTimeline();
  renderInspector();
  renderRunControls();
  renderApproval();
  renderSteeringQueue();
  if (typeof disconnectSidePane === 'function') {
    disconnectSidePane();
  }
}

/** 删除会话时只丢弃该会话的草稿与未发送插话，其他会话已保存的草稿保留。 */
function forgetSessionDrafts(sessionId) {
  forgetChoices(sessionId);
  dropComposerDraft(sessionId);
  state.unsentSteering.delete(sessionId);
}

async function selectSession(id) {
  const version = ++state.selectionVersion;
  switchDraft(id);
  if (small.matches) {
    nav(false);
  }
  state.capabilities = null;
  $('modeButton').textContent = '读取中';
  setStatus('');
  state.sse?.close();
  state.sse = null;
  state.activeSessionId = id;
  persistActiveSessionId(id);
  state.snapshot = null;
  state.sessionUpdateVersion++;
  resetSessionRuntime();
  const selected = state.sessions.find((session) => session.id === id);
  collapsed.delete(spaceOf(selected));
  updateSessionHeader(selected);
  renderWorkspaceSnapshot({ workspaceDir: '读取中' });
  void loadWorkspace();
  renderSessions();
  renderApproval();
  renderInspector();
  renderRunControls();
  renderTimeline();
  renderSteeringQueue();

  let snap;
  try {
    snap = await api(sessionPath(id));
  } catch (error) {
    if (version === state.selectionVersion) {
      throw error;
    }
    return;
  }
  if (version !== state.selectionVersion) {
    return;
  }
  applySnapshot(snap);
  $('timelineScroll').scrollTop = $('timelineScroll').scrollHeight;
  connectSSE(id);
}

function connectSSE(id) {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
  const es = new EventSource(sessionPath(id) + '/events');
  state.sse = es;
  // 服务先补发持久事件，随后才发送 connected 和包含历史运行的快照。
  let replaying = true;
  es.addEventListener('connected', () => {
    if (state.sse !== es) {
      return;
    }
    replaying = false;
    if ($('statusLine').textContent === '正在重新连接…') {
      setStatus('');
    }
  });

  es.addEventListener('session_snapshot', (ev) => {
    if (state.sse !== es) {
      return;
    }
    try {
      applySnapshot(JSON.parse(ev.data));
      void loadWorkspace();
    } catch (error) {
      console.error('处理会话快照失败:', error);
      setStatus(error.message);
    }
  });

  es.addEventListener('agent_event', (ev) => {
    if (state.sse !== es) {
      return;
    }
    try {
      handleAgentEvent(JSON.parse(ev.data), replaying);
    } catch (error) {
      console.error('处理会话事件失败:', error);
      setStatus(error.message);
    }
  });

  es.onerror = () => {
    if (state.sse !== es) {
      return;
    }
    replaying = true;
    completedForHints = undefined;
    setStatus('正在重新连接…');
  };
}

function updateSessionHeader(sessionObj) {
  const sid = sessionObj?.id || state.activeSessionId || '';
  $('activeSessionTitle').textContent = sessionObj?.title || sid || '会话';
}

/** 快照覆盖运行、审批、插话与压缩进度；增量事件更新同一组字段。 */
function applySnapshotRunState(snap) {
  applySnapshotStreamFields(state, snap);
  state.steeringQueryVersion++;
  state.steeringQueue = snap.queuedSteering || [];
  if (state.steeringEdit && !state.steeringQueue.some((item) => item.id === state.steeringEdit.id)) {
    state.steeringEdit = null;
  }
  state.compactionProgress = snap.compactionProgress || null;
}

function requireActiveMessage(message) {
  if (message.sessionId !== state.activeSessionId) {
    throw new Error('消息与当前对话不匹配，请重新打开对话。');
  }
}

function applySnapshot(snap) {
  if (snap.session?.id !== state.activeSessionId) {
    return;
  }
  snap.activeBranch.forEach(requireActiveMessage);
  state.sessionUpdateVersion++;
  state.snapshot = snap;
  state.completedReplies = completedReplyIndex(snap);
  if (snap.allMessages) {
    forgetChoices(snap.session.id, snap.allMessages);
  }
  if (Array.isArray(snap.sessions)) {
    state.sessions = snap.sessions;
    renderSessions();
  }
  updateSessionHeader(snap.session);
  applySnapshotRunState(snap);
  if (!state.streamRunId && state.lastRunError) {
    setStatus(formatRunErrorStatus(state.lastRunError));
  }

  renderRunControls();
  renderTimeline();
  renderApproval();
  renderSteeringQueue();
  cancelTaskRefresh();
  state.taskQueryVersion++;
  renderTasks(snap.backgroundTasks || []);
  renderInspector();
  if (typeof syncSidePaneForMainSession === 'function') {
    syncSidePaneForMainSession(snap.session);
  }
  refreshCapabilities().catch(report);
  if (!$('activity').hidden) {
    loadActivity().catch(report);
  }
}

async function refreshSessionSnapshot() {
  const sessionId = state.activeSessionId;
  const version = state.selectionVersion;
  if (!sessionId) {
    return;
  }
  const updateVersion = ++state.sessionUpdateVersion;
  const isCurrent = () => version === state.selectionVersion && updateVersion === state.sessionUpdateVersion;
  try {
    const snapshot = await api(sessionPath(sessionId));
    if (isCurrent()) {
      applySnapshot(snapshot);
    }
  } catch (error) {
    if (isCurrent()) {
      console.error('刷新会话失败:', error);
      setStatus(error.message);
    }
  }
}

async function refreshSessionTasks() {
  cancelTaskRefresh();
  const sessionId = state.activeSessionId;
  if (!sessionId) {
    return;
  }
  // 新查询、会话快照和会话切换都会使在途列表失效。
  const version = ++state.taskQueryVersion;
  try {
    const result = await api(sessionPath(sessionId) + '/tasks');
    if (version === state.taskQueryVersion) {
      renderTasks(result.tasks || []);
    }
  } catch (error) {
    if (version === state.taskQueryVersion) {
      console.error('刷新任务失败:', error);
      setStatus(error.message);
    }
  }
}

function clearCompactionProgress() {
  state.compacting = false;
  state.compactionProgress = null;
  if (state.snapshot?.activeOperation === 'compact') {
    state.snapshot.activeOperation = state.streamRunId ? 'run' : null;
  }
}

function applyCompactionSuccess(result, replaying = false) {
  state.showCompactedHistory = false;
  clearCompactionProgress();
  state.compactionError = null;
  if (result) {
    state.compactionMeta = result;
    state.expandCompactionSummary = false;
    if (!state.snapshot) {
      state.snapshot = { session: {}, activeBranch: [] };
    }
    if (result.session) {
      state.snapshot.session = result.session;
    } else if (result.summary) {
      state.snapshot.session = {
        ...(state.snapshot.session || {}),
        contextSummary: result.summary,
        contextSummaryUntilId: result.untilMessageId,
      };
    }
  }
  if (!replaying) {
    renderRunControls();
    renderTimeline();
  }
  setStatus(
    result
      ? `上下文压缩完成：本次覆盖 ${result.compactedCount ?? '?'} 条，保留原文 ${result.keptTailCount ?? '?'} 条`
      : '上下文压缩完成'
  );
}

function applyCompactionFailure(error, replaying = false) {
  clearCompactionProgress();
  const failure = error || { code: 'COMPACTION_FAILED', message: '上下文压缩失败' };
  state.compactionError = ['COMPACTION_CANCELLED', 'INSUFFICIENT_HISTORY'].includes(failure.code) ? null : failure;
  if (!replaying) {
    renderRunControls();
    renderTimeline();
  }
  setStatus(failure.message || '上下文压缩失败');
}

function updateSessionEntry(session) {
  if (!session) {
    return;
  }
  state.sessionUpdateVersion++;
  const idx = state.sessions.findIndex((s) => s.id === session.id);
  if (idx >= 0) {
    state.sessions[idx] = session;
  } else {
    state.sessions.unshift(session);
  }
  renderSessions();
  if (typeof updateMainSideControls === 'function') {
    updateMainSideControls();
  }
  if (typeof sideState !== 'undefined' && sideState.open) {
    renderSideTabs();
  }
  if (session.id === state.activeSessionId) {
    if (state.snapshot) {
      state.snapshot.session = session;
    }
    updateSessionHeader(session);
    renderInspector();
  }
}

function removeSessionEntry(ev) {
  state.sessionUpdateVersion++;
  state.sessions = state.sessions.filter((s) => s.id !== ev.sessionId);
  if (ev.sessionId === state.deletingSessionId) {
    if (ev.sessionId === state.activeSessionId) {
      state.selectionVersion++;
    }
    renderSessions();
    return;
  }
  const deletedActive = ev.sessionId === state.activeSessionId;
  forgetSessionDrafts(ev.sessionId);
  renderSessions();
  if (typeof updateMainSideControls === 'function') {
    updateMainSideControls();
  }
  if (typeof sideState !== 'undefined' && sideState.sessionId === ev.sessionId) {
    const fallback = getFamilySessions(currentFamilyRootId()).find((s) => s.id !== state.activeSessionId);
    if (fallback) {
      void selectSideSession(fallback.id);
    } else {
      disconnectSidePane();
    }
  } else if (typeof sideState !== 'undefined' && sideState.open) {
    renderSideTabs();
  }
  if (!deletedActive) {
    return;
  }
  clearActiveSession();
  if (state.sessions.length) {
    void selectSession(state.sessions[0].id).catch(report);
  } else {
    void newSession().catch(report);
  }
}

function prepareRunFinish(event, replaying) {
  for (const item of state.steeringQueue) {
    recoverSteering(
      item.id,
      state.steeringEdit?.id === item.id ? state.steeringEdit.text : (item.text ?? item.preview)
    );
  }
  if (event.status === 'failed' && state.lastRunError) {
    setStatus(formatRunErrorStatus(state.lastRunError));
  } else {
    setStatus(event.status === 'cancelled' ? '已停止' : '');
  }
  const leaf = state.snapshot?.activeBranch.at(-1);
  // 补发可能截断，且 run_finished 不含结束叶子。重连时以随后的快照为准。
  if (!replaying && event.status === 'completed' && leaf?.role === 'assistant' && leaf.runId === event.runId) {
    state.completedReplies.set(event.runId, leaf.id);
  }
  completedForHints = !replaying && event.status === 'completed' && hintsToggle.checked ? event.runId : undefined;
}

function mainRunHooks(replaying) {
  const common = {
    sessionId: state.activeSessionId,
    validateMessage: (msg) => {
      if (msg?.id && state.snapshot) {
        requireActiveMessage(msg);
      }
    },
    beforeRunFinished: (event) => prepareRunFinish(event, replaying),
  };
  // 重连快照会重绘界面并恢复工作区；补发期间只维护本地状态和未送达的插话。
  if (replaying) {
    return {
      ...common,
      onRunStarted: resetMainRun,
      onRunFinished: resetSteeringState,
    };
  }
  return {
    ...common,
    onRunStarted: () => {
      resetMainRun();
      setStatus('');
      renderApproval();
      renderSteeringQueue();
      renderRunControls();
      renderTimeline();
    },
    onTurnStarted: () => {
      renderRunControls();
      renderStreamingDraft();
    },
    onStreamDelta: () => renderStreamingDraft(),
    onMessageCommitted: (event) => {
      if (event.message?.role === 'assistant') {
        if (state.snapshot) {
          state.snapshot.imageReplayStoppedAt = event.message.contextMeasurement?.imageUsageSpike
            ? event.message.id
            : undefined;
        }
        renderContextUsage(state.snapshot);
      }
      renderTimeline();
    },
    onToolStarted: (event) => {
      setStatus(event.toolName === 'question' ? '' : `执行工具: ${event.toolName}`);
      renderStreamingDraft();
    },
    onToolFinished: (event) => {
      renderStreamingDraft();
      if (event.toolName !== 'question') {
        void loadWorkspace();
      }
    },
    onApprovalChanged: (event) => {
      if (event.type === 'tool_approval_requested') {
        setStatus('');
      }
      renderRunControls();
      renderApproval();
      if (event.type === 'tool_approval_requested') {
        renderStreamingDraft();
      }
    },
    onQuestionChanged: (event) => {
      if (event.type === 'question_requested') {
        setStatus('');
      }
      renderRunControls();
      renderStreamingDraft();
    },
    onRunError: () => {
      setStatus(formatRunErrorStatus(state.lastRunError));
      renderTimeline();
    },
    onRunFinished: () => {
      resetSteeringState();
      if (state.snapshot) {
        state.snapshot.activeOperation = null;
      }
      renderSteeringQueue();
      renderRunControls();
      renderTimeline();
      renderApproval();
      void loadWorkspace();
      void refreshSessionSnapshot();
    },
  };
}

function resetMainRun() {
  completedForHints = undefined;
  state.compactionRequestVersion++;
  resetSteeringState();
  clearCompactionProgress();
}

function applyBranchSwitch(ev, replaying) {
  if (state.snapshot && ev.leafMessageId !== state.snapshot.activeBranch.at(-1)?.id) {
    if (ev.leafMessageId === null) {
      state.snapshot.activeBranch = [];
    } else if (state.snapshot.allMessages?.length && typeof buildMessagePath === 'function') {
      state.snapshot.activeBranch = buildMessagePath(state.snapshot.allMessages, ev.leafMessageId);
    } else {
      const branch = state.snapshot.activeBranch;
      const index = branch.findIndex((message) => message.id === ev.leafMessageId);
      state.snapshot.activeBranch = index >= 0 ? branch.slice(0, index + 1) : [];
    }
    if (!replaying) {
      renderTimeline();
    }
  }
  completedForHints = undefined;
  clearConversationHints();
  if (!replaying) {
    void refreshSessionSnapshot();
  }
}

function applySteeringEvent(ev, replaying) {
  if (ev.runId !== state.streamRunId) {
    return;
  }
  if (ev.type === 'steering_queued') {
    if (!state.steeringQueue.some((item) => item.id === ev.steeringId)) {
      state.steeringQueue.push({ id: ev.steeringId, preview: ev.preview });
    }
  } else if (ev.type === 'steering_updated') {
    state.steeringQueue = state.steeringQueue.map((item) =>
      item.id === ev.steeringId ? { id: item.id, preview: ev.preview } : item
    );
  } else {
    if (state.steeringEdit?.id === ev.steeringId) {
      if (
        ev.type === 'steering_applied' &&
        !state.steeringEdit.saving &&
        state.steeringEdit.text !== state.steeringEdit.originalText
      ) {
        recoverSteering(ev.steeringId, state.steeringEdit.text);
      }
      state.steeringEdit = null;
    }
    state.steeringQueryVersion++;
    state.steeringQueue = state.steeringQueue.filter((item) => item.id !== ev.steeringId);
  }
  if (replaying) {
    return;
  }
  renderSteeringQueue();
  if (ev.type === 'steering_queued' || ev.type === 'steering_updated') {
    void syncSteeringQueue();
  } else if (ev.type === 'steering_applied') {
    setStatus('插话已送达');
  }
}

let taskRefreshTimer;
function scheduleTaskRefresh() {
  if (taskRefreshTimer !== undefined) {
    return;
  }
  taskRefreshTimer = setTimeout(() => {
    taskRefreshTimer = undefined;
    void refreshSessionTasks();
  }, 200);
}

function cancelTaskRefresh() {
  if (taskRefreshTimer !== undefined) {
    clearTimeout(taskRefreshTimer);
    taskRefreshTimer = undefined;
  }
}

function applyTaskEvent(ev) {
  if (ev.type === 'task_progress') {
    setStatus(`任务进度 (${ev.taskId}): ${ev.message || ''}`);
    scheduleTaskRefresh();
    return;
  }
  if (ev.task) {
    setStatus(`任务更新: ${ev.task.title || ev.task.id} (${ev.task.status})`);
  }
  void refreshSessionTasks();
}

function applyCompactionEvent(ev, replaying) {
  switch (ev.type) {
    case 'compaction_started':
      state.compacting = true;
      state.compactionError = null;
      if (state.snapshot && !state.streamRunId) {
        state.snapshot.activeOperation = 'compact';
      }
      if (!replaying) {
        renderRunControls();
      }
      setStatus('正在调用模型压缩上下文...');
      break;

    case 'compaction_progress':
      state.compacting = true;
      state.compactionProgress = ev.progress;
      if (!replaying) {
        renderRunControls();
      }
      break;

    case 'compaction_finished':
      // SSE 可能先于手动压缩的 HTTP 回执到达，同一次压缩只处理一次结果。
      state.compactionRequestVersion++;
      applyCompactionSuccess(ev.result, replaying);
      if (!replaying) {
        void refreshSessionSnapshot();
      }
      break;

    case 'compaction_failed':
      state.compactionRequestVersion++;
      applyCompactionFailure(ev.error, replaying);
      break;
  }
}

const sessionEventHandlers = new Map([
  ['branch_switched', applyBranchSwitch],
  ['steering_queued', applySteeringEvent],
  ['steering_updated', applySteeringEvent],
  ['steering_removed', applySteeringEvent],
  ['steering_applied', applySteeringEvent],
  ['compaction_started', applyCompactionEvent],
  ['compaction_progress', applyCompactionEvent],
  ['compaction_finished', applyCompactionEvent],
  ['compaction_failed', applyCompactionEvent],
]);

function handleSessionEvent(ev, replaying) {
  const handle = sessionEventHandlers.get(ev.type);
  if (handle) {
    handle(ev, replaying);
    return;
  }
  if (replaying) {
    return;
  }
  switch (ev.type) {
    case 'model_fallback':
      setStatus('切换备用模型：' + ev.fromModel + ' → ' + ev.toModel);
      break;
    case 'tool_progress':
      setStatus(ev.toolName + ' · ' + ev.message);
      break;
    case 'skill_imported':
    case 'mode_switched':
    case 'catalog_delta':
      refreshCapabilities().catch(report);
      break;

    case 'task_spawned':
    case 'task_completed':
    case 'task_failed':
    case 'task_cancelled':
    case 'task_progress':
      applyTaskEvent(ev);
      break;
  }
}

function handleAgentEvent(ev, replaying = false) {
  if (ev.type === 'session_created' || ev.type === 'session_updated') {
    updateSessionEntry(ev.session);
    return;
  }
  if (ev.type === 'session_deleted') {
    removeSessionEntry(ev);
    return;
  }
  if (ev.sessionId && ev.sessionId !== state.activeSessionId) {
    return;
  }
  // 流式文本和压缩进度也会改变快照中的草稿，不能让较早发出的 HTTP 刷新覆盖它们。
  state.sessionUpdateVersion++;
  if (!applySharedRunEvent(state, ev, mainRunHooks(replaying))) {
    handleSessionEvent(ev, replaying);
  }
}
