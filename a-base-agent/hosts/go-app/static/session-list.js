/** 左侧工作区会话列表导航与绑定管理。 */

const collapsed = new Set();

function spaceOf(session) {
  return state.directory.bindings[session?.side?.rootSessionId || session?.subagent?.rootSessionId || session?.id];
}

async function loadSessions() {
  state.sessions = (await api('/api/host/sessions')).sessions;
  state.directory = await api('/api/host/workspaces');
  const preferred = getPreferredSessionId();
  if (preferred && state.sessions.some((s) => s.id === preferred)) {
    return selectSession(preferred);
  }
  if (preferred && new URLSearchParams(location.search).has('session')) {
    return newSession(preferred);
  }
  const first = state.sessions.find((s) => spaceOf(s) === state.directory.selected);
  if (first) {
    return selectSession(first.id);
  }
  if (state.directory.selected) {
    return newSession();
  }
  renderSessions();
}

async function newSession(id, workspaceId = spaceOf(state.snapshot?.session) || state.directory.selected) {
  if (!workspaceId) {
    return $('btnAddWorkspace').click();
  }
  const version = state.selectionVersion;
  const { session } = await post('/api/host/sessions', { id, workspaceId, title: '新对话' });
  state.directory.bindings[session.id] = workspaceId;
  state.sessions = [session, ...state.sessions.filter((s) => s.id !== session.id)];
  if (version !== state.selectionVersion) {
    renderSessions();
    return;
  }
  $('sessionSearch').value = '';
  await selectSession(session.id);
}

function groupSessionsByWorkspace() {
  const workspaces = new Map();
  for (const session of state.sessions) {
    const id = spaceOf(session);
    if (!workspaces.has(id)) {
      workspaces.set(id, []);
    }
    workspaces.get(id).push(session);
  }
  return workspaces;
}

function indexWorkspaceSessions(sessions, matchesQuery) {
  const roots = new Map();
  const children = new Map();
  for (const session of sessions) {
    const rootId = session.side?.rootSessionId;
    if (!rootId) {
      roots.set(session.id, session);
      continue;
    }
    if (!children.has(rootId)) {
      children.set(rootId, []);
    }
    children.get(rootId).push(session);
  }
  sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  const visible = sessions.filter(
    (s) => roots.has(s.id) && (matchesQuery(s) || children.get(s.id)?.some(matchesQuery))
  );
  for (const session of sessions) {
    if (session.side?.rootSessionId && !roots.has(session.side.rootSessionId) && matchesQuery(session)) {
      visible.push(session);
    }
  }
  return { visible, children };
}

function buildWorkspaceGroup(w, workspaceSessions, query) {
  const group = document.createElement('details');
  group.open = !collapsed.has(w.id) || !!query;
  group.ontoggle = () => (group.open ? collapsed.delete(w.id) : collapsed.add(w.id));
  const header = createTextEl('summary', '', 'space-row');
  header.title = w.path || w.name;
  header.append(icon('folder'), createTextEl('span', w.name, 'truncate'));
  if (w.id) {
    header.append(
      button('新对话', () => newSession(undefined, w.id), 'plus', true),
      button(
        '从导航移除',
        async () => {
          if (!confirm('移除 ' + w.path + '？文件和历史对话将保留。')) {
            return;
          }
          state.directory = await api('/api/host/workspaces/' + w.id, { method: 'DELETE' });
          renderSessions();
        },
        'x',
        true
      )
    );
  } else {
    header.append(
      button(
        '关联',
        () => bindSessions(workspaceSessions.filter((s) => !s.subagent && !s.side).map((s) => s.id)),
        'folder-open'
      )
    );
  }
  group.append(header);
  return group;
}

function appendSessionRow(group, w, s, sideList) {
  const row = createTextEl('div', '', 'session-item' + (s.id === state.activeSessionId ? ' active' : ''));
  const select = button('', () => selectSession(s.id), s.subagent ? 'workflow' : 'message-square');
  select.title = s.title || s.id;
  select.append(createTextEl('span', select.title, 'truncate'));
  if (sideList.length) {
    select.append(createTextEl('span', `${sideList.length}`, 'session-side-count'));
  }
  row.append(
    select,
    button('管理对话', () => editSession(s), 'ellipsis', true)
  );
  if (!w.id && !s.subagent && !s.side) {
    row.append(button('关联工作区', () => bindSessions([s.id]), 'folder-open', true));
  }
  group.append(row);
}

function appendSideSessionRow(group, s, child) {
  const isMain = child.id === state.activeSessionId;
  const isSide = child.id === sideState.sessionId && sideState.open;
  const childRow = createTextEl(
    'div',
    '',
    'session-item session-side-item' + (isMain ? ' active' : '') + (isSide ? ' side-active' : '')
  );
  childRow.style.paddingLeft = `${(child.side?.depth || 1) * 14}px`;
  const openBtn = button(
    '',
    async () => {
      if (isMain) {
        return;
      }
      if (currentFamilyRootId() === s.id) {
        setSidePaneOpen(true);
        await selectSideSession(child.id);
      } else {
        await selectSession(child.id);
      }
    },
    'panel-right'
  );
  openBtn.title = `${child.title || child.id}（点击在侧边打开，拖拽到中间设为主对话）`;
  openBtn.append(
    createTextEl('span', `L${child.side?.depth || 1}`, 'side-level-tag'),
    createTextEl('span', child.title || child.id, 'truncate')
  );
  attachSessionDrag(childRow, child.id);
  const promoteBtn = button('设为中间主对话', () => promoteSessionToMain(child.id), 'arrow-up-right', true);
  promoteBtn.disabled = isMain;
  childRow.append(openBtn, promoteBtn);
  group.append(childRow);
}

function appendFamilyRows(group, w, s, children, query, matchesQuery) {
  const sideList = children?.length
    ? orderFamilySessions(
        s.id,
        [s, ...children].filter((member) => !member.subagent)
      ).filter((child) => child.id !== s.id)
    : [];
  appendSessionRow(group, w, s, sideList);
  const showSides =
    sideList.length > 0 &&
    (Boolean(query) ||
      s.id === state.activeSessionId ||
      sideList.some((c) => c.id === state.activeSessionId || c.id === sideState.sessionId));
  if (!showSides) {
    return;
  }
  const showAll = !query || matchesQuery(s);
  for (const child of sideList) {
    if (showAll || matchesQuery(child)) {
      appendSideSessionRow(group, s, child);
    }
  }
}

function renderSessions() {
  const list = $('sessionList');
  const query = $('sessionSearch').value.trim().toLowerCase();
  list.replaceChildren();
  if (!state.directory) {
    return;
  }
  const groups = [...state.directory.workspaces.filter((w) => !w.hidden), { name: '待关联' }];
  const workspaces = groupSessionsByWorkspace();
  const matchesQuery = (s) => !query || (s.title + ' ' + s.id).toLowerCase().includes(query);
  for (const w of groups) {
    const workspaceSessions = workspaces.get(w.id) || [];
    const { visible, children } = indexWorkspaceSessions(workspaceSessions, matchesQuery);
    if (!visible.length && (!w.id || query)) {
      continue;
    }
    const group = buildWorkspaceGroup(w, workspaceSessions, query);
    list.append(group);
    for (const s of visible) {
      appendFamilyRows(group, w, s, children.get(s.id), query, matchesQuery);
    }
  }
  if (!list.childElementCount) {
    list.append(createTextEl('div', '未找到对话', 'date'));
  }
}

async function bindSessions(sessions) {
  const choices = state.directory.workspaces.filter((w) => !w.hidden);
  const n = prompt(
    '关联 ' + sessions.length + ' 个会话，输入工作区序号：\n' + choices.map((w, i) => i + 1 + ' · ' + w.path).join('\n')
  );
  if (!n) {
    return;
  }
  const w = choices[Number(n) - 1];
  if (!w) {
    throw Error('无效的工作区序号');
  }
  state.directory = await post('/api/host/workspaces/' + w.id + '/bind', { sessions });
  renderSessions();
  await loadWorkspace();
}
