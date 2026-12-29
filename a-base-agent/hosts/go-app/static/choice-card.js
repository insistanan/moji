const choiceStates = new Map();
const choiceIcons = new Map([
  ['bot', 'terminal'],
  ['graduation-cap', 'library'],
  ['workflow', 'workflow'],
  ['book-open', 'book-open'],
  ['terminal', 'terminal'],
  ['library', 'library'],
  ['layers', 'layers'],
  ['git-branch', 'git-branch'],
  ['code-xml', 'code-xml'],
  ['list-checks', 'list-checks'],
  ['search', 'search'],
  ['blocks', 'blocks'],
]);
let choiceSequence = 0;

function validateChoices(items) {
  viewItems(items, 1, 4);
  function uniqueId(id, seen) {
    requireView(typeof id === 'string' && /^[\w-]{1,32}$/.test(id) && !seen.has(id), '选项标识无效或重复。');
    seen.add(id);
  }
  // 只有题目和选项名称可以进入草稿，拒绝不可见格式字符和换行。
  function validateLabel(label, max) {
    viewText(label, max);
    requireView(!/[\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(label), '选项文字含有不可见字符。');
  }
  const groups = new Set();
  for (const group of items) {
    viewFields(group, ['id', 'label', 'mode', 'options']);
    uniqueId(group.id, groups);
    if (items.length > 1 || group.label !== undefined) {
      validateLabel(group.label, 80);
    }
    requireView(['single', 'multiple'].includes(group.mode));
    viewItems(group.options, 2, 6);
    const ids = new Set();
    const labels = new Set();
    for (const option of group.options) {
      viewFields(option, ['id', 'label', 'icon', 'detail']);
      uniqueId(option.id, ids);
      validateLabel(option.label, 40);
      viewText(option.detail, 100, true);
      requireView(!labels.has(option.label.trim()), '同一组中的选项名称不能重复。');
      labels.add(option.label.trim());
      requireView(option.icon === undefined || choiceIcons.has(option.icon), '选项图标不受支持。');
    }
  }
}

function forgetChoices(sessionId, messages) {
  const remaining = messages && new Set(messages.map((message) => message.id));
  for (const [key, local] of choiceStates) {
    if (local.sessionId === sessionId && !remaining?.has(local.messageId)) {
      choiceStates.delete(key);
    }
  }
}

function canInsertChoice() {
  const { running, locked } = runControlState();
  return !running && !locked && !state.pendingQuestion && !state.pendingApproval && !draft?.reading;
}

function insertChoice(slot, context, text) {
  const owner = draft;
  const leaf = state.snapshot?.activeBranch.at(-1)?.id;
  const original = promptField.value;
  const check = () => {
    if (
      !slot.isConnected ||
      context.signal.aborted ||
      state.activeSessionId !== context.sessionId ||
      state.snapshot?.activeBranch.at(-1)?.id !== leaf ||
      !canInsertChoice() ||
      owner !== draft ||
      promptField.value !== original
    ) {
      throw new Error('当前对话或草稿已更新，请重新选择带入。');
    }
  };
  check();
  if (original.split('\n').includes(text)) {
    promptField.focus();
    return;
  }
  if (!hasPromptDraft()) {
    setPrompt(text);
    return;
  }
  sheet(
    '追加到当前对话',
    createTextEl('div', text, 'choice-preview'),
    button('取消', () => $('sheet').close()),
    button('追加到草稿', () => {
      check();
      $('sheet').close();
      setPrompt(original ? `${original}\n${text}` : text);
    })
  );
}

function isCompletedReply(message, completed) {
  return Boolean(
    message.role === 'assistant' &&
      message.runId &&
      completed.get(message.runId) === message.id &&
      (!message.modelOutcome || message.modelOutcome === 'complete') &&
      !message.content.some((part) => part.type === 'tool_call')
  );
}

function completedReplyIndex(snapshot) {
  const replies = new Map();
  for (const run of snapshot.runs || []) {
    if (run.status === 'completed' && run.sessionId === snapshot.session.id && run.leafMessageId) {
      replies.set(run.id, run.leafMessageId);
    }
  }
  return replies;
}

function choiceSummary(items, selected) {
  return items.flatMap((group) => {
    const labels = group.options
      .filter((option) => selected.get(group.id)?.has(option.id))
      .map((option) => option.label);
    if (!labels.length) {
      return [];
    }
    return [(group.label ? `${group.label} · ` : '') + labels.join('、')];
  });
}

seedViews.set('choices', (slot, view, context, source) => {
  validateChoices(view.items);
  const { key, message, sessionId, completed } = context;
  const enabled = isCompletedReply(message, completed);
  let local = choiceStates.get(key);
  if (local?.source !== source) {
    local = { source, sessionId, messageId: message.id, selected: new Map(), confirmed: false };
    choiceStates.set(key, local);
  }
  const groups = [];
  const summary = createTextEl('div', '', 'choice-summary');
  summary.setAttribute('aria-live', 'polite');
  const clear = button('清空', () => {
    local.selected.clear();
    update();
    groups[0][0].focus();
  });
  const confirm = button('确认选择', (event) => {
    if (event.detail > 1) {
      return;
    }
    local.confirmed = !local.confirmed;
    update();
  });
  const insert = button('带入输入框', (event) => {
    if (event.detail > 1) {
      return;
    }
    insertChoice(slot, context, `我想继续了解${selection().join('，')}。`);
  });
  insert.className = 'primary choice-insert';
  slot.append(createTextEl('strong', view.title, 'choice-title'));
  for (const group of view.items) {
    const multiple = group.mode === 'multiple';
    const name = `choice-${++choiceSequence}`;
    const field = createTextEl('fieldset', '', 'choice-group');
    const legend = createTextEl('legend', group.label || view.title, group.label ? '' : 'choice-sr');
    const grid = createTextEl('div', '', 'choice-grid');
    field.append(legend, createTextEl('small', multiple ? '可多选' : '单选', 'muted'), grid);
    slot.append(field);
    const inputs = group.options.map((option) => {
      const label = createTextEl('label', '', 'choice-option');
      const input = document.createElement('input');
      input.className = 'choice-sr';
      input.type = multiple ? 'checkbox' : 'radio';
      input.name = name;
      input.value = option.id;
      input.onchange = () => {
        local.selected.set(group.id, new Set(inputs.filter((item) => item.checked).map((item) => item.value)));
        update();
      };
      label.append(input);
      if (option.icon) {
        label.append(icon(choiceIcons.get(option.icon)));
      }
      label.append(createTextEl('strong', option.label));
      if (option.detail) {
        label.append(createTextEl('span', option.detail));
      }
      label.append(icon('circle-check'));
      grid.append(label);
      return input;
    });
    groups.push(inputs);
  }
  function selection() {
    return choiceSummary(view.items, local.selected);
  }
  function update() {
    view.items.forEach((group, i) => {
      for (const input of groups[i]) {
        input.checked = Boolean(local.selected.get(group.id)?.has(input.value));
        input.disabled = !enabled || local.confirmed;
      }
    });
    const chosen = selection();
    summary.textContent = !enabled
      ? '仅供查看'
      : chosen.length
        ? `${local.confirmed ? '已确认' : '已选择'}：${chosen.join('，')}`
        : '尚未选择';
    clear.hidden = local.confirmed || !enabled;
    clear.disabled = !chosen.length;
    confirm.hidden = !enabled;
    confirm.disabled = chosen.length !== view.items.length;
    confirm.className = local.confirmed ? '' : 'primary';
    confirm.textContent = confirm.title = local.confirmed ? '重新选择' : '确认选择 →';
    insert.hidden = !enabled || !local.confirmed;
    insert.disabled = !canInsertChoice();
  }
  const actions = createTextEl('div', '', 'media-actions choice-actions');
  actions.append(summary, clear, confirm, insert);
  slot.append(actions);
  update();
});
