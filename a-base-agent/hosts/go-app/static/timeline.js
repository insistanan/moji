function runControlState() {
  const running = Boolean(state.streamRunId || state.snapshot?.activeOperation === 'run');
  const compacting = state.compacting || state.snapshot?.activeOperation === 'compact';
  const managed = Boolean(state.snapshot?.session?.subagent);
  const locked = !state.snapshot || managed || sending.has(state.activeSessionId) || compacting || state.interrupting;
  return { running, compacting, managed, locked };
}

function waitingLabel() {
  if (state.pendingApproval) {
    return '等待审批';
  }
  return state.pendingQuestion ? '等待回答' : '';
}

function renderRunControls() {
  renderQuestion();
  const { running, compacting, managed, locked } = runControlState();
  const badge = $('runStateBadge');
  if (compacting) {
    const progress = state.compactionProgress;
    const phases = {
      preparing: '准备历史',
      waiting_shadow: '等待预计算',
      waiting_first_output: '等待模型首段输出',
      summarizing: '生成摘要',
      retrying: '重试请求',
      committing: '保存摘要',
    };
    badge.textContent = progress
      ? `${phases[progress.phase] || progress.phase} · ${Math.floor(progress.elapsedMs / 1000)} 秒 · ${progress.summaryChars} 字`
      : '正在请求压缩...';
    badge.className = 'state-warn';
  } else if (state.interrupting) {
    badge.textContent = '正在切换到新消息…';
    badge.className = 'state-warn';
  } else if (running) {
    badge.textContent = waitingLabel() || `运行中 · 第 ${state.streamTurnIndex + 1} 轮`;
    badge.className = 'state-warn';
  } else {
    badge.textContent = '空闲';
    badge.className = 'state-ok';
  }
  $('btnSend').hidden = running;
  $('btnSend').disabled = locked || Boolean(draft?.reading);
  syncAttachmentControls();
  $('btnSteer').hidden = !running || managed;
  $('btnInterrupt').hidden = (!running && !state.interrupting) || managed;
  promptField.disabled = locked;
  promptField.placeholder = managed ? '子代理对话仅供查看' : running ? '输入插话，按 Enter 排队…' : emptyPrompt;
  for (const insert of document.querySelectorAll('.choice-insert')) {
    insert.disabled = !canInsertChoice();
  }
  renderConversationHints();
  for (const id of ['runSettings', 'reasoning', 'modeButton']) {
    $(id).disabled = locked || running;
  }
  renderApprovalMode();
  $('modeButton').disabled ||= !state.capabilities;
  $('slash').disabled = locked;
  $('btnInterrupt').disabled = locked || state.steeringSubmitting;
  $('btnSteer').disabled = locked || state.steeringSubmitting;
  $('btnAbort').hidden = !running;
  $('btnAbort').disabled = state.interrupting;
  $('btnCancelCompact').hidden = !compacting || running;
  $('btnCancelCompact').disabled = !state.compactionProgress?.operationId;
  const btnCompact = $('btnCompact');
  if (btnCompact) {
    btnCompact.disabled = locked || running || !(state.snapshot?.activeBranch?.length ?? 0);
    btnCompact.textContent = compacting ? '压缩中…' : '压缩上下文';
  }
}

function buildCompactionSummaryCard(summaryText, untilId) {
  const visibleSummary = summaryText
    .replace(/\n*\[GOVERNANCE_DELTA\][^\r\n]*\[\/GOVERNANCE_DELTA\]\s*$/u, '')
    .trimEnd();
  const card = document.createElement('div');
  card.id = 'compactionSummaryCard';
  card.className = 'compaction-card';

  const head = document.createElement('div');
  head.className = 'compaction-card-head';
  head.appendChild(createTextEl('span', '上下文压缩摘要（后续推理以此替代更早历史）', 'compaction-card-title'));

  const right = document.createElement('div');
  right.className = 'row';
  const metaParts = [];
  if (untilId) {
    metaParts.push('节点 ' + String(untilId).slice(0, 8));
  }
  const meta = state.compactionMeta;
  if (meta && (!untilId || meta.untilMessageId === untilId)) {
    if (meta.estimatedTokensBefore != null && meta.estimatedTokensAfter != null) {
      metaParts.push(`估算 ${meta.estimatedTokensBefore} → ${meta.estimatedTokensAfter} tok`);
    }
    if (meta.durationMs != null) {
      metaParts.push(`${(meta.durationMs / 1000).toFixed(1)} 秒`);
    }
    if (meta.compactedCount != null) {
      metaParts.push(`本次覆盖 ${meta.compactedCount} 条`);
    }
    if (meta.keptTailCount != null) {
      metaParts.push(`保留原文 ${meta.keptTailCount} 条`);
    }
    if (meta.usage?.outputTokens) {
      metaParts.push(`生成用量 ${meta.usage.outputTokens} 输出 token`);
    }
  }
  if (metaParts.length > 0) {
    right.appendChild(createTextEl('span', metaParts.join(' · '), 'compaction-card-meta'));
  }
  const btnCopy = copyTextButton('复制摘要', visibleSummary, false, () => setStatus('已复制压缩摘要文本'));
  btnCopy.classList.add('ghost', 'sm');
  right.appendChild(btnCopy);
  head.appendChild(right);
  card.appendChild(head);

  const det = document.createElement('details');
  det.className = 'compaction-details';
  det.open = Boolean(state.expandCompactionSummary);
  det.ontoggle = () => {
    state.expandCompactionSummary = det.open;
  };
  det.appendChild(createTextEl('summary', `查看压缩摘要（${visibleSummary.length} 字符）`));
  const body = createTextEl('div', '', 'compaction-summary-body');
  renderMarkdown(body, visibleSummary, { phase: 'summary' });
  det.appendChild(body);
  card.appendChild(det);
  return card;
}

let timelineLifetime = new AbortController();

function timelineAnchor() {
  const scroll = $('timelineScroll');
  if (scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 90) {
    return () => {
      scroll.scrollTop = scroll.scrollHeight;
    };
  }
  const top = scroll.getBoundingClientRect().top;
  const messages = () => $('timeline').querySelectorAll('[data-message]');
  const current = Array.from(messages()).find((node) => node.getBoundingClientRect().bottom > top);
  const offset = current?.getBoundingClientRect().top;
  return () => {
    if (current) {
      const anchor = current.isConnected
        ? current
        : Array.from(messages()).find((node) => node.dataset.message === current.dataset.message);
      if (anchor) {
        scroll.scrollTop += anchor.getBoundingClientRect().top - offset;
      }
    }
  };
}

function renderTimeline() {
  const restore = timelineAnchor();
  const el = $('timeline');
  const viewer = document.querySelector('dialog.media-viewer[open]');
  const focused = document.activeElement;
  const block = focused?.closest('[data-key], [data-message]');
  const controls = 'button, input, [tabindex], a, summary';
  const focusIndex = block && Array.from(block.querySelectorAll(controls)).indexOf(focused);
  timelineLifetime.abort();
  diagrams.reset(state.activeSessionId);
  timelineLifetime = new AbortController();
  el.replaceChildren();

  const sessionObj = state.snapshot?.session;
  const summaryText = sessionObj?.contextSummary || '';
  const summaryUntilId = sessionObj?.contextSummaryUntilId || '';
  const branch = (state.snapshot?.activeBranch || []).filter((m) => !isModeSwitchMessage(m));
  const visible = branch.filter((m) => m.role !== 'system');
  const untilVisibleIdx = summaryText && summaryUntilId ? visible.findIndex((m) => m.id === summaryUntilId) : -1;
  const hasActiveSummaryOnBranch = Boolean(
    summaryText && summaryUntilId && branch.some((m) => m.id === summaryUntilId)
  );

  const empty =
    !visible.length && !state.streamRunId && !state.lastRunError && !state.compactionError && !hasActiveSummaryOnBranch;
  document.querySelector('main').classList.toggle('welcome', empty);
  if (empty) {
    viewer?.restoreTrigger?.(el);
    return;
  }

  if (hasActiveSummaryOnBranch && untilVisibleIdx >= 0) {
    const toggle = createTextEl(
      'button',
      `${state.showCompactedHistory ? '收起' : '展开'}已压缩原文（${untilVisibleIdx + 1} 条）`,
      'ghost sm compacted-toggle'
    );
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(state.showCompactedHistory));
    toggle.onclick = () => {
      state.showCompactedHistory = !state.showCompactedHistory;
      renderTimeline();
      el.querySelector('.compacted-toggle')?.focus({ preventScroll: true });
    };
    el.appendChild(toggle);
  }
  if (hasActiveSummaryOnBranch && (untilVisibleIdx < 0 || !state.showCompactedHistory)) {
    el.appendChild(buildCompactionSummaryCard(summaryText, summaryUntilId));
  }

  const imageAliases = indexBranchImages(branch);
  const firstVisible = state.showCompactedHistory ? 0 : untilVisibleIdx + 1;
  for (let i = firstVisible; i < visible.length; i++) {
    const msg = visible[i];
    const isCompactedMsg = untilVisibleIdx >= 0 && i <= untilVisibleIdx;
    const box = document.createElement('div');
    box.dataset.message = msg.id;

    const drafts = failedReplyGroup(visible, i, untilVisibleIdx);
    if (drafts) {
      i += drafts.length - 1;
      box.className = 'msg assistant' + (isCompactedMsg ? ' compacted' : '');
      box.append(renderFailedReplies(drafts));
      el.appendChild(box);
      if (hasActiveSummaryOnBranch && i === untilVisibleIdx) {
        el.appendChild(buildCompactionSummaryCard(summaryText, summaryUntilId));
      }
      continue;
    }

    if (msg.branchSummary) {
      box.className = 'msg branch-summary' + (isCompactedMsg ? ' compacted' : '');
      box.append(buildBranchSummaryCard(msg, isCompactedMsg));
      const summaryTextContent = extractTextContent(msg.content);
      const actions = createTextEl('div', '', 'msg-actions');
      if (summaryTextContent) {
        actions.append(copyTextButton('复制', summaryTextContent));
      }
      if (!state.streamRunId && !state.compacting && !sessionObj?.subagent && msg.id !== branch.at(-1).id) {
        actions.append(button('从这里继续', () => switchBranch(msg.id), 'git-branch'));
      }
      if (actions.childElementCount) {
        box.append(actions);
      }
      el.appendChild(box);
      if (hasActiveSummaryOnBranch && i === untilVisibleIdx) {
        el.appendChild(buildCompactionSummaryCard(summaryText, summaryUntilId));
      }
      continue;
    }

    box.className = 'msg ' + (msg.reference ? 'reference' : msg.role) + (isCompactedMsg ? ' compacted' : '');

    if (msg.reference) {
      const head = document.createElement('div');
      head.className = 'msg-header';
      const source = msg.reference.key ? `${msg.reference.source} · ${msg.reference.key}` : msg.reference.source;
      head.appendChild(createTextEl('span', `参考资料 · ${source}`, 'msg-author'));
      if (isCompactedMsg) {
        head.appendChild(createTextEl('span', '已压缩', 'compacted-pill'));
      }
      box.appendChild(head);
    } else if (msg.role === 'assistant') {
      const head = document.createElement('div');
      head.className = 'msg-header';
      const who = msg.model ? `Seed · ${msg.model}` : 'Seed';
      head.appendChild(createTextEl('span', who, 'msg-author'));
      const rightMeta = document.createElement('div');
      rightMeta.className = 'row';
      if (isCompactedMsg) {
        rightMeta.appendChild(createTextEl('span', '已压缩', 'compacted-pill'));
      }
      if (msg.usage?.outputTokens) {
        rightMeta.appendChild(
          createTextEl('span', `${msg.usage.inputTokens || 0} in / ${msg.usage.outputTokens} out`, 'mono num')
        );
      }
      head.appendChild(rightMeta);
      box.appendChild(head);
    } else if (msg.role === 'tool') {
      const head = document.createElement('div');
      head.className = 'msg-header';
      const answersOnly = msg.content.every((part) => part.toolName === 'question' && !part.isError);
      head.appendChild(createTextEl('span', answersOnly ? '回答' : '工具返回', 'msg-author'));
      if (isCompactedMsg) {
        head.appendChild(createTextEl('span', '已压缩', 'compacted-pill'));
      }
      box.appendChild(head);
    } else if (isCompactedMsg) {
      const head = document.createElement('div');
      head.className = 'msg-header';
      head.appendChild(createTextEl('span', '用户', 'msg-author'));
      head.appendChild(createTextEl('span', '已压缩', 'compacted-pill'));
      box.appendChild(head);
    }

    renderMessageBlocks(box, msg, {
      phase: 'assistant',
      sessionId: state.activeSessionId,
      completed: state.completedReplies,
      imageAliases,
      signal: timelineLifetime.signal,
    });
    const text = extractTextContent(msg.content);
    const actions = createTextEl('div', '', 'msg-actions');
    if (text) {
      actions.append(copyTextButton('复制', text));
    }
    if (!state.streamRunId && !state.compacting && !sessionObj?.subagent) {
      if (msg.role === 'user' && !msg.reference) {
        actions.append(button('重新生成', () => send(msg.id), 'rotate-ccw'));
      }
      if (
        msg.role === 'assistant' &&
        !msg.content.some((part) => part.type === 'tool_call') &&
        msg.id !== branch.at(-1).id
      ) {
        actions.append(button('从这里继续', () => switchBranch(msg.id), 'git-branch'));
      }
    }
    if (
      !sessionObj?.subagent &&
      typeof openSideConversation === 'function' &&
      (sessionObj?.side?.depth ?? 0) < (typeof SIDE_MAX_DEPTH === 'number' ? SIDE_MAX_DEPTH : 2) &&
      !msg.content.some((part) => part.type === 'tool_call')
    ) {
      actions.append(
        button(
          '开侧边',
          () =>
            openSideConversation({
              sourceSessionId: state.activeSessionId,
              leafMessageId: msg.id,
              reuseExisting: false,
            }),
          'panel-right'
        )
      );
    }
    if (actions.childElementCount) {
      box.append(actions);
    }
    el.appendChild(box);

    if (hasActiveSummaryOnBranch && i === untilVisibleIdx) {
      el.appendChild(buildCompactionSummaryCard(summaryText, summaryUntilId));
    }
  }

  if (state.compactionError) {
    const errBanner = document.createElement('div');
    errBanner.className = 'run-error-banner';
    errBanner.appendChild(createTextEl('div', '压缩失败', 'run-error-title'));
    errBanner.appendChild(createTextEl('div', state.compactionError.message || '上下文压缩失败', 'run-error-msg'));
    el.appendChild(errBanner);
  }

  if (!state.streamRunId && state.lastRunError) {
    const errBanner = document.createElement('div');
    errBanner.className = 'run-error-banner';
    errBanner.appendChild(createTextEl('div', '运行失败', 'run-error-title'));
    errBanner.appendChild(createTextEl('div', state.lastRunError.message || '运行异常终止', 'run-error-msg'));
    el.appendChild(errBanner);
  }

  renderStreamingDraft(false);
  viewer?.restoreTrigger?.(el);
  if (block && focusIndex >= 0) {
    const key = block.dataset.key ? 'key' : 'message';
    const replacement = el.querySelector(`[data-${key}="${CSS.escape(block.dataset[key])}"]`);
    replacement?.querySelectorAll(controls)[focusIndex]?.focus({ preventScroll: true });
  }
  restore();
}

function renderStreamingDraft(forceStick) {
  renderStreamingDraftCard({
    scroller: $('timelineScroll'),
    timelineEl: $('timeline'),
    draftId: 'streamingDraft',
    target: state,
    waitingText: waitingLabel(),
    forceStick,
    useRaf: true,
  });
}

function renderApproval() {
  renderApprovalCard($('approvalContainer'), state.pendingApproval, {
    titlePrefix: '需要审批',
    workspaceFallback: state.workspaceDir || $('workspaceDirLabel')?.textContent || '',
    onSubmit: submitApproval,
  });
}

function submitApproval(approval, decision, feedback) {
  return submitToolApproval({
    target: state,
    approval,
    decision,
    feedback,
    errorPrefix: '审批提交失败',
    onCleared: () => {
      renderApproval();
      renderRunControls();
    },
  });
}

function renderTasks(tasks) {
  const el = $('tasksList');
  el.replaceChildren();
  if (!tasks || tasks.length === 0) {
    el.textContent = '暂无任务';
    return;
  }
  for (const t of tasks) {
    const taskId = t.id || t.taskId;
    const card = document.createElement('div');
    card.className = 'task-row';
    const top = document.createElement('div');
    top.className = 'row-between';
    top.appendChild(createTextEl('span', t.title || taskId, 'truncate'));
    const stCls = t.status === 'completed' ? 'state-ok' : t.status === 'failed' ? 'state-err' : 'state-warn';
    top.appendChild(createTextEl('span', t.status, 'mono ' + stCls));
    card.appendChild(top);
    const path = sessionPath(t.sessionId) + '/tasks/' + encodeURIComponent(taskId);
    card.append(button('查看输出', () => showOutput(path, t.title), 'terminal'));
    const detail = t.error || t.resultText || t.progressMessage;
    if (detail) {
      card.appendChild(createTextEl('div', detail, 'muted mono'));
    }
    if (t.status === 'running' && state.activeSessionId && taskId) {
      const btnCancel = createTextEl('button', '取消任务', 'danger sm');
      btnCancel.style.alignSelf = 'flex-start';
      btnCancel.onclick = action(async () => {
        const version = state.selectionVersion;
        try {
          await post(path + '/cancel', { reason: '用户已取消任务' });
        } catch (error) {
          if (version === state.selectionVersion) {
            throw error;
          }
          return;
        }
        if (version === state.selectionVersion) {
          await refreshSessionTasks();
        }
      });
      card.appendChild(btnCancel);
    }
    el.appendChild(card);
  }
}
