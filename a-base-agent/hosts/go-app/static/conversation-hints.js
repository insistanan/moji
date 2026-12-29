// 下一步建议在运行完成时生成；对话概要在会话空闲满阈值后单独生成，按分支叶子缓存。
const SUMMARY_IDLE_MS = 180_000;
const hintsToggle = $('enableHints');
const hintButton = $('useSuggestion');
const overview = $('conversationOverview');
let hintsView;
let completedForHints;
try {
  hintsToggle.checked = localStorage.getItem('seed.conversationHints') !== 'off';
} catch (error) {
  console.warn('无法读取对话建议设置', error);
}

function lastIdleTimestamp(last) {
  const run = state.snapshot?.runs?.find((item) => item.id === last.runId);
  return run?.endedAt ?? last.createdAt ?? 0;
}

function clearConversationHints() {
  if (hintsView?.summaryTimer) {
    clearTimeout(hintsView.summaryTimer);
  }
  hintsView?.controller.abort();
  hintsView = null;
  dismissSuggestion();
  overview.hidden = true;
  overview.open = false;
  $('overviewText').textContent = '';
  $('overviewPreview').textContent = '';
}

function dismissSuggestion() {
  if (hintsView) {
    hintsView.dismissed = true;
  }
  if (!hintButton.hidden) {
    if (promptField.placeholder === hintButton.title) {
      promptField.placeholder = emptyPrompt;
    }
    hintButton.hidden = true;
    hintButton.title = '';
  }
}

function acceptSuggestion() {
  if (hintButton.hidden || promptField.value || promptField.disabled) {
    return;
  }
  setPrompt(hintButton.title);
}

function applyHintsResult(view, hints) {
  if (hints.summary) {
    view.summaryReady = true;
    $('overviewPreview').textContent = hints.summary;
    $('overviewText').textContent = hints.summary;
    overview.hidden = false;
  }
  if (hints.suggestion && !view.dismissed && !hasPromptDraft()) {
    hintButton.title = hints.suggestion;
    hintButton.hidden = false;
    promptField.placeholder = hints.suggestion;
  }
}

function scheduleIdleSummary(view) {
  if (
    !view ||
    view !== hintsView ||
    view.controller.signal.aborted ||
    view.summaryReady ||
    view.summaryRequested ||
    !hintsToggle.checked ||
    !view.lastActiveAt ||
    document.hidden
  ) {
    return;
  }
  const remaining = view.lastActiveAt + SUMMARY_IDLE_MS - Date.now();
  if (remaining <= 0) {
    view.summaryRequested = true;
    void fetchConversationHints(view, { cachedOnly: false, kind: 'summary' });
    return;
  }
  if (view.summaryTimer) {
    clearTimeout(view.summaryTimer);
  }
  view.summaryTimer = setTimeout(() => {
    view.summaryTimer = null;
    scheduleIdleSummary(view);
  }, remaining);
}

function renderConversationHints() {
  const { running, locked } = runControlState();
  const last = state.snapshot?.activeBranch?.at(-1);
  if (running || locked || !hintsToggle.checked || last?.role !== 'assistant' || !last.runId) {
    clearConversationHints();
    return;
  }
  const leaf = last.id;
  const generate = completedForHints === last.runId;
  if (generate) {
    completedForHints = undefined;
  }
  const lastActiveAt = lastIdleTimestamp(last);
  if (hintsView?.leaf !== leaf || generate) {
    clearConversationHints();
    const view = {
      leaf,
      controller: new AbortController(),
      dismissed: Boolean(hasPromptDraft()),
      summaryTimer: null,
      summaryRequested: false,
      summaryReady: false,
      lastActiveAt,
    };
    hintsView = view;
    if (generate) {
      void fetchConversationHints(view, { cachedOnly: false, kind: 'suggestion' });
      scheduleIdleSummary(view);
    } else {
      void fetchConversationHints(view, { cachedOnly: true }).then((ok) => {
        if (ok) {
          scheduleIdleSummary(view);
        }
      });
    }
  } else if (lastActiveAt > hintsView.lastActiveAt) {
    hintsView.lastActiveAt = lastActiveAt;
    scheduleIdleSummary(hintsView);
  }
  if (hasPromptDraft()) {
    dismissSuggestion();
  }
  if (!hintButton.hidden) {
    promptField.placeholder = hintButton.title;
  }
}

async function fetchConversationHints(view, options) {
  const { signal } = view.controller;
  const body = { leaf: view.leaf, cachedOnly: options.cachedOnly };
  if (options.kind) {
    body.kind = options.kind;
  }
  try {
    const hints = await api(sessionPath() + '/hints', {
      method: 'POST',
      signal,
      body: JSON.stringify(body),
    });
    if (signal.aborted || view !== hintsView || hints.leaf !== state.snapshot?.activeBranch?.at(-1)?.id) {
      return false;
    }
    applyHintsResult(view, hints);
    return true;
  } catch (error) {
    if (!signal.aborted && error.status !== 409) {
      console.warn('读取对话建议失败', error);
    }
    return false;
  }
}

hintButton.onclick = acceptSuggestion;
promptField.addEventListener('input', dismissSuggestion);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && hintsView) {
    scheduleIdleSummary(hintsView);
  }
});
hintsToggle.onchange = () => {
  renderRunControls();
  try {
    localStorage.setItem('seed.conversationHints', hintsToggle.checked ? 'on' : 'off');
  } catch (error) {
    console.warn('无法保存对话建议设置', error);
  }
};
