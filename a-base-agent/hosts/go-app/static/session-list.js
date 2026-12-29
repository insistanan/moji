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

function renderSessions() {
  const list = $('sessionList');
  const query = $('sessionSearch').value.trim().toLowerCase();
  list.replaceChildren();
  if (!state.directory) {
    return;
  }
  const groups = [...state.directory.workspaces.filter((w) => !w.hidden), { name: '待关联' }];
  for (const w of groups) {
    const workspaceSessions = state.sessions
      .filter((s) => spaceOf(s) === w.id)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const sideChildrenByRoot = new Map();
    const primarySessions = [];
    for (const s of workspaceSessions) {
      if (s.side?.rootSessionId) {
        if (!sideChildrenByRoot.has(s.side.rootSessionId)) {
          sideChildrenByRoot.set(s.side.rootSessionId, []);
        }
        sideChildrenByRoot.get(s.side.rootSessionId).push(s);
      } else {
        primarySessions.push(s);
      }
    }
    const matchesQuery = (s) => !query || (s.title + ' ' + s.id).toLowerCase().includes(query);
    const visiblePrimary = primarySessions.filter((s) => {
      if (matchesQuery(s)) {
        return true;
      }
      return (sideChildrenByRoot.get(s.id) || []).some(matchesQuery);
    });
    const orphanSides = workspaceSessions.filter(
      (s) => s.side?.rootSessionId && !primarySessions.some((p) => p.id === s.side.rootSessionId) && matchesQuery(s)
    );
    const sessions = [...visiblePrimary, ...orphanSides];
    if (!sessions.length && (!w.id || query)) {
      continue;
    }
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
    list.append(group);
    for (const s of sessions) {
      const row = createTextEl('div', '', 'session-item' + (s.id === state.activeSessionId ? ' active' : ''));
      const select = button('', () => selectSession(s.id), s.subagent ? 'workflow' : 'message-square');
      select.title = s.title || s.id;
      select.append(createTextEl('span', select.title, 'truncate'));
      const sideList =
        typeof getFamilySessions === 'function'
          ? getFamilySessions(s.id).filter((child) => child.id !== s.id && Boolean(child.side))
          : [];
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

      const showSides =
        sideList.length > 0 &&
        (Boolean(query) ||
          s.id === state.activeSessionId ||
          sideList.some((c) => c.id === state.activeSessionId || c.id === sideState.sessionId));
      if (showSides) {
        for (const child of sideList) {
          if (query && !matchesQuery(child) && !matchesQuery(s)) {
            continue;
          }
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
      }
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
