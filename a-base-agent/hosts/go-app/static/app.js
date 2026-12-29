for (const el of document.querySelectorAll('[data-icon]')) {
  el.prepend(icon(el.dataset.icon));
}
for (const el of document.querySelectorAll('[data-close]')) {
  el.onclick = () => el.closest('dialog').close();
}
for (const dialog of document.querySelectorAll('dialog')) {
  let pressedBackdrop = false;
  dialog.onclose = () => dialog.querySelector('[role=alert]')?.remove();
  dialog.addEventListener('pointerdown', (event) => {
    pressedBackdrop = event.target === dialog;
  });
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog && pressedBackdrop) {
      dialog.close();
    }
    pressedBackdrop = false;
  });
}
const small = matchMedia('(max-width: 760px)');
const narrow = matchMedia('(max-width: 1130px)');
const body = document.body;
function nav(open) {
  body.classList.toggle('left-open', open);
  if (open && small.matches) {
    body.classList.remove('right-open');
  }
}
function panel(open) {
  body.classList.toggle('right-open', open);
  if (open && small.matches) {
    nav(false);
  }
}
function resizePanels() {
  nav(!small.matches);
  panel(!narrow.matches);
}
small.onchange = narrow.onchange = resizePanels;
resizePanels();
$('hideLeft').onclick = () => nav(false);
$('showLeft').onclick = () => nav(true);
$('toggleRight').onclick = () => panel(!body.classList.contains('right-open'));
$('hideRight').onclick = () => panel(false);
$('shade').onclick = () => {
  if (small.matches) {
    nav(false);
  }
  if (narrow.matches) {
    panel(false);
  }
};
function theme(light) {
  body.classList.toggle('light', light);
  $('theme').replaceChildren(icon(light ? 'moon' : 'sun'));
  if (state.snapshot) {
    renderTimeline();
  }
  if (typeof sideState !== 'undefined' && sideState.open && sideState.snapshot) {
    renderSideTimeline();
  }
}
try {
  theme(localStorage.theme === 'light');
} catch (error) {
  theme(false);
  console.warn('无法读取主题', error);
}
$('theme').onclick = action(() => {
  theme(!body.classList.contains('light'));
  localStorage.theme = body.classList.contains('light') ? 'light' : 'dark';
});
for (const field of ['cfgProtocol', 'cfgModel', 'cfgBaseUrl']) {
  $(field).addEventListener('input', () => {
    $('cfgImages').value = '';
  });
}
$('btnAddWorkspace').onclick =
  $('btnOpenWorkspacePicker').onclick =
  $('btnOpenWorkspaceHeader').onclick =
    action(async () => {
      $('workspaceModal').showModal();
      await openWorkspaceBrowse('');
    });
$('btnBrowsePath').onclick = action(() => openWorkspaceBrowse($('wsPathInput').value.trim()));
$('wsPathInput').onkeydown = (e) => {
  if (e.key === 'Enter') {
    $('btnBrowsePath').click();
  }
};
$('btnParentDir').onclick = action(() => openWorkspaceBrowse(state.browseParentPath));
$('btnApplyWorkspace').onclick = action(async () => {
  await switchWorkspacePath($('wsPathInput').value);
  $('workspaceModal').close();
  showTab('files');
});
$('recentWorkspaceSelect').onchange = action(async (e) => {
  try {
    await switchWorkspacePath(e.target.value);
  } catch (error) {
    await loadWorkspace();
    throw error;
  }
});
$('fileFilterInput').oninput = renderWorkspaceFilesList;
$('cfgReasoning').replaceChildren(...Array.from($('reasoning').options, (o) => o.cloneNode(true)));
$('modelButton').onclick = $('btnOpenModelModal').onclick = action(async () => {
  $('modelModal').showModal();
  $('btnSaveModel').disabled = true;
  $('modelConfigStatus').textContent = '正在读取配置…';
  await loadHostConfig();
  $('modelConfigStatus').textContent = state.model.hasApiKey ? '已保存密钥' : '尚未配置密钥';
  $('btnSaveModel').disabled = false;
});
$('modelModal').addEventListener('close', () => {
  $('cfgApiKey').value = '';
  $('cfgFallbackApiKey').value = '';
});
$('modelForm').onsubmit = action(async (e) => {
  e.preventDefault();
  $('btnSaveModel').disabled = true;
  try {
    const fallbackModel = $('cfgFallback').value.trim();
    const result = await post('/api/host/config', {
      protocol: $('cfgProtocol').value,
      model: $('cfgModel').value.trim(),
      fallbackModel,
      fallbackProtocol: fallbackModel ? $('cfgFallbackProtocol').value : '',
      fallbackBaseUrl: fallbackModel ? $('cfgFallbackBaseUrl').value.trim() : '',
      fallbackApiKey: fallbackModel ? $('cfgFallbackApiKey').value.trim() : '',
      baseUrl: $('cfgBaseUrl').value.trim(),
      apiKey: $('cfgApiKey').value.trim(),
      reasoningEffort: $('cfgReasoning').value,
      contextWindow: Number($('cfgCtxWindow').value),
      maxOutputTokens: Number($('cfgMax').value),
      imageInput: $('cfgImages').value,
      autoCompactThreshold: Number($('cfgThreshold').value) / 100,
    });
    fillHostModel(result.model);
    $('modelModal').close();
    setStatus('已保存模型设置');
  } finally {
    $('btnSaveModel').disabled = false;
  }
});
$('btnNewSession').onclick = action(() => newSession());
$('sessionSearch').oninput = renderSessions;
$('resume').onclick = () => {
  const id = field('对话 ID');
  sheet(
    '打开对话',
    id,
    button('进入或新建', async () => {
      const value = id.lastChild.value.trim();
      if (!value) {
        throw Error('请输入对话 ID');
      }
      if (state.sessions.some((s) => s.id === value)) {
        await selectSession(value);
      } else {
        await newSession(value);
      }
      $('sheet').close();
    })
  );
};
$('btnSend').onclick = action(() => send());
$('btnSteer').onclick = () => submitSteering(false);
$('btnInterrupt').onclick = () => submitSteering(true);
$('btnAbort').onclick = async () => {
  const runId = state.streamRunId;
  const version = state.selectionVersion;
  if (!runId) {
    return;
  }
  const isCurrent = () => version === state.selectionVersion && runId === state.streamRunId;
  try {
    await api('/api/host/runs/' + encodeURIComponent(runId) + '/abort', { method: 'POST' });
    if (isCurrent()) {
      setStatus('已发送中止请求');
    }
  } catch (err) {
    if (isCurrent()) {
      setStatus('中止失败: ' + err.message);
    }
  }
};

$('btnCompact').onclick = async () => {
  if (!state.activeSessionId || state.compacting || state.streamRunId) {
    return;
  }
  const sessionId = state.activeSessionId;
  const version = state.selectionVersion;
  const requestVersion = ++state.compactionRequestVersion;
  const isCurrent = () => version === state.selectionVersion && requestVersion === state.compactionRequestVersion;
  state.sessionUpdateVersion++;
  state.compacting = true;
  state.compactionProgress = null;
  state.compactionError = null;
  renderRunControls();
  try {
    setStatus('正在调用模型生成压缩摘要...');
    const res = await api(sessionPath(sessionId) + '/compact', { method: 'POST' });
    if (!isCurrent()) {
      return;
    }
    applyCompactionSuccess(res);
    const card = $('compactionSummaryCard');
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    await refreshSessionSnapshot();
  } catch (err) {
    if (!isCurrent()) {
      return;
    }
    applyCompactionFailure({ code: err.code || 'COMPACTION_FAILED', message: err.message });
  }
};

$('btnCancelCompact').onclick = async () => {
  const sessionId = state.activeSessionId;
  const operationId = state.compactionProgress?.operationId;
  const version = state.selectionVersion;
  if (!sessionId || !operationId) {
    return;
  }
  const isCurrent = () => version === state.selectionVersion && operationId === state.compactionProgress?.operationId;
  try {
    await api(sessionPath(sessionId) + '/compact/cancel', {
      method: 'POST',
      body: JSON.stringify({ operationId }),
    });
    if (isCurrent()) {
      setStatus('已请求取消压缩，等待模型收尾');
    }
  } catch (error) {
    if (isCurrent()) {
      setStatus('取消压缩失败: ' + error.message);
    }
  }
};

$('btnRefreshAll').onclick = action(async () => {
  await Promise.all([refreshSessionSnapshot(), loadWorkspace()]);
});
document.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]')) {
    return;
  }
  if (e.key === 'Escape') {
    if (!$('commands').hidden) {
      $('commands').hidden = true;
    } else {
      $('shade').click();
    }
  }
  if (!(e.ctrlKey || e.metaKey)) {
    return;
  }
  if (e.key.toLowerCase() === 'k') {
    e.preventDefault();
    nav(true);
    $('sessionSearch').focus();
  }
  if (e.key.toLowerCase() === 'i') {
    e.preventDefault();
    $('btnNewSession').click();
  }
});
showTab('context', false);
initBranchTreeModal();
initSidePane();
for (const init of [loadHostConfig, loadSessions]) {
  init().catch(report);
}
