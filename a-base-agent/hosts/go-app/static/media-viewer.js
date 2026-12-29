function downloadMedia(item) {
  const link = document.createElement('a');
  link.href = item.src;
  link.download = item.name;
  link.click();
}

function mediaIcon(name) {
  const paths = {
    download: 'M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4',
    minus: 'M5 12h14',
    expand: 'M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5',
    shrink: 'M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5',
  };
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}

function bindMediaGestures(viewport, { wheel, pan }) {
  viewport.addEventListener(
    'wheel',
    (event) => {
      if (!event.deltaY || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
      }
      // 触控板常连续发送很小的像素增量，滚轮也可能按行或按页报告。
      const unit = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? viewport.clientHeight : 1;
      const distance = Math.max(-120, Math.min(120, event.deltaY * unit));
      if (wheel(Math.exp(-distance / 500), event)) {
        event.preventDefault();
      }
    },
    { passive: false }
  );
  let drag;
  let moved = false;
  viewport.onpointerdown = (event) => {
    moved = false;
    if (event.button !== 0 || event.pointerType === 'touch' || !viewport.classList.contains('can-pan')) {
      return;
    }
    viewport.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
  };
  viewport.onpointermove = (event) => {
    if (drag?.id !== event.pointerId) {
      return;
    }
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!moved && Math.hypot(dx, dy) < 4) {
      return;
    }
    moved = true;
    drag.x = event.clientX;
    drag.y = event.clientY;
    pan(dx, dy);
  };
  viewport.onlostpointercapture = () => {
    drag = undefined;
  };
  viewport.addEventListener(
    'click',
    (event) => {
      if (moved && event.detail > 0) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    },
    true
  );
}

function createMediaZoom(dialog, viewport, img) {
  const bar = createTextEl('div', '', 'media-actions media-zoom');
  let scale = 1;
  let fitting = true;
  const smaller = button('缩小', () => zoom(scale / 1.25), null, true);
  smaller.append(mediaIcon('minus'));
  const percent = button('原始尺寸', () => zoom(1));
  percent.className = 'media-percent';
  const larger = button('放大', () => zoom(scale * 1.25), 'plus', true);
  const fit = button('适应窗口', () => zoom());
  bar.append(smaller, percent, larger, fit);

  function fitScale() {
    const limit = viewport.classList.contains('diagram-canvas') ? 2 : 1;
    return Math.min(
      (viewport.offsetWidth - 32) / img.naturalWidth,
      (viewport.offsetHeight - 32) / img.naturalHeight,
      limit
    );
  }

  function updatePan() {
    const overflow = viewport.scrollWidth > viewport.clientWidth || viewport.scrollHeight > viewport.clientHeight;
    viewport.classList.toggle('can-pan', overflow);
  }

  function zoom(next, pointer) {
    if (img.hidden || !img.naturalWidth || viewport.offsetHeight <= 32 || viewport.offsetWidth <= 32) {
      return;
    }
    const full = fitScale();
    const min = Math.min(0.1, full);
    fitting = next === undefined;
    scale = Math.max(min, Math.min(6, next ?? full));
    const width = img.naturalWidth * scale;
    if (fitting) {
      img.style.width = `${width}px`;
      viewport.scrollTo(0, 0);
    } else {
      // 以指针或视口中心为锚点，兼顾居中留白和已经滚动过的画布。
      const frame = viewport.getBoundingClientRect();
      const before = img.getBoundingClientRect();
      const x = pointer?.clientX ?? frame.left + frame.width / 2;
      const y = pointer?.clientY ?? frame.top + frame.height / 2;
      const ratio = width / before.width;
      img.style.width = `${width}px`;
      viewport.scrollTo((x - before.left) * ratio - (x - frame.left), (y - before.top) * ratio - (y - frame.top));
    }
    percent.textContent = `${Math.round(scale * 100)}%`;
    percent.title = '恢复原始尺寸 (100%)';
    percent.setAttribute('aria-label', `当前缩放 ${percent.textContent}，恢复原始尺寸`);
    fit.setAttribute('aria-pressed', String(fitting));
    smaller.disabled = scale <= min;
    larger.disabled = scale >= 6;
    updatePan();
  }

  bindMediaGestures(viewport, {
    wheel(factor, event) {
      if (img.hidden) {
        return false;
      }
      zoom(scale * factor, event);
      return true;
    },
    pan: (dx, dy) => viewport.scrollBy(-dx, -dy),
  });
  viewport.ondblclick = (event) => zoom(fitting ? Math.max(1, scale * 2) : undefined, event);
  dialog.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    const control = { '+': larger, '=': larger, '-': smaller, 0: fit, 1: percent }[event.key];
    if (control) {
      event.preventDefault();
      control.click();
    }
  });
  const observer = new ResizeObserver(() => {
    if (fitting) {
      zoom();
    } else {
      updatePan();
    }
  });
  observer.observe(viewport, { box: 'border-box' });
  dialog.addEventListener('close', () => observer.disconnect(), { once: true });
  return { bar, reset: () => zoom() };
}

function mediaFullscreen(dialog, stage) {
  // dialog 本身不能请求全屏，使用包含画布与工具栏的子元素。
  const native = document.fullscreenEnabled && stage.requestFullscreen;
  const expanded = () => document.fullscreenElement === stage || dialog.classList.contains('expanded');
  const alert = createTextEl('div', '', 'state-err');
  alert.setAttribute('role', 'alert');
  stage.append(alert);
  const toggle = button('', toggleFullscreen, null, true);
  async function toggleFullscreen() {
    alert.textContent = '';
    if (!native) {
      dialog.classList.toggle('expanded');
      update();
      return;
    }
    try {
      if (expanded()) {
        await document.exitFullscreen();
      } else {
        await stage.requestFullscreen();
      }
    } catch (error) {
      throw new Error('无法切换全屏，请检查浏览器的全屏权限。', { cause: error });
    }
  }
  function update() {
    const active = expanded();
    toggle.title = active ? '退出全屏' : native ? '全屏' : '铺满窗口';
    toggle.setAttribute('aria-label', toggle.title);
    toggle.replaceChildren(mediaIcon(active ? 'shrink' : 'expand'));
  }
  stage.onfullscreenchange = update;
  dialog.oncancel = (event) => {
    if (expanded()) {
      event.preventDefault();
      toggle.click();
    }
  };
  update();
  return toggle;
}

function openMediaViewer(trigger, sources, index = 0) {
  const dialog = document.createElement('dialog');
  dialog.className = 'media-viewer';
  const block = trigger.closest('[data-key], [data-message]');
  if (block) {
    // 缺图或绘图失败会改变按钮顺序，按原消息或卡片内的媒体来源恢复焦点。
    const key = block.dataset.key ? 'key' : 'message';
    const owner = `[data-${key}="${CSS.escape(block.dataset[key])}"]`;
    const media = `[data-media="${CSS.escape(trigger.dataset.media)}"]`;
    dialog.restoreTrigger = (timeline) => {
      trigger = timeline.querySelector(`${owner} ${media}`);
      if (!trigger) {
        dialog.close();
        return;
      }
      const details = trigger.closest('details');
      if (details) {
        details.open = true;
      }
    };
  }
  // 时间线重建会释放缩略图 URL，查看器为正在预览的图表单独持有一份。
  const items = sources.map((item) => (item.blob ? { ...item, src: URL.createObjectURL(item.blob) } : item));
  dialog.onclose = () => {
    for (const item of items) {
      if (item.blob) {
        URL.revokeObjectURL(item.src);
      }
    }
    dialog.remove();
    if (trigger?.isConnected) {
      const target = trigger.disabled ? trigger.parentElement.querySelector('button:enabled') : trigger;
      target?.focus({ preventScroll: true });
    }
  };
  dialog.setAttribute('aria-label', '查看原图');
  const stage = createTextEl('div', '', 'media-stage');
  const heading = createTextEl('div', '', 'media-actions media-heading');
  const caption = createTextEl('div', '', 'media-caption');
  caption.setAttribute('role', 'status');
  const viewport = createTextEl('div', '', 'media-viewport');
  viewport.tabIndex = 0;
  viewport.autofocus = true;
  viewport.setAttribute('role', 'region');
  viewport.setAttribute('aria-label', '图像预览');
  viewport.setAttribute('aria-description', '按加减键缩放，放大后用方向键移动，按 0 查看全图。');
  const img = new Image();
  img.draggable = false;
  const notice = createTextEl('div', '', 'media-notice');
  notice.setAttribute('role', 'status');
  viewport.append(img, notice);
  const zoom = createMediaZoom(dialog, viewport, img);
  const tools = createTextEl('div', '', 'media-actions media-tools');
  const save = button('下载', () => downloadMedia(items[index]), null, true);
  save.append(mediaIcon('download'));
  tools.append(
    save,
    mediaFullscreen(dialog, stage),
    button('关闭', () => dialog.close(), 'x', true)
  );

  function change(delta) {
    index = (index + delta + items.length) % items.length;
    const item = items[index];
    caption.textContent = items.length === 1 ? item.alt : `${index + 1} / ${items.length} · ${item.alt}`;
    viewport.classList.toggle('diagram-canvas', !!item.blob);
    save.disabled = img.hidden = zoom.bar.inert = true;
    notice.hidden = false;
    notice.textContent = '正在加载…';
    img.alt = item.alt;
    img.src = item.src;
  }
  img.onload = () => {
    notice.hidden = true;
    save.disabled = img.hidden = zoom.bar.inert = false;
    zoom.reset();
  };
  img.onerror = () => {
    notice.textContent = '图片无法加载，请重新打开对话。';
  };
  if (items.length > 1) {
    const next = button('下一张', () => change(1), 'chevron-left', true);
    next.classList.add('media-next');
    const pager = createTextEl('div', '', 'row media-pager');
    pager.append(
      button('上一张', () => change(-1), 'chevron-left', true),
      next
    );
    heading.append(pager);
    dialog.onkeydown = (event) => {
      if (event.target === viewport && viewport.scrollWidth > viewport.clientWidth) {
        return;
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        change(event.key === 'ArrowLeft' ? -1 : 1);
      }
    };
  }
  heading.append(caption);
  stage.append(heading, zoom.bar, tools, viewport);
  dialog.append(stage);
  document.body.append(dialog);
  dialog.showModal();
  change(0);
  return dialog;
}
