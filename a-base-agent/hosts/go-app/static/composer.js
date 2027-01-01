const promptField = $('promptInput');
const emptyPrompt = promptField.placeholder;
const drafts = new Map();
const sending = new Map();
let draft;

function switchDraft(id) {
  if (state.activeSessionId && draft) {
    draft.text = promptField.value;
    if (hasPromptDraft()) {
      drafts.set(state.activeSessionId, draft);
    } else {
      drafts.delete(state.activeSessionId);
    }
  }
  draft = drafts.get(id) || { text: '', attachments: [] };
  promptField.value = draft.text;
  $('commands').hidden = true;
  renderExtras();
}

function dropComposerDraft(id) {
  drafts.delete(id);
  sending.delete(id);
  if (id !== state.activeSessionId) {
    return;
  }
  draft = { text: '', attachments: [] };
  promptField.value = '';
  promptField.style.height = '';
  renderExtras();
}

function setPrompt(text) {
  if (small.matches) {
    nav(false);
  }
  if (narrow.matches) {
    panel(false);
  }
  promptField.value = text;
  promptField.focus();
  promptField.dispatchEvent(new Event('input'));
}

function renderExtras() {
  if (draft?.context || draft?.schema || draft?.attachments.length || draft?.imageErrors?.length) {
    dismissSuggestion();
  }
  const area = $('attachments');
  area.replaceChildren();
  const items = draft.attachments.map(({ mimeType, data }, i) => ({
    src: `data:${mimeType};base64,${data}`,
    alt: `附件 ${i + 1}`,
    name: `image-${i + 1}.${mimeType.slice(6)}`,
  }));
  items.forEach((item, i) => {
    const row = createTextEl('div', '', 'draft-picture');
    const img = new Image();
    img.src = item.src;
    img.alt = item.alt;
    const preview = button('', () => openMediaViewer(preview, items, i));
    preview.setAttribute('aria-label', `放大查看${item.alt}`);
    preview.append(img);
    const remove = button(
      `移除${item.alt}`,
      () => {
        draft.attachments.splice(i, 1);
        renderExtras();
      },
      'x',
      true
    );
    row.append(preview, remove);
    area.append(row);
  });
  if (items.length && state.model?.imageInput === 'no') {
    area.append(button('当前模型不支持图片，请更换模型。', () => $('modelButton').click()));
  }
  for (const failure of draft.imageErrors || []) {
    const row = createTextEl('div', failure.message, 'row state-err');
    const remove = () => {
      draft.imageErrors.splice(draft.imageErrors.indexOf(failure), 1);
      renderExtras();
    };
    row.append(
      button('重试', () => {
        remove();
        return attachImages([failure.file]);
      }),
      button('移除', remove)
    );
    area.append(row);
  }
  if (draft.context) {
    area.append(button('参考资料', editOptions, 'file-text'));
  }
  if (draft.schema) {
    area.append(button('JSON Schema', editOptions, 'code-xml'));
  }
  syncAttachmentControls();
}

function syncAttachmentControls() {
  const { locked, running } = runControlState();
  const disabled = locked || running || Boolean(draft?.reading);
  $('attach').disabled = disabled;
  for (const control of $('attachments').querySelectorAll('button')) {
    control.disabled = disabled;
  }
}

async function attachImages(files) {
  const owner = draft;
  const { locked, running } = runControlState();
  if (locked || running || owner.reading) {
    throw new Error('当前无法添加图片，请稍后重试。');
  }
  owner.reading = true;
  renderRunControls();
  try {
    for (const file of files) {
      try {
        const [image] = await readValidatedImageFiles([file], owner.attachments);
        owner.attachments.push(image);
      } catch (error) {
        owner.imageErrors ??= [];
        const reason = error instanceof DOMException ? '图片无法读取，请检查文件是否完整。' : error.message;
        owner.imageErrors.push({ file, message: `${file.name} · ${reason}` });
      }
    }
  } finally {
    owner.reading = false;
    if (owner === draft) {
      renderExtras();
      renderRunControls();
    }
  }
}
const dropArea = document.querySelector('main');
dropArea.addEventListener('dragover', (event) => {
  if (event.dataTransfer.types.includes('Files')) {
    event.preventDefault();
    event.dataTransfer.dropEffect = $('attach').disabled ? 'none' : 'copy';
  }
});
dropArea.addEventListener(
  'drop',
  action(async (event) => {
    if (event.dataTransfer.files.length) {
      event.preventDefault();
      await attachImages(Array.from(event.dataTransfer.files));
    }
  })
);
$('attach').onclick = () => $('upload').click();
$('upload').onchange = action(async (e) => {
  const files = Array.from(e.target.files);
  e.target.value = '';
  await attachImages(files);
});
promptField.onpaste = action(async (e) => {
  if (!e.clipboardData.files.length || state.streamRunId) {
    return;
  }
  e.preventDefault();
  await attachImages(Array.from(e.clipboardData.files));
});

function editOptions() {
  const context = field('参考资料 · 仅随本次运行发送', draft.context, true);
  const schema = field('结构化输出 · JSON Schema', draft.schema, true);
  schema.lastChild.className = 'mono';
  schema.lastChild.placeholder =
    '{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"],"additionalProperties":false}';
  sheet(
    '本次运行',
    context,
    schema,
    button(
      '应用',
      () => {
        const value = schema.lastChild.value.trim();
        if (value) {
          JSON.parse(value);
        }
        draft.context = context.lastChild.value.trim();
        draft.schema = value;
        renderExtras();
        $('sheet').close();
        promptField.focus();
      },
      'circle-check'
    )
  );
}
$('runSettings').onclick = editOptions;

const localCommands = new Map([
  ['tree', ['打开对话树 / 切换分支', () => openMainBranchTree()]],
  ['side', ['开启并发侧边对话（可附问题）', (arg) => openSideFromMain(arg)]],
  ['btw', ['同 /side，快速开启侧边对话', (arg) => openSideFromMain(arg)]],
  ['workspace', ['选择工作区', (path) => (path ? switchWorkspacePath(path) : $('btnAddWorkspace').click())]],
  ['files', ['查看文件', () => showTab('files')]],
  [
    'sessions',
    [
      '查看会话',
      () => {
        nav(true);
        $('sessionSearch').focus();
      },
    ],
  ],
  ['session', ['当前会话', () => setStatus(state.activeSessionId)]],
  ['new', ['新对话', () => newSession()]],
  ['use', ['按 ID 切换会话', (id) => (id ? selectSession(id) : $('resume').click())]],
  ['skills', ['管理技能', () => $('skills').click()]],
  [
    'skill_import',
    [
      '从对话提炼技能',
      () => setPrompt('请从当前对话提炼适用条件、步骤和验收方法，排除临时路径与凭证，用 skill_import 保存。'),
    ],
  ],
  ['compact', ['压缩上下文', () => $('btnCompact').click()]],
  ['cancel-compact', ['取消压缩', () => $('btnCancelCompact').click()]],
  ['tasks', ['查看任务', () => showTab('tasks')]],
  ['model', ['模型设置', () => $('modelButton').click()]],
  ['abort', ['中止运行', () => $('btnAbort').click()]],
]);

function tryRunLocalCommand(input) {
  const command = parseSlashCommand(input);
  if (!command || !localCommands.has(command.name)) {
    return null;
  }
  setPrompt('');
  return Promise.resolve(localCommands.get(command.name)[1](command.arg));
}

function canSendMessage() {
  const { locked, running } = runControlState();
  return !locked && !running && !draft.reading;
}

async function switchPromptMode(id, mode, version) {
  await post(sessionPath(id) + '/mode', { mode: mode[1] || mode[2] });
  if (version === state.selectionVersion) {
    await refreshCapabilities();
  }
}

function isCurrentPrompt(version, input) {
  return version === state.selectionVersion && promptField.value.trim() === input && canSendMessage();
}

function buildRunRequest(owner, input, existingUserMessageId) {
  if (!existingUserMessageId && owner.attachments.length && state.model.imageInput === 'no') {
    throw new Error('当前模型不支持图片，请更换模型或移除图片。');
  }
  const request = existingUserMessageId
    ? { existingUserMessageId }
    : {
        input,
        attachments: owner.attachments.map(({ mimeType, data }) => ({ mimeType, data })),
        context: owner.context || undefined,
        outputSchema: owner.schema ? { name: 'answer', schema: JSON.parse(owner.schema) } : undefined,
      };
  request.reasoningEffort = $('reasoning').value;
  if (!existingUserMessageId && owner.imageErrors?.length) {
    throw new Error('请先重试或移除无法读取的图片。');
  }
  return request;
}

function clearSubmittedDraft(id, owner, submittedText) {
  const currentText = owner === draft ? promptField.value : owner.text;
  if (currentText === submittedText) {
    drafts.delete(id);
    if (owner === draft) {
      draft = { text: '', attachments: [] };
      promptField.value = '';
      promptField.style.height = '';
      renderExtras();
    }
  }
}

function releaseSend(id, owner) {
  if (sending.get(id) === owner) {
    sending.delete(id);
    if (state.activeSessionId === id) {
      renderRunControls();
      if (!state.pendingQuestion) {
        promptField.focus();
      }
    }
  }
}

function requireRunReceipt(receipt) {
  if (!receipt || typeof receipt.runId !== 'string' || !receipt.runId.trim()) {
    throw Error('未能确认运行是否已开始，草稿已保留，请刷新会话核对运行状态');
  }
}

async function submitRun({ id, owner, request, input, submittedText, existingUserMessageId }) {
  sending.set(id, owner);
  renderRunControls();
  try {
    if (
      !existingUserMessageId &&
      input &&
      !state.snapshot.allMessages.length &&
      state.snapshot.session.title === '新对话'
    ) {
      await patchSession(id, { title: Array.from(input.replace(/\s+/g, ' ')).slice(0, 32).join('') });
      if (sending.get(id) !== owner) {
        return;
      }
    }
    const receipt = await post(sessionPath(id) + '/runs', request);
    requireRunReceipt(receipt);
    if (sending.get(id) !== owner) {
      return;
    }
    if (!existingUserMessageId) {
      clearSubmittedDraft(id, owner, submittedText);
    }
    if (state.activeSessionId === id && !state.streamRunId) {
      await refreshSessionSnapshot();
    }
  } catch (error) {
    if (sending.get(id) === owner && state.activeSessionId === id) {
      throw error;
    }
    console.error('发送消息失败', id, error);
  } finally {
    releaseSend(id, owner);
  }
}

async function send(existingUserMessageId) {
  const id = state.activeSessionId;
  let input = promptField.value.trim();
  const localResult = !existingUserMessageId && input ? tryRunLocalCommand(input) : null;
  if (localResult) {
    return localResult;
  }
  if (!canSendMessage()) {
    return;
  }
  $('commands').hidden = true;
  if (!existingUserMessageId && !input && !draft.attachments.length) {
    return;
  }
  const mode = !existingUserMessageId && input.match(MODE_SWITCH_PATTERN);
  if (mode) {
    const version = state.selectionVersion;
    await switchPromptMode(id, mode, version);
    if (!isCurrentPrompt(version, input)) {
      return;
    }
    input = input.slice(mode[0].length).trim();
    setPrompt(input);
    if (!input) {
      return;
    }
  }
  if (!state.model?.hasApiKey) {
    return $('modelButton').click();
  }
  const owner = draft;
  const request = buildRunRequest(owner, input, existingUserMessageId);
  return submitRun({ id, owner, request, input, existingUserMessageId, submittedText: promptField.value });
}

function chooseSkill(skill) {
  $('sheet').close();
  setPrompt('/' + skill.name + ' ' + promptField.value.replace(/^\/\S*\s*/, ''));
}
function showSkills() {
  const list = sheet('技能库');
  if (state.capabilities) {
    list.append(createSkillCounts(state.capabilities.skillCounts));
  }
  for (const skill of state.capabilities?.skills || []) {
    const item = button('/' + skill.name, () => chooseSkill(skill), 'book-open');
    list.append(item, createTextEl('div', (skill.loaded ? '已加载 · ' : '') + skill.description, 'muted'));
  }
  list.append(
    button(
      '导入技能',
      () => {
        $('sheet').close();
        setPrompt('请分析以下技能的内容和风险，使用 skill_import 导入：\n');
      },
      'plus'
    )
  );
}

$('modeButton').onclick = () => {
  const caps = state.capabilities;
  const version = state.selectionVersion;
  const list = sheet('切换模式');
  for (const mode of caps.modes) {
    const current = mode.id === caps.activeModeId;
    const item = button(
      mode.name,
      async () => {
        if (version !== state.selectionVersion) {
          return;
        }
        await post(sessionPath() + '/mode', { mode: mode.id });
        if (version === state.selectionVersion) {
          $('sheet').close();
          await refreshCapabilities();
        }
      },
      current ? 'circle-check' : 'arrow-up-right'
    );
    item.disabled = current;
    list.append(item, createTextEl('div', mode.description, 'muted'));
  }
};
function commandMenu() {
  const menu = $('commands');
  const input = promptField.value;
  menu.hidden = true;
  if (!/^\/\S*$/.test(input)) {
    return;
  }
  const commands = [
    ...(state.capabilities?.skills || []).map((skill) => [skill.name, skill.description, () => chooseSkill(skill)]),
    ...(state.capabilities
      ? [
          [
            'mode',
            '切换模式',
            () => {
              promptField.value = '';
              $('modeButton').click();
            },
          ],
        ]
      : []),
    ...Array.from(localCommands, ([name, [label, run]]) => [
      name,
      label,
      () => {
        setPrompt('');
        return run();
      },
    ]),
  ];
  menu.replaceChildren();
  for (const [name, description, run] of commands) {
    if (!name.includes(input.slice(1).toLowerCase())) {
      continue;
    }
    const item = button('/' + name, () => {
      menu.hidden = true;
      return run();
    });
    item.append(createTextEl('span', description, 'muted truncate'));
    menu.append(item);
  }
  menu.hidden = !menu.childElementCount;
  menu.firstChild?.classList.add('active');
}
$('slash').onclick = () => (promptField.value ? showSkills() : setPrompt('/'));
for (const starter of document.querySelectorAll('[data-prompt]')) {
  starter.onclick = () => setPrompt(starter.dataset.prompt);
}
promptField.oninput = () => {
  promptField.style.height = 'auto';
  promptField.style.height = promptField.scrollHeight + 'px';
  commandMenu();
};
promptField.onkeydown = (e) => {
  if (e.isComposing || e.shiftKey) {
    return;
  }
  if (!hintButton.hidden && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (e.key === 'Tab') {
      e.preventDefault();
      acceptSuggestion();
      return;
    }
    if (e.key === 'Escape') {
      dismissSuggestion();
      return;
    }
  }
  if (handleCommandKey(e)) {
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    $(state.streamRunId ? 'btnSteer' : 'btnSend').click();
  }
};

function handleCommandKey(e) {
  const menu = $('commands');
  if (menu.hidden) {
    return false;
  }
  const current = menu.querySelector('.active');
  if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
    e.preventDefault();
    const next =
      e.key === 'ArrowDown' ? current.nextSibling || menu.firstChild : current.previousSibling || menu.lastChild;
    current.classList.remove('active');
    next.classList.add('active');
    next.scrollIntoView({ block: 'nearest' });
    return true;
  }
  if (e.key === 'Enter' || e.key === 'Tab') {
    e.preventDefault();
    current.click();
    return true;
  }
  return false;
}
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('.composer-card')) {
    $('commands').hidden = true;
  }
});
