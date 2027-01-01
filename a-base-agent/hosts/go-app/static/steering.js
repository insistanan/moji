function recoverSteering(id, text, sessionId = state.activeSessionId) {
  if (!text) {
    return;
  }
  const drafts = state.unsentSteering.get(sessionId) ?? new Map();
  drafts.set(id, text);
  state.unsentSteering.set(sessionId, drafts);
}

function steeringPath(sessionId = state.activeSessionId) {
  return sessionPath(sessionId) + '/steer';
}

async function syncSteeringQueue() {
  const sessionId = state.activeSessionId;
  const runId = state.streamRunId;
  if (!sessionId || !runId) {
    return;
  }
  const query = ++state.steeringQueryVersion;
  try {
    const queue = await api(steeringPath(sessionId));
    if (query !== state.steeringQueryVersion || queue.runId !== state.streamRunId) {
      return;
    }
    state.steeringQueue = queue.items;
    renderSteeringQueue();
  } catch (error) {
    if (query === state.steeringQueryVersion) {
      setStatus('获取插话队列失败：' + error.message);
    }
  }
}

async function reconcileSteering(sessionId, runId, steeringId, input) {
  const drafts = state.unsentSteering.get(sessionId);
  if (drafts?.has(steeringId)) {
    // 运行先于提交响应结束时，队列事件可能只留下预览。
    if (drafts.get(steeringId) === input.slice(0, 120)) {
      drafts.set(steeringId, input);
      renderSteeringQueue();
    }
  } else if (runId === state.streamRunId) {
    const item = state.steeringQueue.find((entry) => entry.id === steeringId);
    if (item && item.text === undefined) {
      item.text = input;
      renderSteeringQueue();
    }
    await syncSteeringQueue();
  }
}

async function submitSteering(interrupt) {
  const field = $('promptInput');
  const input = field.value.trim();
  const localResult = !interrupt && input ? tryRunLocalCommand(input) : null;
  if (localResult) {
    await localResult;
    return;
  }
  const sessionId = state.activeSessionId;
  const runId = state.streamRunId;
  const selection = state.selectionVersion;
  if (!input || !sessionId || !runId || state.steeringSubmitting) {
    return;
  }
  state.steeringSubmitting = true;
  state.interrupting = interrupt;
  field.value = '';
  renderRunControls();
  if (interrupt) {
    setStatus('正在中止当前运行并发送新消息…');
  }
  try {
    const path = interrupt ? sessionPath(sessionId) + '/interrupt' : steeringPath(sessionId);
    const result = await api(path, { method: 'POST', body: JSON.stringify({ runId, input }) });
    if (selection !== state.selectionVersion) {
      return;
    }
    if (interrupt) {
      await refreshSessionSnapshot();
    } else {
      await reconcileSteering(sessionId, runId, result.steeringId, input);
    }
  } catch (error) {
    restoreSteeringInput({ selection, sessionId, input, field, interrupt, error });
  } finally {
    if (selection === state.selectionVersion) {
      state.interrupting = false;
      state.steeringSubmitting = false;
      renderRunControls();
    }
  }
}

function restoreSteeringInput({ selection, sessionId, input, field, interrupt, error }) {
  if (selection !== state.selectionVersion) {
    if (!state.sessions.some((session) => session.id === sessionId)) {
      return;
    }
    recoverSteering(crypto.randomUUID(), input, sessionId);
    if (sessionId === state.activeSessionId) {
      renderSteeringQueue();
    }
    return;
  }
  if (!field.value) {
    field.value = input;
  } else {
    recoverSteering(crypto.randomUUID(), input);
    renderSteeringQueue();
  }
  setStatus((interrupt ? '中断并发送失败：' : '插话失败：') + error.message);
}

async function changeSteering(id, input) {
  const runId = state.streamRunId;
  const selection = state.selectionVersion;
  if (!runId) {
    return;
  }
  const edit = state.steeringEdit?.id === id ? state.steeringEdit : null;
  if (edit?.saving) {
    return;
  }
  if (edit) {
    edit.saving = true;
  }
  const path = steeringPath() + '/' + encodeURIComponent(id);
  try {
    if (input === undefined) {
      await api(path + '?runId=' + encodeURIComponent(runId), { method: 'DELETE' });
    } else {
      await api(path, { method: 'PATCH', body: JSON.stringify({ runId, input }) });
    }
    if (selection !== state.selectionVersion) {
      return;
    }
    if (state.steeringEdit?.id === id) {
      state.steeringEdit = null;
    }
    await syncSteeringQueue();
  } catch (error) {
    if (selection !== state.selectionVersion) {
      return;
    }
    setStatus('更新插话失败：' + error.message);
    if (error.status === 409 && input) {
      if (state.steeringEdit?.id === id) {
        state.steeringEdit = null;
      }
      recoverSteering(id, input);
      renderSteeringQueue();
    }
  } finally {
    if (edit) {
      edit.saving = false;
    }
  }
}

function renderSteeringQueue() {
  const panel = $('steeringQueue');
  const drafts = state.unsentSteering.get(state.activeSessionId);
  const edit = state.steeringEdit;
  const focused = document.activeElement?.id === 'steeringEditInput';
  const selection = focused ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  panel.replaceChildren();
  panel.hidden = !state.steeringQueue.length && !drafts?.size;
  if (panel.hidden) {
    return;
  }

  function addRow(label, text) {
    const row = document.createElement('div');
    row.className = 'steering-item';
    row.appendChild(createTextEl('span', label, 'steering-label'));
    if (text !== undefined) {
      row.appendChild(createTextEl('div', text, 'steering-text'));
    }
    const actions = document.createElement('div');
    actions.className = 'row steering-actions';
    row.appendChild(actions);
    panel.appendChild(row);
    return { row, actions };
  }
  function addAction(actions, label, action) {
    const button = createTextEl('button', label, 'ghost sm');
    button.type = 'button';
    button.onclick = action;
    actions.appendChild(button);
    return button;
  }

  for (const item of state.steeringQueue) {
    const editing = edit?.id === item.id;
    const { row, actions } = addRow('待送达', editing ? undefined : item.text || item.preview);
    if (editing) {
      const field = document.createElement('textarea');
      field.id = 'steeringEditInput';
      field.setAttribute('aria-label', '编辑待送达插话');
      field.value = edit.text;
      field.oninput = () => {
        edit.text = field.value;
      };
      row.insertBefore(field, actions);
      if (selection) {
        field.focus();
        field.setSelectionRange(...selection);
      }
      addAction(actions, '保存', () => changeSteering(item.id, edit.text));
      addAction(actions, '取消', () => {
        state.steeringEdit = null;
        renderSteeringQueue();
      });
    } else {
      const button = addAction(actions, '编辑', () => {
        state.steeringEdit = { id: item.id, text: item.text, originalText: item.text };
        renderSteeringQueue();
        $('steeringEditInput').focus();
      });
      button.disabled = typeof item.text !== 'string';
      addAction(actions, '撤回', () => changeSteering(item.id));
    }
  }

  for (const [id, text] of drafts ?? []) {
    const { actions } = addRow('未送达', text);
    addAction(actions, '放回输入框', () => {
      const field = $('promptInput');
      field.value = field.value ? field.value + '\n\n' + text : text;
      drafts.delete(id);
      renderSteeringQueue();
      field.focus();
    });
    addAction(actions, '删除', () => {
      drafts.delete(id);
      renderSteeringQueue();
    });
  }
}
