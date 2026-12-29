function renderQuestionCard({ container, pending, target, focusTarget, onResolved, onErrorRefresh }) {
  if (!pending) {
    if (!container.hidden) {
      const restoreFocus = container.contains(document.activeElement);
      container.hidden = true;
      container.replaceChildren();
      delete container.dataset.questionId;
      if (restoreFocus) {
        focusTarget.focus({ preventScroll: true });
      }
    }
    return;
  }
  // 快照对齐同一个问题时保留尚未提交的选择和自填内容。
  if (container.dataset.questionId === pending.questionId) {
    return;
  }
  const form = document.createElement('form');
  form.tabIndex = -1;
  form.setAttribute('aria-label', pending.question);
  const choices = document.createElement('fieldset');
  const heading = createTextEl('legend', pending.question);
  heading.setAttribute('aria-live', 'polite');
  choices.append(heading, createTextEl('div', pending.multiple ? '可多选' : '请选择一项', 'muted'));

  function addChoice(label, description) {
    const row = createTextEl('label', '', 'question-choice');
    const input = document.createElement('input');
    input.type = pending.multiple ? 'checkbox' : 'radio';
    input.name = 'choice';
    const copy = createTextEl('span', label);
    if (description) {
      copy.append(createTextEl('small', description));
    }
    row.append(input, copy);
    choices.append(row);
    return input;
  }
  const inputs = (pending.options || []).map((item) => addChoice(item.label, item.description));
  const own = addChoice('自行填写');
  const text = document.createElement('textarea');
  text.setAttribute('aria-label', '自己的回答');
  text.rows = 2;
  text.maxLength = 2000;
  text.hidden = true;
  choices.append(text);

  const footer = createTextEl('div', '', 'question-actions row');
  const deadline = new Date(pending.expiresAt).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const skip = createTextEl('button', '跳过');
  skip.type = 'button';
  const submit = createTextEl('button', '提交回答', 'primary');
  submit.type = 'submit';
  submit.disabled = true;
  footer.append(createTextEl('span', `${deadline} 前未回答将自动继续`, 'muted'), skip, submit);
  const error = createTextEl('div', '', 'state-err');
  error.setAttribute('role', 'alert');
  const body = document.createElement('div');
  body.className = 'question-body';
  body.append(choices);
  form.append(body, error, footer);

  const update = () => {
    text.hidden = !own.checked;
    submit.disabled = own.checked ? !text.value.trim() : !inputs.some((item) => item.checked);
    error.textContent = '';
  };
  choices.onchange = update;
  text.oninput = update;
  own.onchange = () => {
    update();
    if (own.checked) {
      text.focus();
    }
  };

  async function sendAnswer(answer) {
    if (choices.disabled || target.pendingQuestion?.questionId !== pending.questionId) {
      return;
    }
    if (form.contains(document.activeElement)) {
      form.focus({ preventScroll: true });
    }
    choices.disabled = skip.disabled = submit.disabled = true;
    const activeButton = answer.skip ? skip : submit;
    const label = activeButton.textContent;
    activeButton.textContent = '提交中…';
    const current = () => form.isConnected && target.pendingQuestion?.questionId === pending.questionId;
    try {
      await post('/api/host/runs/' + encodeURIComponent(pending.runId) + '/answer', {
        questionId: pending.questionId,
        answer,
      });
      if (current()) {
        target.sessionUpdateVersion++;
        target.pendingQuestion = null;
        onResolved();
      }
    } catch (err) {
      if (!current()) {
        return;
      }
      choices.disabled = skip.disabled = false;
      activeButton.textContent = label;
      update();
      error.textContent = err.code ? err.message : '提交失败，请检查连接后重试。';
      if (document.activeElement === form) {
        activeButton.focus({ preventScroll: true });
      }
      if (err.status === 404 || err.status === 409) {
        onErrorRefresh();
      }
    }
  }
  skip.onclick = () => sendAnswer({ skip: true });
  form.onsubmit = (event) => {
    event.preventDefault();
    if (!submit.disabled) {
      void sendAnswer({
        selected: inputs.flatMap((item, i) => (item.checked ? [i] : [])),
        ...(own.checked ? { text: text.value.trim() } : {}),
      });
    }
  };
  container.dataset.questionId = pending.questionId;
  container.replaceChildren(form);
  container.hidden = false;
  if (document.activeElement === document.body || (document.activeElement === focusTarget && !focusTarget.value)) {
    (inputs[0] || own).focus({ preventScroll: true });
  }
}

function renderQuestion() {
  renderQuestionCard({
    container: $('questionContainer'),
    pending: state.pendingQuestion,
    target: state,
    focusTarget: promptField,
    onResolved: () => {
      renderRunControls();
      renderStreamingDraft();
    },
    onErrorRefresh: () => {
      void refreshSessionSnapshot();
    },
  });
}
