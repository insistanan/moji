const diagrams = (() => {
  const cache = new Map();
  const jobs = new Map();
  const sources = new Set();
  let sessionId;
  let worker;
  let active;
  let sequence = 0;

  function reset(id) {
    if (id === sessionId) {
      return;
    }
    sessionId = id;
    worker?.terminate();
    worker = undefined;
    clearTimeout(active?.timer);
    for (const job of jobs.values()) {
      job.reject(new DOMException('已切换对话', 'AbortError'));
    }
    active = undefined;
    jobs.clear();
    cache.clear();
    sources.clear();
  }

  function pump() {
    if (active) {
      return;
    }
    for (const job of jobs.values()) {
      if (!Array.from(job.signals).some((signal) => !signal.aborted)) {
        jobs.delete(job.key);
        job.reject(new DOMException('图表已关闭', 'AbortError'));
        continue;
      }
      active = job;
      function finish(error, result) {
        if (active !== job) {
          return;
        }
        clearTimeout(job.timer);
        jobs.delete(job.key);
        active = undefined;
        if (error) {
          worker?.terminate();
          worker = undefined;
          job.reject(error);
        } else {
          cache.set(job.key, result);
          if (cache.size > 32) {
            cache.delete(cache.keys().next().value);
          }
          job.resolve(result);
        }
        queueMicrotask(pump);
      }
      try {
        worker ??= new Worker('/assets/diagram-worker.js');
        worker.onerror = () => finish(new Error('绘图库加载失败，请重试。'));
        worker.onmessage = ({ data }) => {
          try {
            if (data.error) {
              throw new Error(data.error);
            }
            finish(null, cleanDiagram(data.svg, job.palette));
          } catch (error) {
            finish(error);
          }
        };
        job.timer = setTimeout(() => finish(new Error('绘图超时，请简化图表后重试。')), 8000);
        worker.postMessage({ source: job.source, palette: job.palette, id: ++sequence });
      } catch (error) {
        finish(error);
      }
      return;
    }
  }

  function draw(source, signal) {
    const style = getComputedStyle(document.body);
    const color = (name) => style.getPropertyValue('--' + name).trim();
    const palette = {
      dark: !document.body.classList.contains('light'),
      surface: color('surface'),
      text: color('text'),
      secondaryText: color('text-2'),
      heading: color('accent'),
      fill: color('diagram-fill'),
      border: color('diagram-border'),
      line: color('diagram-line'),
      group: color('diagram-group'),
      groupBorder: color('diagram-group-border'),
      highlight: color('diagram-highlight'),
      accent: color('diagram-accent'),
      font: style.fontFamily,
    };
    const key = JSON.stringify(['13.0.0', palette, source]);
    if (cache.has(key)) {
      return Promise.resolve(cache.get(key));
    }
    if (!jobs.has(key)) {
      const job = { key, source, palette, signals: new Set() };
      job.promise = new Promise((resolve, reject) => Object.assign(job, { resolve, reject }));
      jobs.set(key, job);
      queueMicrotask(pump);
    }
    const job = jobs.get(key);
    job.signals.add(signal);
    return job.promise;
  }
  return { draw, reset, sources };
})();

// Mermaid 13 的图形分组只在净化前可用。把宿主样式写成静态属性，预览与下载共用一份 SVG。
function styleFlowchart(root, palette) {
  for (const frame of root.querySelectorAll('.clusters > .cluster > rect')) {
    frame.setAttribute('rx', '14');
  }
  for (const node of root.querySelectorAll('.nodes > .node')) {
    const box = node.querySelector(':scope > rect:not([rx])');
    box?.setAttribute('rx', '7');
    const shape = node.querySelector(':scope > polygon, :scope > circle');
    if (shape && shape.getAttribute('fill') !== 'none') {
      shape.setAttribute('fill', palette.highlight);
      shape.setAttribute('stroke', palette.accent);
      shape.setAttribute('stroke-linejoin', 'round');
    }
    const label = node.querySelector(':scope > text');
    const lines = label?.querySelectorAll('tspan[x]');
    if (!lines || lines.length < 2) {
      continue;
    }
    box?.setAttribute('fill', palette.group);
    label.setAttribute('fill', palette.secondaryText);
    // 一行里可能有多个带独立格式的文本片段，下一行才会重新指定 x。
    for (let span = lines[0]; span && span !== lines[1]; span = span.nextElementSibling) {
      span.setAttribute('fill', palette.heading);
      span.setAttribute('font-weight', '600');
    }
  }
  const edges = root.querySelector('.edgePaths');
  edges?.setAttribute('stroke-width', '1.6');
  edges?.setAttribute('stroke-linejoin', 'round');
  for (const label of root.querySelectorAll('.edgeLabels > .edgeLabel > rect')) {
    label.setAttribute('stroke', palette.groupBorder);
    label.setAttribute('rx', '6');
  }
}

const diagramNamespace = 'http://www.w3.org/2000/svg';
const diagramTags = new Set(
  'svg g defs path marker polygon polyline rect circle ellipse line text tspan title desc clipPath linearGradient radialGradient stop pattern'.split(
    ' '
  )
);
const diagramAttributes = new Set(
  (
    'id viewBox x y x1 x2 y1 y2 width height d points transform rx ry r cx cy dx dy rotate ' +
    'markerWidth markerHeight markerUnits refX refY orient preserveAspectRatio stroke-width stroke-linecap stroke-linejoin stroke-dasharray stroke-dashoffset stroke-opacity ' +
    'fill-opacity fill-rule opacity text-anchor dominant-baseline alignment-baseline font-family font-size font-style font-weight letter-spacing text-decoration textLength lengthAdjust ' +
    'offset stop-color stop-opacity gradientUnits gradientTransform patternUnits patternTransform color paint-order vector-effect'
  ).split(' ')
);
const diagramPaint = new Set(['fill', 'stroke', 'marker-start', 'marker-mid', 'marker-end', 'clip-path']);

function sanitizeDiagramNodes(root, nodes) {
  for (const node of nodes) {
    if (node.namespaceURI !== diagramNamespace || !diagramTags.has(node.localName)) {
      node.remove();
      continue;
    }
    for (const attr of Array.from(node.attributes)) {
      const { name, value } = attr;
      const local = /^url\(#([\w.-]+)\)$/.exec(value);
      const reference = local && root.ownerDocument.getElementById(local[1]);
      const safePaint =
        diagramPaint.has(name) && (reference || /^(?:#[\da-f]{3,8}|[a-z]+|rgba?\([\d.,% ]+\))$/i.test(value));
      if (!safePaint && (!diagramAttributes.has(name) || /url\s*\(|[\\<>]|\/\*/i.test(value))) {
        node.removeAttributeNode(attr);
      }
    }
  }
}

function diagramBounds(root, invalid) {
  const [x, y, width, height] = (root.getAttribute('viewBox') || '').trim().split(/[ ,]+/).map(Number);
  if (
    ![x, y, width, height].every(Number.isFinite) ||
    width <= 0 ||
    height <= 0 ||
    Math.max(width, height) > 8192 ||
    width * height > 16000000
  ) {
    throw invalid;
  }
  return { x, y, width, height };
}

function cleanDiagram(svg, palette) {
  const invalid = new Error('图表包含不支持的内容或尺寸过大。');
  if (typeof svg !== 'string' || svg.length > 800000 || /<!DOCTYPE|<\?/i.test(svg)) {
    throw invalid;
  }
  const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
  if (root.localName !== 'svg' || root.namespaceURI !== diagramNamespace) {
    throw invalid;
  }
  const nodes = [root, ...root.querySelectorAll('*')];
  if (nodes.length > 6000) {
    throw invalid;
  }
  if (root.classList.contains('mermaid-flowchart')) {
    styleFlowchart(root, palette);
  }
  sanitizeDiagramNodes(root, nodes);
  const { x, y, width, height } = diagramBounds(root, invalid);
  root.setAttribute('width', String(width));
  root.setAttribute('height', String(height));
  const rect = root.ownerDocument.createElementNS(diagramNamespace, 'rect');
  for (const [name, value] of Object.entries({ x, y, width, height, fill: palette.surface })) {
    rect.setAttribute(name, String(value));
  }
  root.prepend(rect);
  return { blob: new Blob([new XMLSerializer().serializeToString(root)], { type: 'image/svg+xml' }), width, height };
}

const diagramNames = new Map([
  ['graph', '流程图'],
  ['flowchart', '流程图'],
  ['sequenceDiagram', '时序图'],
  ['stateDiagram-v2', '状态图'],
  ['classDiagram', '类图'],
  ['erDiagram', '实体关系图'],
]);

function validateDiagramSource(source) {
  const name = diagramNames.get(source.trimStart().split(/[\s;]/, 1)[0]);
  if (!name) {
    throw new Error('暂不支持此图表类型。');
  }
  // Mermaid 将无属性的 <br> 解析为 SVG 文字换行，保留原文交给绘图库处理。
  if (/<(?!br\s*\/?>)\/?[a-z][^>]*>/i.test(source)) {
    throw new Error('图表文字只支持用 <br/> 换行，请移除其他 HTML 标签或属性。');
  }
  if (
    /%%\s*\{|^\s*---|(?:^|;)\s*(?:click|callback|linkStyle|classDef|style|link|links)\s|\b(?:javascript|https?|data|file):|@\{|url\s*\(/im.test(
      source
    )
  ) {
    throw new Error('请移除图内配置、链接、样式或交互脚本。');
  }
  return name;
}

function renderDiagram(slot, source, { signal, key, budget }) {
  if (++budget.diagrams > 4 || new TextEncoder().encode(source).length > 16384) {
    throw new Error('每条消息最多绘制 4 张图，每张图的源码最多 16 KiB。');
  }
  const item = { name: 'diagram.svg', alt: validateDiagramSource(source) };
  const figure = createTextEl('div', '', 'diagram');
  const bar = createTextEl('div', '', 'media-actions');
  const title = createTextEl('span', item.alt, 'row diagram-title');
  title.prepend(icon('workflow'));
  const pre = createTextEl('pre', source);
  pre.tabIndex = 0;
  const open = (event) => openMediaViewer(event.currentTarget, [item]);
  const preview = button('正在绘图…', open);
  preview.className = 'diagram-preview';
  preview.dataset.media = 'preview';
  preview.setAttribute('aria-haspopup', 'dialog');
  const toggle = button(
    '查看源码',
    () => {
      if (pre.hidden) {
        diagrams.sources.add(key);
      } else {
        diagrams.sources.delete(key);
      }
      update();
    },
    'code-xml',
    true
  );
  function update() {
    pre.hidden = !diagrams.sources.has(key);
    preview.hidden = !pre.hidden;
    toggle.classList.toggle('active', !pre.hidden);
    toggle.title = pre.hidden ? '查看源码' : '查看图表';
    toggle.setAttribute('aria-label', toggle.title);
    toggle.replaceChildren(icon(pre.hidden ? 'code-xml' : 'workflow'));
  }
  const expand = button('放大', open, 'arrow-up-right');
  expand.className = 'diagram-expand';
  expand.dataset.media = 'expand';
  expand.setAttribute('aria-haspopup', 'dialog');
  const save = button('下载 SVG', () => downloadMedia(item), null, true);
  save.append(mediaIcon('download'));
  preview.disabled = expand.disabled = save.disabled = true;
  bar.append(title, toggle, copyTextButton('复制源码', source, true), save, expand);
  figure.append(bar, preview, pre);
  slot.replaceChildren(figure);
  update();
  async function load() {
    if (signal.aborted || !slot.isConnected) {
      return;
    }
    try {
      const { blob, width, height } = await diagrams.draw(source, signal);
      if (signal.aborted || !slot.isConnected) {
        return;
      }
      const img = new Image();
      const src = URL.createObjectURL(blob);
      img.src = src;
      img.alt = item.alt;
      img.width = Math.ceil(width);
      img.height = Math.ceil(height);
      const release = () => URL.revokeObjectURL(src);
      signal.addEventListener('abort', release, { once: true });
      try {
        await img.decode();
      } catch (error) {
        signal.removeEventListener('abort', release);
        release();
        throw new Error('无法显示图表，请检查源码后重试。', { cause: error });
      }
      if (signal.aborted || !slot.isConnected) {
        return;
      }
      item.src = src;
      item.blob = blob;
      const restore = timelineAnchor();
      preview.replaceChildren(img);
      bindDiagramPreview(preview, img, title, signal);
      preview.disabled = expand.disabled = save.disabled = false;
      restore();
    } catch (error) {
      if (!signal.aborted && slot.isConnected) {
        const restore = timelineAnchor();
        showBlockSource(slot, source, error.message);
        slot.append(
          button('重试绘图', () => {
            slot.replaceChildren(figure);
            return load();
          })
        );
        restore();
      }
    }
  }
  queueMicrotask(load);
}

function bindDiagramPreview(preview, img, title, signal) {
  img.draggable = false;
  preview.title = '滚轮缩放，放大后按住左键拖动，单击查看大图';
  preview.setAttribute('aria-label', `放大查看${img.alt}`);
  const reset = button('还原全图', () => {
    setScale(1);
    preview.focus({ preventScroll: true });
  });
  reset.className = 'diagram-title';
  reset.hidden = true;
  title.after(reset);
  let scale = 1;
  let x = 0;
  let y = 0;

  // 只变换图片，保留正文占位，短边未铺满时保持居中。
  function pan(dx, dy) {
    const limitX = Math.max(0, (img.offsetWidth * scale - preview.clientWidth) / 2);
    const limitY = Math.max(0, (img.offsetHeight * scale - preview.clientHeight) / 2);
    x = Math.max(-limitX, Math.min(limitX, x + dx));
    y = Math.max(-limitY, Math.min(limitY, y + dy));
    preview.classList.toggle('can-pan', limitX > 0 || limitY > 0);
    img.style.transform = scale === 1 ? '' : `translate(${x}px, ${y}px) scale(${scale})`;
  }

  function setScale(next, pointer) {
    const frame = preview.getBoundingClientRect();
    const px = pointer ? pointer.clientX - frame.left - frame.width / 2 : 0;
    const py = pointer ? pointer.clientY - frame.top - frame.height / 2 : 0;
    const ratio = next / scale;
    scale = next;
    pan((px - x) * (1 - ratio), (py - y) * (1 - ratio));
    title.hidden = scale > 1;
    reset.hidden = scale === 1;
  }

  bindMediaGestures(preview, {
    wheel(factor, event) {
      const next = Math.min(6, Math.max(1, scale * factor));
      if (next === scale) {
        return false;
      }
      setScale(next, event);
      return true;
    },
    pan,
  });
  const observer = new ResizeObserver(() => {
    if (scale > 1) {
      setScale(1);
    }
  });
  observer.observe(preview);
  signal.addEventListener('abort', () => observer.disconnect(), { once: true });
}
markdownBlocks.set('mermaid', renderDiagram);
