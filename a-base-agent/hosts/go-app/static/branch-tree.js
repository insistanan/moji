const BRANCH_PREFS_KEY = 'seed_desk_branch_side_prefs';

function loadBranchPrefs() {
  const defaults = {
    defaultSummarize: true,
    sideWidth: 420,
    sideShowInherited: false,
  };
  try {
    const raw = localStorage.getItem(BRANCH_PREFS_KEY);
    if (!raw) {
      return defaults;
    }
    const parsed = JSON.parse(raw);
    return {
      defaultSummarize:
        typeof parsed.defaultSummarize === 'boolean' ? parsed.defaultSummarize : defaults.defaultSummarize,
      sideWidth:
        typeof parsed.sideWidth === 'number' && parsed.sideWidth >= 300 && parsed.sideWidth <= 1000
          ? parsed.sideWidth
          : defaults.sideWidth,
      sideShowInherited:
        typeof parsed.sideShowInherited === 'boolean' ? parsed.sideShowInherited : defaults.sideShowInherited,
    };
  } catch {
    return defaults;
  }
}

const branchPrefs = loadBranchPrefs();

function saveBranchPrefs() {
  try {
    localStorage.setItem(BRANCH_PREFS_KEY, JSON.stringify(branchPrefs));
  } catch (error) {
    console.warn('无法保存分支与侧边偏好', error);
  }
}

function messagePlainText(msg) {
  if (!msg?.content) {
    return '';
  }
  const parts = [];
  for (const block of msg.content) {
    if (block.type === 'text' && block.text?.trim()) {
      parts.push(block.text.trim());
    } else if (block.type === 'tool_call') {
      parts.push(`调用 ${block.name}`);
    } else if (block.type === 'tool_result') {
      parts.push(`${block.toolName}${block.isError ? '（失败）' : ''}`);
    } else if (block.type === 'image') {
      parts.push('[图片]');
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function buildMessagePath(allMessages, leafId) {
  if (!leafId) {
    return [];
  }
  const byId = new Map(allMessages.map((m) => [m.id, m]));
  const path = [];
  const seen = new Set();
  let cur = leafId;
  while (cur && !seen.has(cur)) {
    const node = byId.get(cur);
    if (!node) {
      break;
    }
    seen.add(cur);
    path.push(node);
    cur = node.parentId;
  }
  path.reverse();
  return path;
}

function nextToolState(parent, msg) {
  const pending = new Set(parent?.pending);
  const omitted = new Set(msg.role === 'tool' ? parent?.omitted : undefined);
  if (msg.modelOutcome === 'failed' || msg.modelOutcome === 'cancelled') {
    for (const block of msg.content || []) {
      if (block.type === 'tool_call') {
        omitted.add(block.id);
      }
    }
    return { pending, omitted };
  }
  for (const block of msg.content || []) {
    if (block.type === 'tool_call') {
      pending.add(block.id);
    } else if (block.type === 'tool_result' && !omitted.has(block.toolCallId)) {
      pending.delete(block.toolCallId);
    }
  }
  return { pending, omitted };
}

// 用完整历史计算工具状态，折叠或过滤节点不会改变调用与结果的配对。
function branchToolStatus(messages) {
  const byId = new Map(messages.map((msg) => [msg.id, msg]));
  const states = new Map();
  return (id) => {
    let node = byId.get(id);
    const path = [];
    const seen = new Set();
    while (node && !states.has(node.id) && !seen.has(node.id)) {
      seen.add(node.id);
      path.push(node);
      node = byId.get(node.parentId);
    }
    let current = node && states.get(node.id);
    for (const msg of path.reverse()) {
      current = nextToolState(current, msg);
      states.set(msg.id, current);
    }
    return Boolean(current?.pending.size);
  };
}

function countAbandonedMessages(allMessages, oldLeafId, targetLeafId) {
  if (!oldLeafId || oldLeafId === targetLeafId) {
    return 0;
  }
  const oldPath = buildMessagePath(allMessages, oldLeafId);
  const targetPath = buildMessagePath(allMessages, targetLeafId);
  let common = 0;
  while (common < oldPath.length && common < targetPath.length && oldPath[common].id === targetPath[common].id) {
    common++;
  }
  return oldPath.slice(common).filter((m) => !isModeSwitchMessage(m)).length;
}

function buildBranchSummaryCard(msg, compacted = false) {
  const card = document.createElement('div');
  card.className = 'branch-summary-card' + (compacted ? ' compacted' : '');
  const head = document.createElement('div');
  head.className = 'branch-summary-head';
  const title = createTextEl('span', '旧分支交接摘要', 'branch-summary-title');
  title.prepend(icon('git-branch'));
  head.appendChild(title);
  const metaParts = [];
  if (msg.branchSummary?.messageCount) {
    metaParts.push(`覆盖 ${msg.branchSummary.messageCount} 条历史消息`);
  }
  if (compacted) {
    metaParts.push('已压缩');
  }
  if (metaParts.length) {
    head.appendChild(createTextEl('span', metaParts.join(' · '), 'branch-summary-meta'));
  }
  card.appendChild(head);

  const det = document.createElement('details');
  det.className = 'branch-summary-details';
  det.open = true;
  det.appendChild(createTextEl('summary', '查看交接内容'));
  const body = createTextEl('div', '', 'branch-summary-body');
  const text = extractTextContent(msg.content);
  renderMarkdown(body, text, { phase: 'summary' });
  det.appendChild(body);
  card.appendChild(det);
  return card;
}

function openBranchSettings() {
  const summarizeLabel = document.createElement('label');
  summarizeLabel.className = 'row';
  const summarizeCheck = document.createElement('input');
  summarizeCheck.type = 'checkbox';
  summarizeCheck.checked = branchPrefs.defaultSummarize;
  summarizeLabel.append(summarizeCheck, createTextEl('span', '切分支时默认生成旧分支摘要'));

  const inheritedLabel = document.createElement('label');
  inheritedLabel.className = 'row';
  const inheritedCheck = document.createElement('input');
  inheritedCheck.type = 'checkbox';
  inheritedCheck.checked = branchPrefs.sideShowInherited;
  inheritedLabel.append(inheritedCheck, createTextEl('span', '侧边对话默认展开继承的父对话历史'));

  const widthLabel = document.createElement('label');
  widthLabel.append(createTextEl('span', '侧边对话宽度（px）'));
  const widthInput = document.createElement('input');
  widthInput.type = 'number';
  widthInput.min = '300';
  widthInput.max = '1000';
  widthInput.step = '10';
  widthInput.value = String(branchPrefs.sideWidth);
  widthLabel.append(widthInput);

  const actions = document.createElement('div');
  actions.className = 'row';
  actions.append(
    button(
      '保存设置',
      () => {
        branchPrefs.defaultSummarize = summarizeCheck.checked;
        branchPrefs.sideShowInherited = inheritedCheck.checked;
        const parsedWidth = Number(widthInput.value);
        if (Number.isFinite(parsedWidth) && parsedWidth >= 300 && parsedWidth <= 1000) {
          branchPrefs.sideWidth = Math.round(parsedWidth);
          applySidePaneWidth(branchPrefs.sideWidth);
        }
        saveBranchPrefs();
        if (typeof syncSideInheritedPreference === 'function') {
          syncSideInheritedPreference();
        }
        $('sheet').close();
        setStatus('已保存分支与侧边设置');
      },
      'circle-check'
    ),
    button(
      '重置宽度',
      () => {
        widthInput.value = '420';
      },
      'rotate-ccw'
    )
  );
  sheet('分支与侧边设置', summarizeLabel, inheritedLabel, widthLabel, actions);
}

let activeTreeCtx = null;
let treeFilter = 'default';
let treeSearch = '';
let treeSelectedId = null;
const treeFolded = new Set();
let treeBusy = false;

function openBranchTree(ctx) {
  if (!ctx?.sessionId || !ctx?.snapshot) {
    setStatus('当前会话尚未加载完成');
    return;
  }
  activeTreeCtx = ctx;
  treeFilter = 'default';
  treeSearch = '';
  treeBusy = false;
  treeFolded.clear();
  const all = ctx.snapshot.allMessages || [];
  const activeLeaf = ctx.snapshot.session?.activeLeafId || ctx.snapshot.activeBranch?.at(-1)?.id || null;
  treeSelectedId = activeLeaf || all.at(-1)?.id || null;

  $('treeTitle').textContent = `对话树 · ${ctx.title || ctx.sessionId}`;
  $('treeSearchInput').value = '';
  $('treeSummarizeCheck').checked = branchPrefs.defaultSummarize;
  $('treeSummaryNote').value = '';
  $('treeSummaryNoteWrap').hidden = !branchPrefs.defaultSummarize;
  $('treeStatus').textContent = '';
  renderBranchTree();
  $('branchTreeModal').showModal();
  $('treeSearchInput').focus();
}

function openMainBranchTree() {
  if (!state.activeSessionId || !state.snapshot) {
    return;
  }
  const session = state.snapshot.session;
  if (session?.subagent) {
    setStatus('子代理会话不支持手动切换分支');
    return;
  }
  const { running } = runControlState();
  openBranchTree({
    sessionId: state.activeSessionId,
    title: session?.title || state.activeSessionId,
    snapshot: state.snapshot,
    running,
    canForkSide: (session?.side?.depth ?? 0) < (typeof SIDE_MAX_DEPTH === 'number' ? SIDE_MAX_DEPTH : 2),
    onAbort: async () => {
      if (state.streamRunId) {
        await post('/api/host/runs/' + encodeURIComponent(state.streamRunId) + '/abort');
        await waitUntilSessionIdle(state.activeSessionId);
      }
    },
    onSwitched: async (result) => {
      clearConversationHints();
      state.showCompactedHistory = false;
      await refreshSessionSnapshot();
      if (result?.summaryMessage) {
        setStatus(`已切换分支并生成旧分支摘要（覆盖 ${result.summarizedCount || 0} 条消息）`);
      } else {
        setStatus('已切换分支');
      }
    },
    onPrefillDraft: (text) => {
      if (text) {
        setPrompt(text);
        promptField.focus();
      }
    },
    onForkSide: async (leafMessageId) => {
      await openSideConversation({
        sourceSessionId: state.activeSessionId,
        leafMessageId,
        reuseExisting: false,
      });
    },
  });
}

async function waitUntilSessionIdle(sessionId, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await api(sessionPath(sessionId));
    if (!snap.activeRunId && !snap.activeOperation) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('等待当前运行结束超时，请手动停止后再切换分支');
}

function indexTreeNodes(allMessages, activePathIds) {
  const byId = new Map(allMessages.map((m) => [m.id, m]));
  const childrenMap = new Map();
  const roots = [];
  for (const msg of allMessages) {
    if (msg.parentId && byId.has(msg.parentId)) {
      if (!childrenMap.has(msg.parentId)) {
        childrenMap.set(msg.parentId, []);
      }
      childrenMap.get(msg.parentId).push(msg);
    } else {
      roots.push(msg);
    }
  }
  // 活动路径已包含活动叶子的所有祖先。
  const sortNodes = (list) =>
    list.sort((a, b) => {
      const activeDiff = Number(activePathIds.has(b.id)) - Number(activePathIds.has(a.id));
      if (activeDiff !== 0) {
        return activeDiff;
      }
      return (a.createdAt || 0) - (b.createdAt || 0);
    });
  sortNodes(roots);
  for (const list of childrenMap.values()) {
    sortNodes(list);
  }
  return { byId, childrenMap, roots };
}

function isToolOnlyMessage(msg) {
  return (
    msg.role === 'assistant' &&
    (msg.content || []).some((b) => b.type === 'tool_call') &&
    !(msg.content || []).some((b) => b.type === 'text' && b.text?.trim())
  );
}

function showTreeMessage(msg) {
  if (treeFilter === 'user-only') {
    return msg.branchSummary || (msg.role === 'user' && !msg.reference);
  }
  if (treeFilter !== 'default') {
    return true;
  }
  if (msg.reference && !msg.branchSummary) {
    return false;
  }
  return !isToolOnlyMessage(msg) || msg.modelOutcome === 'failed' || msg.modelOutcome === 'cancelled';
}

function matchesTreeFilter(msg, activeLeafId, query) {
  if (msg.id !== activeLeafId && !showTreeMessage(msg)) {
    return false;
  }
  if (query) {
    const preview = messagePlainText(msg).toLowerCase();
    return preview.includes(query) || msg.id.toLowerCase().includes(query);
  }
  return true;
}

function visibleTreeRows(roots, childrenMap, activeLeafId) {
  const query = treeSearch.trim().toLowerCase();
  const rows = [];
  const stack = roots.map((node) => ({ node, depth: 0, isBranchRoot: roots.length > 1 })).reverse();
  while (stack.length) {
    const { node, depth, isBranchRoot } = stack.pop();
    const kids = childrenMap.get(node.id) || [];
    const visible = matchesTreeFilter(node, activeLeafId, query);
    const folded = treeFolded.has(node.id);
    if (visible) {
      rows.push({
        node,
        depth,
        hasChildren: kids.length > 0,
        childCount: kids.length,
        folded,
        isBranchRoot,
      });
    }
    if (folded && visible) {
      continue;
    }
    const nextDepth = visible ? depth + (kids.length > 1 || isBranchRoot ? 1 : 0) : depth;
    for (let i = kids.length - 1; i >= 0; i--) {
      stack.push({ node: kids[i], depth: kids.length > 1 ? depth + 1 : nextDepth, isBranchRoot: kids.length > 1 });
    }
  }
  return rows;
}

function appendTreeFold(item, row, msg, onActive) {
  if (row.hasChildren) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'ghost tree-fold';
    toggle.textContent = row.folded ? '▸' : '▾';
    toggle.title = row.folded ? '展开分支' : '折叠分支';
    toggle.onclick = (e) => {
      e.stopPropagation();
      if (treeFolded.has(msg.id)) {
        treeFolded.delete(msg.id);
      } else {
        treeFolded.add(msg.id);
      }
      renderBranchTree();
    };
    item.append(toggle);
  } else {
    item.append(createTextEl('span', onActive ? '•' : '·', 'tree-dot'));
  }
}

function appendTreeLabel(item, msg) {
  const roleTag = msg.branchSummary
    ? '摘要'
    : msg.reference
      ? '参考'
      : msg.role === 'user'
        ? '我'
        : msg.role === 'assistant'
          ? 'Seed'
          : '工具';
  item.append(createTextEl('span', roleTag, `tree-role role-${msg.branchSummary ? 'summary' : msg.role}`));

  const preview = messagePlainText(msg) || '(空内容)';
  item.append(createTextEl('span', preview, 'tree-preview truncate'));
}

function buildTreeRow(row, { activeLeafId, activePathIds, boundaryId, isUnclosed }) {
  const msg = row.node;
  const unclosed = isUnclosed(msg.id);
  const isCurrent = msg.id === activeLeafId;
  const onActive = activePathIds.has(msg.id);
  const isSelected = msg.id === treeSelectedId;

  const item = document.createElement('div');
  item.className =
    'tree-row' + (isSelected ? ' selected' : '') + (onActive ? ' on-active' : '') + (unclosed ? ' is-unclosed' : '');
  item.style.paddingLeft = `${10 + Math.min(row.depth, 8) * 18}px`;
  item.tabIndex = 0;

  appendTreeFold(item, row, msg, onActive);
  appendTreeLabel(item, msg);
  if (isCurrent) {
    item.append(createTextEl('span', '当前位置', 'tree-badge current'));
  } else if (msg.id === boundaryId) {
    item.append(createTextEl('span', '侧边起点', 'tree-badge'));
  } else if (row.childCount > 1) {
    item.append(createTextEl('span', `${row.childCount} 分支`, 'tree-badge'));
  }
  if (unclosed) {
    item.append(createTextEl('span', '待工具结果', 'tree-badge warn'));
  }

  item.onclick = () => {
    treeSelectedId = msg.id;
    renderBranchTree();
  };
  item.onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      treeSelectedId = msg.id;
      renderBranchTree();
    }
  };
  return item;
}

function renderBranchTree() {
  const ctx = activeTreeCtx;
  if (!ctx) {
    return;
  }
  const allMessages = (ctx.snapshot.allMessages || []).filter((m) => !isModeSwitchMessage(m));
  const activeLeafId = ctx.snapshot.session?.activeLeafId || null;
  const activePath = buildMessagePath(ctx.snapshot.allMessages || [], activeLeafId);
  const activePathIds = new Set(activePath.map((m) => m.id));
  const boundaryId = ctx.snapshot.session?.side?.forkBoundaryMessageId || null;

  const { byId, childrenMap, roots } = indexTreeNodes(allMessages, activePathIds);
  const rows = visibleTreeRows(roots, childrenMap, activeLeafId);
  // 更新过滤按钮高亮
  for (const btn of $('treeFilters').querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.filter === treeFilter);
  }

  const leafCount = allMessages.filter((m) => !childrenMap.get(m.id)?.length).length;
  $('treeMeta').textContent = `${allMessages.length} 条消息 · ${Math.max(leafCount, 1)} 个分支`;

  const listEl = $('treeList');
  listEl.replaceChildren();
  if (!rows.length) {
    listEl.append(createTextEl('div', '没有匹配的历史节点', 'muted tree-empty'));
  }

  const isUnclosed = branchToolStatus(ctx.snapshot.allMessages || []);
  const view = { activeLeafId, activePathIds, boundaryId, isUnclosed };
  for (const row of rows) {
    listEl.append(buildTreeRow(row, view));
  }
  renderTreeSelectionFooter(ctx, byId.get(treeSelectedId) || null, isUnclosed);
}

async function executeTreeSwitch(ctx, targetLeafId, { prefillText = '', onUpdate, statusText, errorFallback }) {
  if (treeBusy) {
    return;
  }
  const allMessages = ctx.snapshot.allMessages || [];
  const activeLeafId = ctx.snapshot.session?.activeLeafId || null;
  const summarize =
    $('treeSummarizeCheck').checked && countAbandonedMessages(allMessages, activeLeafId, targetLeafId) > 0;
  const customInstructions = $('treeSummaryNote').value.trim();
  treeBusy = true;
  $('treeStatus').textContent = statusText(summarize);
  onUpdate?.();
  try {
    if (ctx.running && ctx.onAbort) {
      await ctx.onAbort();
    }
    const res = await post(sessionPath(ctx.sessionId) + '/branch', {
      leafMessageId: targetLeafId,
      summarize,
      ...(summarize && customInstructions ? { customInstructions } : {}),
    });
    $('branchTreeModal').close();
    await ctx.onSwitched?.(res);
    if (prefillText && ctx.onPrefillDraft) {
      ctx.onPrefillDraft(prefillText);
    }
  } catch (error) {
    $('treeStatus').textContent = error.message || errorFallback;
  } finally {
    treeBusy = false;
    if ($('branchTreeModal').open) {
      onUpdate?.();
    }
  }
}

function appendForkSideButton(actionsBox, ctx, selected) {
  const sideBtn = button(
    '在此开侧边对话',
    async () => {
      if (treeBusy) {
        return;
      }
      treeBusy = true;
      $('treeStatus').textContent = '正在创建侧边对话…';
      try {
        await ctx.onForkSide(selected.id);
        $('branchTreeModal').close();
      } catch (error) {
        $('treeStatus').textContent = error.message || '创建侧边对话失败';
      } finally {
        treeBusy = false;
      }
    },
    'panel-right'
  );
  sideBtn.disabled = treeBusy;
  actionsBox.append(sideBtn);
}

function renderTreeAbandonHint(allMessages, activeLeafId, editBranchTargetId, jumpTargetId) {
  const abandonForEdit = countAbandonedMessages(allMessages, activeLeafId, editBranchTargetId);
  const abandonForJump = countAbandonedMessages(allMessages, activeLeafId, jumpTargetId);
  const maxAbandon = Math.max(abandonForEdit, abandonForJump);

  if (maxAbandon > 0) {
    $('treeAbandonHint').textContent = `离开当前分支将跳过 ${maxAbandon} 条消息，勾选摘要可把结论带入新分支`;
  } else {
    $('treeAbandonHint').textContent = '目标位于当前路径上，无需总结旧分支';
  }
}

function renderTreeSelectionFooter(ctx, selected, isUnclosed) {
  const previewBox = $('treeSelectedPreview');
  const actionsBox = $('treeActions');
  actionsBox.replaceChildren();

  if (!selected) {
    previewBox.textContent = '选择上方任意历史节点以跳转或新建分支';
    $('treeAbandonHint').textContent = '';
    return;
  }

  const allMessages = ctx.snapshot.allMessages || [];
  const activeLeafId = ctx.snapshot.session?.activeLeafId || null;
  const isUser = selected.role === 'user' && !selected.reference;
  const unclosed = isUnclosed(selected.id);
  const fullText = extractTextContent(selected.content).trim();

  previewBox.textContent = fullText || messagePlainText(selected) || '(无文本内容)';

  const jumpTargetId = selected.id;
  const editBranchTargetId = selected.parentId ?? null;
  renderTreeAbandonHint(allMessages, activeLeafId, editBranchTargetId, jumpTargetId);

  const executeSwitch = (targetLeafId, prefillText) =>
    executeTreeSwitch(ctx, targetLeafId, {
      prefillText,
      onUpdate: () => renderTreeSelectionFooter(ctx, selected, isUnclosed),
      statusText: (summarize) =>
        summarize ? '正在生成旧分支摘要并切换分支…' : ctx.running ? '正在停止当前运行并切换分支…' : '正在切换分支…',
      errorFallback: '切换分支失败',
    });

  appendSelectionActions();
  function appendSelectionActions() {
    if (isUser) {
      const editBtn = button(
        ctx.running ? '停止并编辑新建分支' : '编辑并新建分支',
        () => executeSwitch(editBranchTargetId, fullText),
        'square-pen'
      );
      editBtn.classList.add('primary');
      editBtn.disabled = treeBusy;
      actionsBox.append(editBtn);
    }

    const jumpBtn = button(
      ctx.running ? '停止并跳转到此节点' : '跳转到此节点',
      () => executeSwitch(jumpTargetId, ''),
      'git-branch'
    );
    if (!isUser) {
      jumpBtn.classList.add('primary');
    }
    jumpBtn.disabled = treeBusy || unclosed || (selected.id === activeLeafId && !isUser);
    if (unclosed) {
      jumpBtn.title = '不能停在未返回结果的工具调用节点上';
    }
    actionsBox.append(jumpBtn);

    if (ctx.canForkSide && ctx.onForkSide && !unclosed) {
      appendForkSideButton(actionsBox, ctx, selected);
    }
  }
}

function initBranchTreeModal() {
  $('treeSearchInput').oninput = (e) => {
    treeSearch = e.target.value;
    renderBranchTree();
  };
  for (const btn of $('treeFilters').querySelectorAll('button')) {
    btn.onclick = () => {
      treeFilter = btn.dataset.filter;
      renderBranchTree();
    };
  }
  $('treeSummarizeCheck').onchange = (e) => {
    $('treeSummaryNoteWrap').hidden = !e.target.checked;
  };
  $('treeResetRoot').onclick = () => {
    if (!activeTreeCtx) {
      return;
    }
    void executeTreeSwitch(activeTreeCtx, null, {
      statusText: (summarize) => (summarize ? '正在生成旧分支摘要并从头新开分支…' : '正在从头新开分支…'),
      errorFallback: '操作失败',
    });
  };
}
