async function loadHostConfig() {
  const cfg = await api('/api/host/config');
  fillHostModel(cfg.model || {});
}

function fillHostModel(m) {
  fillPrimaryModel(m);
  fillFallbackModel(m);
  $('modelSummaryPrimary').textContent = m.model || '选择模型';
  if (!state.model || state.model.reasoningEffort !== m.reasoningEffort) {
    $('reasoning').value = m.reasoningEffort || 'off';
  }
  state.model = m;
  $('cfgImages').value = m.imageInput || '';
  if (draft) {
    renderExtras();
  }
  renderInspector();
}

function fillPrimaryModel(m) {
  $('cfgProtocol').value = m.protocol || '';
  $('cfgModel').value = m.model || '';
  $('cfgBaseUrl').value = m.baseUrl || '';
  $('cfgReasoning').value = m.reasoningEffort || 'off';
  $('cfgCtxWindow').value = m.contextWindow || '';
  $('cfgApiKey').value = '';
  $('cfgApiKey').placeholder = m.hasApiKey ? '已保存密钥，留空继续使用' : '输入模型 API Key';
  $('cfgMax').value = m.maxOutputTokens || '';
  $('cfgThreshold').value = m.autoCompactThreshold ? +(m.autoCompactThreshold * 100).toFixed(6) : '';
}

function fillFallbackModel(m) {
  $('cfgFallback').value = m.fallbackModel || '';
  $('cfgFallbackProtocol').value = m.fallbackProtocol || '';
  $('cfgFallbackBaseUrl').value = m.fallbackBaseUrl || '';
  $('cfgFallbackApiKey').value = '';
  $('cfgFallbackApiKey').placeholder = m.hasFallbackApiKey ? '已保存备用密钥，留空继续使用' : '留空跟随主模型密钥';
}

function renderWorkspaceSnapshot(snap) {
  const wsDir = snap.workspaceDir || '未关联工作区';
  state.workspaceDir = wsDir;
  $('workspaceDirLabel').textContent = wsDir;
  const parts = wsDir.replace(/\\/g, '/').split('/').filter(Boolean);
  $('headerWorkspaceLabel').textContent = parts.at(-1) || wsDir;
  $('headerWorkspaceLabel').title = wsDir;

  const shellInfo = snap.defaultShell ? `${snap.os || ''} · ${snap.defaultShell} · UTF-8` : 'UTF-8';
  $('hostEnvSummary').textContent = shellInfo;

  state.recentWorkspaces = Array.isArray(snap.recentWorkspaces) ? snap.recentWorkspaces : [wsDir];
  const recentSel = $('recentWorkspaceSelect');
  recentSel.replaceChildren();
  for (const dir of state.recentWorkspaces) {
    const opt = document.createElement('option');
    opt.value = dir;
    opt.textContent = dir === wsDir ? `当前: ${dir}` : dir;
    if (dir === wsDir) {
      opt.selected = true;
    }
    recentSel.appendChild(opt);
  }

  state.workspaceFiles = snap.files || [];
  state.workspaceTruncated = Boolean(snap.filesTruncated);
  renderWorkspaceFilesList();

  if (snap.error) {
    $('workspaceFiles').textContent = snap.error;
  }
}

function renderWorkspaceFilesList() {
  const filesEl = $('workspaceFiles');
  filesEl.replaceChildren();
  const filter = $('fileFilterInput').value.trim().toLowerCase();
  const filtered = filter
    ? state.workspaceFiles.filter((f) => f.path.toLowerCase().includes(filter))
    : state.workspaceFiles;

  $('filesCountLabel').textContent = state.workspaceTruncated ? `(${filtered.length}+)` : `(${filtered.length})`;

  if (filtered.length === 0) {
    filesEl.textContent = filter ? '无匹配文件' : '工作区为空';
    return;
  }

  for (const f of filtered) {
    const row = document.createElement('button');
    row.className = 'file-row';
    row.title = '引用路径 ' + f.path;
    row.onclick = () => {
      const input = $('promptInput');
      setPrompt(input.value + (input.value ? ' ' : '') + f.path);
    };
    row.append(
      icon(f.isDir ? 'folder' : 'file-text'),
      createTextEl('span', f.path, 'truncate'),
      createTextEl('span', f.isDir ? '' : f.size + ' B', 'muted num')
    );
    filesEl.append(row);
  }
}

async function loadWorkspace() {
  const version = ++state.workspaceVersion;
  try {
    const snap = await api(
      '/api/host/workspace?sessionId=' +
        encodeURIComponent(
          state.snapshot?.session?.subagent?.rootSessionId ||
            state.snapshot?.session?.side?.rootSessionId ||
            state.activeSessionId ||
            ''
        )
    );
    if (version !== state.workspaceVersion) {
      return;
    }
    renderWorkspaceSnapshot(snap);
  } catch (err) {
    if (version === state.workspaceVersion) {
      setStatus('刷新工作区失败: ' + err.message);
    }
  }
}

async function switchWorkspacePath(nextPath) {
  const target = (nextPath || '').trim();
  if (!target) {
    throw Error('请输入工作区路径');
  }
  const snap = await api('/api/host/workspace', {
    method: 'POST',
    body: JSON.stringify({ path: target }),
  });
  state.directory = await api('/api/host/workspaces');
  const current = state.sessions.find((s) => spaceOf(s) === snap.workspaceId);
  if (current) {
    await selectSession(current.id);
  } else {
    await newSession(undefined, snap.workspaceId);
  }
}

async function openWorkspaceBrowse(pathArg) {
  const query = pathArg ? '?path=' + encodeURIComponent(pathArg) : '';
  const data = await api('/api/host/workspace/browse' + query);
  $('wsPathInput').value = data.currentPath || '';
  state.browseParentPath = data.parentPath || '';
  $('btnParentDir').disabled = !state.browseParentPath;

  const rootsBar = $('wsRootsBar');
  rootsBar.replaceChildren();
  for (const root of data.roots || []) {
    const btn = createTextEl('button', root, 'sm mono');
    btn.onclick = action(() => openWorkspaceBrowse(root));
    rootsBar.appendChild(btn);
  }

  const dirList = $('wsDirList');
  dirList.replaceChildren();
  const dirs = data.dirs || [];
  if (dirs.length === 0) {
    dirList.appendChild(createTextEl('div', '此目录下无子文件夹', 'muted'));
  } else {
    for (const d of dirs) {
      const item = document.createElement('button');
      item.className = 'dir-item';
      item.appendChild(createTextEl('span', '▸', 'muted'));
      item.appendChild(createTextEl('span', d.name, 'truncate'));
      item.onclick = action(() => openWorkspaceBrowse(d.path));
      dirList.appendChild(item);
    }
  }

  const recentSec = $('wsRecentSection');
  const recentBar = $('wsRecentBar');
  recentBar.replaceChildren();
  const recents = data.recentWorkspaces || [];
  if (recents.length > 0) {
    recentSec.style.display = 'block';
    for (const dir of recents) {
      const btn = createTextEl('button', dir, 'sm mono');
      btn.onclick = () => {
        $('wsPathInput').value = dir;
        void openWorkspaceBrowse(dir).catch(report);
      };
      recentBar.appendChild(btn);
    }
  } else {
    recentSec.style.display = 'none';
  }
}
