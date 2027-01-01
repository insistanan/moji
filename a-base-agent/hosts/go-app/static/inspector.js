const TRACE_EVENT_LABELS = {
  run_started: '开始运行',
  run_finished: '运行结束',
  run_error: '运行失败',
  turn_started: '开始回合',
  turn_finished: '回合结束',
  model_stream: '模型输出',
  model_retry: '重试模型调用',
  model_call_finished: '模型调用完成',
  model_recovery: '恢复模型调用',
  model_fallback: '切换备用模型',
  message_committed: '提交消息',
  question_requested: '发起提问',
  question_resolved: '完成提问',
  tool_approval_requested: '请求审批',
  tool_approval_resolved: '完成审批',
  tool_started: '开始调用工具',
  tool_finished: '工具调用结束',
  state_updated: '更新状态',
  session_created: '创建对话',
  session_updated: '更新对话',
  session_deleted: '删除对话',
  branch_switched: '切换分支',
  compaction_started: '开始压缩',
  compaction_finished: '压缩完成',
  compaction_failed: '压缩失败',
  steering_queued: '插话入队',
  steering_updated: '更新插话',
  steering_removed: '移除插话',
  steering_applied: '应用插话',
  context_window_applied: '裁剪上下文',
  mode_switched: '切换模式',
  skill_imported: '导入技能',
  catalog_delta: '更新能力目录',
  task_spawned: '启动后台任务',
  task_completed: '后台任务完成',
  task_failed: '后台任务失败',
  task_cancelled: '后台任务取消',
  task_evicted: '清理后台任务',
  task_wake_queued: '任务唤醒入队',
  task_wake_deferred: '任务唤醒延后',
  task_wake_delivered: '任务唤醒已送达',
  task_wake_failed: '任务唤醒失败',
};

function showTab(name, open = true) {
  if (open) {
    panel(true);
  }
  for (const tab of document.querySelectorAll('[data-tab]')) {
    const active = tab.dataset.tab === name;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-pressed', String(active));
    $(tab.dataset.tab).hidden = !active;
  }
  if (name === 'activity') {
    loadActivity().catch(report);
  }
  if (name === 'files') {
    loadWorkspace();
  }
  if (name === 'tasks') {
    refreshSessionTasks();
  }
}
for (const tab of document.querySelectorAll('[data-tab]')) {
  tab.onclick = () => showTab(tab.dataset.tab);
}

async function patchSession(id, values) {
  const version = state.selectionVersion;
  const previous = state.snapshot?.session;
  const { session } = await api(sessionPath(id), { method: 'PATCH', body: JSON.stringify(values) });
  const current = state.snapshot?.session;
  // 运行中的 SSE 可能先于 PATCH 回执更新会话，不能用旧回执覆盖新档位或切换后的快照。
  if (
    values.approvalMode !== undefined &&
    (version !== state.selectionVersion ||
      id !== state.activeSessionId ||
      (current !== previous && current?.updatedAt >= session.updatedAt))
  ) {
    return;
  }
  handleAgentEvent({ type: 'session_updated', session });
}

function editSession(session) {
  if (!session) {
    return;
  }
  const title = field('对话名称', session.title);
  const system = field('系统提示词', session.systemPrompt, true);
  const copy = copyTextButton(session.id, session.id, false, (btn) => {
    btn.textContent = '已复制对话 ID';
  });
  const save = button(
    '保存修改',
    async () => {
      await patchSession(session.id, {
        title: title.lastChild.value.trim(),
        systemPrompt: system.lastChild.value.trim() || null,
      });
      $('sheet').close();
    },
    'circle-check'
  );
  const remove = button(
    '删除对话',
    async () => {
      if (!confirm('删除「' + session.title + '」及其所有分支？此操作无法撤销。')) {
        return;
      }
      state.deletingSessionId = session.id;
      let sessions;
      let failure;
      try {
        ({ sessions } = await api(sessionPath(session.id), { method: 'DELETE' }));
      } catch (error) {
        failure = error;
      } finally {
        if (state.deletingSessionId === session.id) {
          state.deletingSessionId = null;
        }
      }
      if (failure) {
        if (session.id !== state.activeSessionId || state.sessions.some((s) => s.id === session.id)) {
          throw failure;
        }
        sessions = state.sessions;
      }
      $('sheet').close();
      state.sessions = sessions;
      forgetSessionDrafts(session.id);
      renderSessions();
      if (session.id !== state.activeSessionId) {
        return;
      }
      clearActiveSession();
      if (sessions.length) {
        await selectSession(sessions[0].id);
      } else {
        await newSession();
      }
    },
    'trash-2'
  );
  remove.classList.add('danger');
  sheet('对话设置', copy, ...(session.subagent ? [] : [title, system, save]), remove);
}
$('settings').onclick = $('activeSessionTitle').onclick = () => editSession(state.snapshot?.session);
const approvalModeUpdates = new Set();

function renderApprovalMode() {
  const control = $('approvalMode');
  control.value = state.snapshot?.session?.approvalMode || 'default';
  control.disabled = runControlState().locked || approvalModeUpdates.has(state.activeSessionId);
}

$('approvalMode').onchange = action(async (e) => {
  const approvalMode = e.target.value;
  const id = state.activeSessionId;
  const version = state.selectionVersion;
  const pending = state.pendingApproval;
  if (
    approvalMode === 'auto_allow' &&
    !confirm(
      '允许本会话后续自动读取工作区图片、写入文件和执行命令等操作？读取的图片可能发送至模型服务。当前待审批的操作仍需单独确认。'
    )
  ) {
    renderApprovalMode();
    return;
  }
  approvalModeUpdates.add(id);
  renderApprovalMode();
  try {
    await patchSession(id, { approvalMode });
  } finally {
    approvalModeUpdates.delete(id);
    renderApprovalMode();
  }
  if (approvalMode === 'auto_allow' && pending) {
    await confirmPendingApproval({ id, version, pending });
  }
});

async function confirmPendingApproval({ id, version, pending }) {
  if (
    version !== state.selectionVersion ||
    id !== state.activeSessionId ||
    state.snapshot?.session?.approvalMode !== 'auto_allow' ||
    pending.runId !== state.pendingApproval?.runId ||
    pending.toolCallId !== state.pendingApproval?.toolCallId
  ) {
    return;
  }
  const details = JSON.stringify(pending.input, null, 2);
  if (confirm(`已开启自动允许。也允许本次 ${pending.toolName} 操作吗？取消可保留待审批状态。\n\n${details}`)) {
    await submitApproval(pending, 'approve_once', '');
  }
}

let capsVersion = 0;
async function refreshCapabilities() {
  const version = ++capsVersion;
  const selection = state.selectionVersion;
  const isCurrent = () => version === capsVersion && selection === state.selectionVersion;
  let caps;
  try {
    caps = await api(sessionPath() + '/capabilities');
  } catch (error) {
    if (isCurrent()) {
      throw error;
    }
    return;
  }
  if (!isCurrent()) {
    return;
  }
  state.capabilities = caps;
  $('modeButton').textContent = caps.modes.find((mode) => mode.id === caps.activeModeId)?.name || '未选择';
  renderRunControls();
  const skills = caps.skills.filter((skill) => skill.loaded).map((skill) => '/' + skill.name);
  const loaded = $('loaded');
  loaded.replaceChildren(createSkillCounts(caps.skillCounts));
  if (skills.length) {
    loaded.append(createTextEl('div', skills.join(' · ')));
  }
  if (caps.loadedTools.length) {
    loaded.append(createTextEl('div', '已加载工具：' + caps.loadedTools.join(' · ')));
  }
  $('sheetBody').querySelector('.skill-counts')?.replaceWith(createSkillCounts(caps.skillCounts));
  if (promptField === document.activeElement && promptField.value.startsWith('/')) {
    commandMenu();
  }
  return caps;
}
$('extensions').onclick = action(async () => {
  const caps = await refreshCapabilities();
  if (!caps) {
    return;
  }
  const list = sheet('工具与扩展');
  for (const source of caps.sources) {
    list.append(createTextEl('strong', source.sourceId), createTextEl('div', source.toolNames.join(' · '), 'mono'));
  }
  for (const child of caps.subagents) {
    list.append(createTextEl('div', '子代理 · ' + child.modeId + ' · ' + child.toolNames.join(' / ')));
  }
  const mcp = caps.mcp;
  list.append(createTextEl('strong', 'MCP · ' + (mcp ? (mcp.connected ? '已连接' : '未连接') : '未配置')));
  if (mcp) {
    list.append(
      button(
        '同步工具',
        async () => {
          await post('/api/host/mcp/refresh');
          $('extensions').click();
        },
        'refresh-cw'
      )
    );
  }
  list.append(createTextEl('div', '会话存储 · ' + caps.storage, 'muted'));
});

function renderContextUsage(snapshot) {
  const last = snapshot?.activeBranch?.findLast((msg) => msg.role === 'assistant' && msg.usage);
  const call = $('contextLastCall');
  const images = $('contextImages');
  const warning = $('contextUsageWarning');
  const measured = last?.contextMeasurement;
  call.hidden = !last;
  images.hidden = measured?.imageCount == null || measured.imageBytes == null;
  warning.hidden = true;
  if (!last) {
    return;
  }
  const { inputTokens, outputTokens } = last.usage;
  const limit = measured?.maxOutputTokens != null ? ' / 上限 ' + measured.maxOutputTokens.toLocaleString() : '';
  const estimate =
    measured?.estimatedInputTokens != null ? '（预估 ' + measured.estimatedInputTokens.toLocaleString() + '）' : '';
  call.textContent =
    '上次实际输入 ' + inputTokens.toLocaleString() + estimate + ' · 输出 ' + outputTokens.toLocaleString() + limit;
  if (!images.hidden) {
    const bytes = measured.imageBytes;
    const size = bytes >= 1048576 ? (bytes / 1048576).toFixed(2) + ' MiB' : Math.ceil(bytes / 1024) + ' KiB';
    images.textContent = '上次发送图片 ' + measured.imageCount + ' 张 · ' + size;
  }
  if (measured?.imageUsageSpike || snapshot.imageReplayStoppedAt === last.id) {
    warning.hidden = false;
    warning.textContent = '上次输入用量异常，已停止重发此前的图片。需要重新分析时，请再次提供图片。';
  }
}

function renderContextMeter(snap) {
  const size = state.model?.contextWindow;
  const tokens = snap?.estimatedTokens ?? 0;
  $('meter').hidden = !size;
  $('meter').value = size ? (tokens * 100) / size : 0;
  $('contextPercent').textContent = size ? Math.round((tokens * 100) / size) + '%' : '';
  $('windowSize').textContent = size ? '窗口 ' + size.toLocaleString() : '模型默认窗口';
  $('contextEstimateBadge').textContent = '本地约 ' + tokens.toLocaleString() + ' tok';
  renderContextUsage(snap);
  $('messageCount').textContent = (snap?.activeBranch?.length ?? 0) + ' 条消息';
}

function renderSessionGrants(session, locked) {
  $('grants').replaceChildren();
  const grants = session?.autoApprovedTools || [];
  for (const tool of grants) {
    const revoke = button(
      '撤销授权 · ' + tool,
      () => patchSession(session.id, { autoApprovedTools: grants.filter((name) => name !== tool) }),
      'x'
    );
    revoke.disabled = locked;
    $('grants').append(revoke);
  }
}

function renderSubagentLinks(session) {
  const children = $('children');
  children.replaceChildren();
  if (session?.subagent) {
    children.append(button('返回主对话', () => selectSession(session.subagent.parentSessionId), 'chevron-left'));
  }
  for (const child of state.sessions.filter((s) => s.subagent && s.subagent.parentSessionId === session?.id)) {
    children.append(button(child.title || child.id, () => selectSession(child.id), 'workflow'));
  }
  if (!children.childElementCount) {
    children.append(createTextEl('span', '暂无子代理', 'muted'));
  }
}

function renderBranchLinks(snap, locked) {
  const session = snap?.session;
  const branches = $('branches');
  branches.replaceChildren();
  const history = snap?.allMessages || [];
  const parents = new Set(history.map((m) => m.parentId));
  const leaves = history.filter((m) => !parents.has(m.id) || m.id === session?.activeLeafId);
  if (!leaves.length) {
    branches.append(createTextEl('span', '主分支', 'muted'));
  }
  for (const [index, leaf] of leaves.entries()) {
    const current = session?.activeLeafId === leaf.id;
    const label = leaf.content.find((b) => b.type === 'text')?.text || leaf.role;
    const item = button(
      index ? '分支 ' + (index + 1) : '主分支',
      () => switchBranch(leaf.id),
      current ? 'circle-check' : 'git-branch'
    );
    item.append(createTextEl('span', label.slice(0, 60), 'truncate muted'));
    item.disabled = current || locked;
    branches.append(item);
  }
  $('btnInspectorTree').disabled = !snap || Boolean(session?.subagent);
}

function renderSideFamily(session) {
  const sideListEl = $('sideFamilyList');
  if (sideListEl) {
    sideListEl.replaceChildren();
    const family = getFamilySessions(familyRootIdOf(session));
    if (family.length > 1) {
      sideListEl.append(createTextEl('div', '同源侧边对话', 'date'));
      for (const member of family) {
        const isMain = member.id === state.activeSessionId;
        const depth = member.side?.depth ?? 0;
        const row = createTextEl('div', '', 'row-between side-family-row');
        const openBtn = button(
          `${depth === 0 ? '主' : 'L' + depth} · ${member.title || member.id}`,
          async () => {
            if (isMain) {
              return;
            }
            setSidePaneOpen(true);
            await selectSideSession(member.id);
          },
          isMain ? 'circle-check' : 'panel-right'
        );
        openBtn.disabled = isMain;
        openBtn.classList.add('truncate');
        row.append(openBtn);
        if (!isMain) {
          const promote = button('设为主对话', () => promoteSessionToMain(member.id), 'arrow-up-right', true);
          row.append(promote);
        }
        sideListEl.append(row);
      }
    }
  }
}

function renderInspector() {
  const snap = state.snapshot;
  const session = snap?.session;
  if (!snap) {
    activityVersion++;
    for (const key of ['usage', 'traces', 'tasksList', 'loaded']) {
      $(key).replaceChildren();
    }
    $('more').hidden = true;
  }
  const controls = runControlState();
  const locked = controls.locked || controls.running || !!snap?.activeOperation;
  renderContextMeter(snap);
  renderApprovalMode();
  $('modeButton').disabled = locked || !state.capabilities;
  renderSessionGrants(session, locked);
  renderSubagentLinks(session);
  renderBranchLinks(snap, locked);
  renderSideFamily(session);
  const filter = $('runFilter');
  const previous = filter.value;
  filter.replaceChildren(new Option('全部运行', ''));
  for (const run of snap?.runs || []) {
    filter.add(
      new Option(new Date(run.startedAt).toLocaleString() + ' · ' + run.status, run.id, false, previous === run.id)
    );
  }
}

$('btnInspectorTree').onclick = action(() => openMainBranchTree());
$('btnInspectorBranchSettings').onclick = action(() => openBranchSettings());

async function switchBranch(id) {
  const { locked, running } = runControlState();
  if (locked || running) {
    return;
  }
  const version = state.selectionVersion;
  try {
    clearConversationHints();
    await post(sessionPath() + '/branch', { leafMessageId: id });
  } catch (error) {
    if (version === state.selectionVersion) {
      throw error;
    }
    return;
  }
  if (version === state.selectionVersion) {
    await refreshSessionSnapshot();
  }
}

let activityVersion = 0;
let cursor;
async function loadActivity(more = false) {
  if (!state.snapshot) {
    return;
  }
  const version = ++activityVersion;
  const id = state.activeSessionId;
  const runId = $('runFilter').value;
  const query = new URLSearchParams({ after: more ? cursor : 0, limit: 60 });
  if (runId) {
    query.set('runId', runId);
  }
  const isCurrent = () => id === state.activeSessionId && activityVersion === version;
  let events, usage;
  try {
    [events, usage] = await Promise.all([
      api(sessionPath(id) + '/traces?' + query),
      more
        ? null
        : api(
            '/api/host/model-calls?' +
              new URLSearchParams({ sessionId: id, includeDescendants: $('descendants').checked, limit: 1 })
          ),
    ]);
  } catch (error) {
    if (isCurrent()) {
      throw error;
    }
    return;
  }
  if (!isCurrent()) {
    return;
  }
  if (usage) {
    renderActivityUsage(usage);
  }
  const traces = $('traces');
  if (!more) {
    traces.replaceChildren();
  }
  for (const record of events.records) {
    traces.append(createTraceEntry(record));
  }
  if (!traces.childElementCount) {
    traces.append(createTextEl('span', '暂无运行记录', 'muted'));
  }
  cursor = events.nextCursor;
  $('more').hidden = !events.hasMore;
}

function renderActivityUsage(usage) {
  const total = usage.totalUsage;
  $('usage').replaceChildren();
  for (const [name, value] of [
    ['输入', total.inputTokens],
    ['输出', total.outputTokens],
    ['缓存读取', total.cacheReadTokens],
    ['缓存写入', total.cacheWriteTokens],
    ['推理', total.reasoningTokens],
    ['未报告用量的调用', usage.unreportedCalls],
  ]) {
    if (value == null) {
      continue;
    }
    const row = createTextEl('div', name, 'row-between');
    row.append(createTextEl('span', value.toLocaleString(), 'mono'));
    $('usage').append(row);
  }
}

function createTraceEntry(record) {
  const entry = document.createElement('details');
  const event = record.event;
  const label =
    event.type === 'run_finished' && event.activeDurationMs != null
      ? `工作耗时 ${event.activeDurationMs.toLocaleString()} ms`
      : event.toolName || event.call?.model || event.toModel || '';
  const kind = TRACE_EVENT_LABELS[record.type] || '运行事件';
  const summaryText = [new Date(record.timestamp).toLocaleTimeString(), kind, label].filter(Boolean).join(' · ');
  entry.append(createTextEl('summary', summaryText));
  entry.ontoggle = () => {
    if (entry.open && !entry.querySelector('pre')) {
      entry.append(createTextEl('pre', JSON.stringify(event, null, 2), 'code'));
    }
  };
  return entry;
}
$('runFilter').onchange = $('descendants').onchange = action(() => loadActivity());
$('more').onclick = action(() => loadActivity(true));

function showOutput(path, title) {
  const text = createTextEl('pre', '', 'code');
  let offset = 0;
  const next = button('继续读取', async () => {
    next.disabled = true;
    try {
      const slice = await api(path + '?offset=' + offset);
      text.append(document.createTextNode(slice.content ?? slice.text));
      offset = slice.nextOffset;
      next.hidden = !slice.hasMore;
    } finally {
      next.disabled = false;
    }
  });
  sheet(title, text, next);
  next.click();
}
