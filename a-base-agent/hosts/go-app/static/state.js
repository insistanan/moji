const SESSION_STORAGE_KEY = 'go_host_active_session_id';

const state = {
  sessions: [],
  activeSessionId: null,
  snapshot: null,
  workspaceFiles: [],
  workspaceTruncated: false,
  workspaceDir: '',
  workspaceVersion: 0,
  recentWorkspaces: [],
  streamText: '',
  streamThinking: '',
  streamRunId: null,
  streamTurnIndex: 0,
  steeringQueue: [],
  steeringQueryVersion: 0,
  steeringEdit: null,
  unsentSteering: new Map(),
  steeringSubmitting: false,
  sessionUpdateVersion: 0,
  taskQueryVersion: 0,
  interrupting: false,
  showCompactedHistory: false,
  activeTools: [],
  pendingApproval: null,
  pendingQuestion: null,
  completedReplies: new Map(),
  lastRunError: null,
  compacting: false,
  compactionProgress: null,
  selectionVersion: 0,
  compactionRequestVersion: 0,
  compactionMeta: null,
  compactionError: null,
  expandCompactionSummary: false,
  sse: null,
  deletingSessionId: null,
  browseParentPath: '',
};

const $ = (id) => document.getElementById(id);

function createTextEl(tag, text, className) {
  const el = document.createElement(tag);
  if (className) {
    el.className = className;
  }
  el.textContent = text == null ? '' : String(text);
  return el;
}

function persistActiveSessionId(id) {
  try {
    const url = new URL(window.location.href);
    if (id) {
      url.searchParams.set('session', id);
    } else {
      url.searchParams.delete('session');
    }
    window.history.replaceState(null, '', url.toString());
  } catch (error) {
    console.warn('无法更新对话地址', error);
  }
  try {
    if (id) {
      localStorage.setItem(SESSION_STORAGE_KEY, id);
    } else {
      localStorage.removeItem(SESSION_STORAGE_KEY);
    }
  } catch (error) {
    console.warn('无法记住当前对话', error);
  }
}

function getPreferredSessionId() {
  try {
    const fromUrl = new URLSearchParams(window.location.search).get('session');
    if (fromUrl && fromUrl.trim()) {
      return fromUrl.trim();
    }
    const fromStorage = localStorage.getItem(SESSION_STORAGE_KEY);
    if (fromStorage && fromStorage.trim()) {
      return fromStorage.trim();
    }
  } catch (error) {
    console.warn('无法读取上次对话', error);
  }
  return null;
}

async function api(path, options = {}) {
  const resp = await fetch(path, {
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    ...options,
  });
  const text = await resp.text();
  const request = `${options.method || 'GET'} ${resp.url || new URL(path, window.location.href).href}`;
  const responseError = (message, code = '') => {
    const err = new Error(message);
    err.status = resp.status;
    err.code = code;
    return err;
  };
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    const detail = resp.ok ? '返回无效 JSON' : '请求失败';
    throw responseError(`${request} ${detail}（HTTP ${resp.status}）`);
  }
  if (!resp.ok) {
    throw responseError(data?.error || `${request} 请求失败（HTTP ${resp.status}）`, data?.code);
  }
  return data;
}

function setStatus(msg) {
  $('statusLine').textContent = msg;
}

const sessionPath = (id = state.activeSessionId) => '/api/host/sessions/' + encodeURIComponent(id);
const post = (path, data = {}) => api(path, { method: 'POST', body: JSON.stringify(data) });

function hasPromptDraft() {
  return Boolean(
    promptField.value ||
      draft?.reading ||
      draft?.attachments.length ||
      draft?.imageErrors?.length ||
      draft?.context ||
      draft?.schema
  );
}

function report(error) {
  const dialog = document.querySelector('dialog[open]');
  if (!dialog) {
    return setStatus(error.message);
  }
  let alert = dialog.querySelector('[role=alert]');
  if (!alert) {
    alert = createTextEl('p', '', 'state-err');
    alert.setAttribute('role', 'alert');
    dialog.append(alert);
  }
  alert.textContent = error.message;
}

function action(handler) {
  return async (event) => {
    try {
      await handler(event);
    } catch (error) {
      report(error);
    }
  };
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '/assets/vendor/lucide.svg#' + name);
  svg.append(use);
  return svg;
}

function button(text, handler, glyph, iconOnly = false) {
  const b = createTextEl('button', iconOnly ? '' : text, iconOnly ? 'icon' : '');
  if (glyph) {
    b.prepend(icon(glyph));
  }
  b.type = 'button';
  b.title = text;
  if (iconOnly) {
    b.setAttribute('aria-label', text);
  }
  b.onclick = action(handler);
  return b;
}

function sheet(title, ...nodes) {
  $('sheetTitle').textContent = title;
  $('sheetBody').replaceChildren(...nodes);
  $('sheet').querySelector('[role=alert]')?.remove();
  $('sheet').showModal();
  return $('sheetBody');
}

function field(label, value, multiline = false) {
  const container = createTextEl('label', label);
  const input = document.createElement(multiline ? 'textarea' : 'input');
  input.value = value ?? '';
  container.append(input);
  return container;
}
