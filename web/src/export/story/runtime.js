(function () {
  'use strict';
  var root = document.querySelector('.st-root');
  if (!root) return;
  var specNode = document.getElementById('st-spec');
  var spec = null;
  if (specNode && specNode.textContent) {
    try {
      spec = JSON.parse(specNode.textContent);
    } catch (error) {
      console.error('无法加载网页交互', error);
      return;
    }
  }
  if (!spec || spec.version !== 1) return;
  root.classList.add('st-js');
  var motionPref = window.matchMedia('(prefers-reduced-motion: reduce)');
  var interactions = Object.create(null);
  var state = Object.create(null);
  (spec.interactions || []).forEach(function (item) {
    interactions[item.id] = item;
    state[item.id] = item.kind === 'hover' ? false : item.default;
  });

  function matches(cond) {
    if (!cond) return true;
    var current = state[cond.interaction];
    if (cond.is !== undefined) return String(current) === String(cond.is);
    if (cond.min !== undefined && Number(current) < cond.min) return false;
    if (cond.max !== undefined && Number(current) > cond.max) return false;
    return cond.min !== undefined || cond.max !== undefined;
  }

  var boundNodes = Object.create(null);
  function collectTargets() {
    boundNodes = Object.create(null);
    var nodes = root.querySelectorAll('[data-node]');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var id = el.getAttribute('data-node');
      if (!id) continue;
      boundNodes[id] = el;
      el.classList.add('st-bound');
    }
  }

  function targetOf(id) {
    if (boundNodes[id]) return boundNodes[id];
    var el = root.querySelector('[data-node="' + id + '"]');
    if (el) {
      el.classList.add('st-bound');
      boundNodes[id] = el;
    }
    return el;
  }

  function applyBindings() {
    var byTarget = Object.create(null);
    (spec.interactions || []).forEach(function (interaction) {
      (interaction.bindings || []).forEach(function (binding) {
        var list = byTarget[binding.target] || (byTarget[binding.target] = []);
        list.push({ interaction: interaction, binding: binding });
      });
    });
    Object.keys(byTarget).forEach(function (targetId) {
      var el = targetOf(targetId);
      if (!el) return;
      var list = byTarget[targetId];
      var opacity = 1;
      var draw = null;
      var emphasis = false;
      var dim = false;
      var tone = null;
      var transforms = [];
      var hasShowRule = false;
      var showTrue = false;
      var showFalse = false;
      list.forEach(function (entry) {
        var apply = entry.binding.apply;
        if (apply.show === true) hasShowRule = true;
        if (!matches(entry.binding.when)) return;
        if (apply.opacity !== undefined) opacity = apply.opacity;
        if (apply.draw !== undefined) draw = apply.draw;
        if (apply.emphasis) emphasis = true;
        if (apply.dim) dim = true;
        if (apply.show === true) showTrue = true;
        if (apply.show === false) showFalse = true;
        if (apply.tone) tone = apply.tone;
        if (apply.x !== undefined || apply.y !== undefined) {
          transforms.push('translate3d(' + (apply.x || 0) + 'px,' + (apply.y || 0) + 'px,0)');
        }
        if (apply.scale !== undefined) transforms.push('scale(' + apply.scale + ')');
        if (apply.rotate !== undefined) transforms.push('rotate(' + apply.rotate + 'deg)');
      });
      var hidden = showFalse || (hasShowRule && !showTrue);
      el.classList.toggle('is-emphasis', emphasis);
      el.classList.toggle('is-dim', dim);
      el.classList.toggle('is-hidden', hidden);
      el.style.setProperty('--b-opacity', String(opacity));
      if (draw === null) el.style.removeProperty('--b-draw');
      else el.style.setProperty('--b-draw', String(draw));
      el.style.transform = transforms.join(' ');
      if (tone) el.setAttribute('data-bound-tone', tone);
      else el.removeAttribute('data-bound-tone');
    });
    syncControls();
  }
  function syncControls() {
    var controls = root.querySelectorAll('[data-interaction]');
    for (var i = 0; i < controls.length; i++) {
      var control = controls[i];
      var id = control.getAttribute('data-interaction');
      var interaction = interactions[id];
      if (!interaction) continue;
      var current = state[id];
      if (control.tagName === 'INPUT') {
        if (document.activeElement !== control) control.value = String(current);
        var wrap = control.closest('.st-range-wrap');
        if (wrap) {
          var output = wrap.querySelector('output');
          if (output) output.textContent = String(current) + (interaction.unit || '');
        }
      } else if (control.tagName === 'BUTTON') {
        var pressed = String(current) === control.getAttribute('data-value');
        control.setAttribute('aria-pressed', pressed ? 'true' : 'false');
      }
    }
  }

  function setValue(id, value) {
    if (!(id in state)) return;
    state[id] = value;
    applyBindings();
  }

  function bindControls() {
    root.addEventListener('click', function (event) {
      var target = event.target;
      var button = target && target.closest ? target.closest('button[data-interaction]') : null;
      if (!button || !root.contains(button)) return;
      var id = button.getAttribute('data-interaction');
      var interaction = interactions[id];
      if (!interaction) return;
      var raw = button.getAttribute('data-value');
      if (interaction.kind === 'toggle') setValue(id, raw === 'true');
      else if (interaction.kind === 'choice') setValue(id, raw);
    });
    function readRange(event) {
      var input = event.target;
      if (!input || input.tagName !== 'INPUT' || input.type !== 'range') return;
      var id = input.getAttribute('data-interaction');
      var interaction = interactions[id];
      if (!interaction || interaction.kind !== 'range') return;
      var value = Number(input.value);
      if (Number.isFinite(value)) setValue(id, value);
    }
    root.addEventListener('input', readRange);
    root.addEventListener('change', readRange);

    // 悬停（带键盘聚焦等价）；触屏上不依赖悬停，默认状态即可读
    Object.keys(interactions).forEach(function (id) {
      var interaction = interactions[id];
      if (interaction.kind !== 'hover') return;
      var target = targetOf(interaction.target);
      if (!target) return;
      if (!target.hasAttribute('tabindex')) target.tabIndex = 0;
      function enter() {
        state[id] = true;
        applyBindings();
      }
      function leave() {
        state[id] = false;
        applyBindings();
      }
      target.addEventListener('pointerenter', enter);
      target.addEventListener('pointerleave', leave);
      target.addEventListener('focusin', enter);
      target.addEventListener('focusout', leave);
    });
  }
  bindControls();

  // 滚动步进：sticky 编排随滚动激活步骤，滚动交互按进度切换离散状态；反向滚动可恢复
  var stickyNodes = root.querySelectorAll('.st-sticky');
  for (var s = 0; s < stickyNodes.length; s++) stickyNodes[s].setAttribute('data-scroll-ready', '');
  var scrollInteractions = (spec.interactions || []).filter(function (item) {
    return item.kind === 'scroll';
  });
  var stickyState = {};

  var visible = true;
  var ticking = false;
  function updateScroll() {
    ticking = false;
    if (!visible) return;
    var vh = window.innerHeight || 1;
    for (var i = 0; i < stickyNodes.length; i++) {
      var sticky = stickyNodes[i];
      var steps = sticky.querySelectorAll('.st-sticky-step');
      if (!steps.length) continue;
      var rect = sticky.getBoundingClientRect();
      var span = rect.height - vh;
      var progress = span > 0 ? Math.max(0, Math.min(1, -rect.top / span)) : 0;
      var active = rect.bottom < 0 ? steps.length - 1 : Math.min(steps.length - 1, Math.floor(progress * steps.length));
      if (stickyState[i] === active) continue;
      stickyState[i] = active;
      for (var j = 0; j < steps.length; j++) steps[j].setAttribute('data-active', j === active ? 'true' : 'false');
    }
    for (var k = 0; k < scrollInteractions.length; k++) {
      var interaction = scrollInteractions[k];
      var target = targetOf(interaction.target);
      if (!target) continue;
      var rect2 = target.getBoundingClientRect();
      var span2 = rect2.height - vh;
      var progress2 = span2 > 0 ? Math.max(0, Math.min(1, -rect2.top / span2)) : rect2.top < vh * 0.5 ? 1 : 0;
      var value = interaction.steps[0].value;
      for (var m = 0; m < interaction.steps.length; m++)
        if (progress2 >= interaction.steps[m].at) value = interaction.steps[m].value;
      if (state[interaction.id] !== value) {
        state[interaction.id] = value;
        applyBindings();
      }
    }
  }
  function requestUpdate() {
    if (ticking || !visible) return;
    ticking = true;
    requestAnimationFrame(updateScroll);
  }
  window.addEventListener('scroll', requestUpdate, { passive: true });
  window.addEventListener('resize', requestUpdate, { passive: true });
  document.addEventListener('visibilitychange', function () {
    visible = !document.hidden;
    if (visible) requestUpdate();
  });

  function revealScenes() {
    // 场景进入动画：仅标记进入视口的场景；初始状态由 CSS 负责，已位于视口的立即显示
    var revealNodes = root.querySelectorAll('[data-scene][data-enter]');
    if ('IntersectionObserver' in window && revealNodes.length) {
      var observer = new IntersectionObserver(
        function (entries) {
          entries.forEach(function (entry) {
            if (!entry.isIntersecting) return;
            entry.target.classList.add('st-in');
            observer.unobserve(entry.target);
          });
        },
        { rootMargin: '0px 0px -6% 0px', threshold: 0 }
      );
      for (var r = 0; r < revealNodes.length; r++) {
        var el = revealNodes[r];
        var box = el.getBoundingClientRect();
        if (box.top < (window.innerHeight || 0) * 0.94) el.classList.add('st-in');
        else observer.observe(el);
      }
    } else {
      for (var r2 = 0; r2 < revealNodes.length; r2++) revealNodes[r2].classList.add('st-in');
    }
  }
  revealScenes();

  // 少动效：系统偏好或作品设置时关闭场景动画，保留状态切换
  function applyMotion() {
    if (motionPref.matches) root.setAttribute('data-motion', 'subtle');
    else root.setAttribute('data-motion', spec.motion === 'subtle' ? 'subtle' : 'full');
  }
  applyMotion();
  if (motionPref.addEventListener) motionPref.addEventListener('change', applyMotion);

  // 预览外壳通道：只接受来自父窗口的随机标识与数值/场景 id，只回传数值与节点 id
  function measure() {
    var doc = document.documentElement;
    var overflowNodes = [];
    var nodes = root.querySelectorAll('[data-node]');
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      // 只测外层布局节点；图内滚动由独立容器承载，不会扩大外层的 scrollWidth。
      if (node.scrollWidth > node.clientWidth + 1 && node.clientWidth > 0) {
        if (overflowNodes.length < 12) overflowNodes.push(node.getAttribute('data-node'));
      }
    }
    var overlaps = 0;
    var grids = root.querySelectorAll('.st-grid');
    for (var g = 0; g < grids.length; g++) {
      var rects = Array.from(grids[g].children, function (child) {
        return child.getBoundingClientRect();
      });
      for (var a = 0; a < rects.length; a++) {
        for (var b = 0; b < a; b++) {
          var x = rects[a],
            y = rects[b];
          if (
            Math.min(x.right, y.right) - Math.max(x.left, y.left) > 2 &&
            Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 2
          )
            overlaps++;
        }
      }
    }
    var longTitles = Array.from(root.querySelectorAll('h1,h2,h3')).filter(function (title) {
      return title.clientHeight > parseFloat(getComputedStyle(title).fontSize) * 6;
    }).length;
    var inactiveControls = Array.from(root.querySelectorAll('button[data-interaction],input[data-interaction]')).filter(
      function (el) {
        var rule = interactions[el.getAttribute('data-interaction')];
        return (
          el.disabled ||
          !rule ||
          !rule.bindings.some(function (binding) {
            return !!targetOf(binding.target);
          })
        );
      }
    ).length;
    var brokenImages = 0;
    var images = root.querySelectorAll('img');
    for (var n = 0; n < images.length; n++) {
      if (!images[n].getAttribute('src') || (images[n].complete && images[n].naturalWidth === 0)) brokenImages++;
    }
    var smallControls = 0;
    var controls = root.querySelectorAll('button, input, a, summary');
    for (var c = 0; c < controls.length; c++) {
      var box = controls[c].getBoundingClientRect();
      if (box.width > 0 && box.height > 0 && (box.width < 44 || box.height < 44)) smallControls++;
    }
    return {
      overflow: doc.scrollWidth > doc.clientWidth + 1,
      overlaps: overlaps,
      longTitles: longTitles,
      inactiveControls: inactiveControls,
      brokenImages: brokenImages,
      smallControls: smallControls,
      overflowNodes: overflowNodes,
      viewport: { width: window.innerWidth, height: window.innerHeight },
    };
  }
  function bindPreview() {
    window.addEventListener('message', function (event) {
      if (window.parent === window || event.source !== window.parent) return;
      var data = event.data;
      if (!data || typeof data !== 'object' || typeof data.nonce !== 'string' || data.nonce.length > 64) return;
      if (data.type === 'st-motion') {
        if (motionPref.matches) root.setAttribute('data-motion', 'subtle');
        else root.setAttribute('data-motion', data.motion === 'subtle' ? 'subtle' : 'full');
      } else if (data.type === 'st-scroll') {
        var sceneId = typeof data.scene === 'string' && /^[a-z][a-z0-9-]{1,31}$/.test(data.scene) ? data.scene : '';
        var scene = sceneId ? root.querySelector('[data-scene="' + sceneId + '"]') : null;
        if (scene) scene.scrollIntoView({ block: 'start' });
      } else if (data.type === 'st-measure') {
        var result = measure();
        result.type = 'st-layout';
        result.nonce = data.nonce;
        window.parent.postMessage(result, '*');
      }
    });
  }
  bindPreview();

  var closedForPrint = [];
  window.addEventListener('beforeprint', function () {
    closedForPrint = Array.from(root.querySelectorAll('details:not([open])'));
    closedForPrint.forEach(function (node) {
      node.open = true;
    });
  });
  window.addEventListener('afterprint', function () {
    closedForPrint.forEach(function (node) {
      node.open = false;
    });
    closedForPrint = [];
  });
  // 受控资源：矩阵维度聚焦与图内焦点/路径/步骤；全部作用域限定在所属实例，不监听页面滚动
  function setupVisuals() {
    var matrixFigures = root.querySelectorAll('.st-visual[data-view="matrix"]');
    for (var m = 0; m < matrixFigures.length; m++) {
      (function (figure) {
        var buttons = figure.querySelectorAll('button[data-st-action="matrix"]');
        var table = figure.querySelector('.st-visual-matrix-table');
        var status = figure.querySelector('.st-visual-status');
        if (!table) return;
        function choose(column) {
          var headers = Array.prototype.slice.call(table.querySelectorAll('thead th'));
          var index = -1;
          for (var i = 0; i < headers.length; i++) {
            if (column !== '' && headers[i].textContent === column) index = i;
          }
          var cells = table.querySelectorAll('[data-st-col]');
          for (var c = 0; c < cells.length; c++) {
            var cell = cells[c];
            var col = Number(cell.getAttribute('data-st-col'));
            var focus = index >= 0 && col === index;
            var dim = index >= 0 && col !== index && col !== 0;
            cell.classList.toggle('is-focus', focus);
            cell.classList.toggle('is-dim', dim);
          }
          for (var b = 0; b < buttons.length; b++) {
            buttons[b].setAttribute(
              'aria-pressed',
              buttons[b].getAttribute('data-st-column') === column ? 'true' : 'false'
            );
          }
          if (status) status.textContent = column === '' ? '显示全部维度' : '正在突出：' + column;
        }
        for (var b = 0; b < buttons.length; b++) {
          buttons[b].addEventListener('click', function (event) {
            choose(event.currentTarget.getAttribute('data-st-column') || '');
          });
        }
        choose(figure.getAttribute('data-column') || '');
      })(matrixFigures[m]);
    }

    root.querySelectorAll('.st-visual-graph').forEach(setupGraph);
  }

  // 拓扑、路径与关联步骤由编译器按原图计算。运行时只维护当前实例的选择。
  function setupGraph(graph) {
    const nodes = new Map(Array.from(graph.querySelectorAll('.st-visual-node'), (el) => [el.dataset.stNode, el]));
    const edges = Array.from(graph.querySelectorAll('.st-visual-edge'));
    const steps = Array.from(graph.querySelectorAll('[data-st-step]'));
    const detail = graph.querySelector('.st-visual-detail');
    const initial = detail.textContent;
    const hint = graph.querySelector('.st-visual-hint');
    const pathButton = graph.querySelector('[data-st-action="path"]');
    const prev = graph.querySelector('[data-st-action="prev-step"]');
    const next = graph.querySelector('[data-st-action="next-step"]');
    const status = graph.querySelector('.st-visual-step-nav small');
    const label = (id) => nodes.get(id).dataset.stLabel;
    let selection = null;
    let stepIndex = -1;

    function showStep(index) {
      stepIndex = index;
      steps.forEach((button, i) => {
        button.setAttribute('aria-pressed', String(i === index));
      });
      if (!steps.length) return;
      status.textContent = index < 0 ? `共 ${steps.length} 步` : `第 ${index + 1} / ${steps.length} 步`;
      prev.disabled = index === 0;
      next.disabled = index === steps.length - 1;
    }

    function focusText(id) {
      const node = nodes.get(id).dataset;
      const up = [],
        down = [];
      for (const { dataset: edge } of edges) {
        const suffix = edge.stLabel ? `（${edge.stLabel}）` : '';
        if (edge.stTo === id) up.push(label(edge.stFrom) + suffix);
        if (edge.stFrom === id) down.push(label(edge.stTo) + suffix);
      }
      const lines = [node.stLabel + (node.stRole ? `（${node.stRole}）` : '')];
      if (node.stNote) lines.push(node.stNote);
      lines.push('直接上游：' + (up.join('、') || '无'), '直接下游：' + (down.join('、') || '无'));
      return lines.join('\n');
    }

    function highlight(focus, path) {
      const neighbors = new Set();
      for (const edge of edges) {
        const { stFrom: from, stTo: to } = edge.dataset;
        const related = focus === from || focus === to;
        if (related) neighbors.add(focus === from ? to : from);
        const onPath = path.some((id, i) => i > 0 && id === to && path[i - 1] === from);
        edge.classList.toggle('is-path', onPath);
        edge.classList.toggle('is-neighbor', related);
        edge.classList.toggle('is-dim', !!(focus || path.length) && !onPath && !related);
      }
      for (const [id, node] of nodes) {
        const selected = id === focus || path.includes(id);
        node.classList.toggle('is-focus', id === focus);
        node.classList.toggle('is-path', path.includes(id));
        node.classList.toggle('is-neighbor', !selected && neighbors.has(id));
        node.classList.toggle('is-dim', !!(focus || path.length) && !selected && !neighbors.has(id));
        node.setAttribute('aria-pressed', String(selected));
      }
    }

    function select(value) {
      selection = value;
      const tracing = value?.kind === 'path';
      pathButton?.setAttribute('aria-pressed', String(tracing));
      hint.textContent = '';
      const step = value?.kind === 'step' ? steps[value.index] : undefined;
      const focus = value?.kind === 'node' ? value.id : step?.dataset.stTargetNode;
      const related = focus && steps.length ? Number(nodes.get(focus).dataset.relatedStep) : -1;
      showStep(step ? value.index : related);
      let path = step?.dataset.stTargetPath?.split(' ') ?? [];
      let text = focus ? focusText(focus) : initial;
      if (tracing) {
        const { start, end } = value;
        if (!start) hint.textContent = '请选择起点';
        else if (!end) {
          path = [start];
          text = `已选择起点：${label(start)}，请选择终点。`;
        } else {
          const route = new Map(JSON.parse(nodes.get(start).dataset.routes)).get(end);
          if (route) {
            path = route.path;
            if (route.multiple) hint.textContent = '材料里有多条路径，这里显示其中一条。';
          } else {
            text = '没有已记录的有向路径';
          }
        }
      }
      if (path.length > 1) text = '有向路径：' + path.map(label).join(' → ');
      if (stepIndex >= 0) {
        const button = steps[stepIndex];
        const description = button.querySelector('span')?.textContent;
        text += '\n相关步骤：' + button.querySelector('strong').textContent + (description ? ' · ' + description : '');
      }
      detail.textContent = text;
      highlight(focus, path);
    }

    function pick(id) {
      if (selection?.kind === 'path') {
        const { start, end } = selection;
        select(start && !end && id !== start ? { kind: 'path', start, end: id } : { kind: 'path', start: id });
      } else {
        select(nodes.get(id).classList.contains('is-focus') ? null : { kind: 'node', id });
      }
    }
    for (const [id, node] of nodes) {
      node.addEventListener('click', () => pick(id));
      node.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        pick(id);
      });
    }
    steps.forEach((button, index) => button.addEventListener('click', () => select({ kind: 'step', index })));
    prev?.addEventListener('click', () => select({ kind: 'step', index: Math.max(0, stepIndex - 1) }));
    next?.addEventListener('click', () => select({ kind: 'step', index: stepIndex + 1 }));
    pathButton?.addEventListener('click', () => select(selection?.kind === 'path' ? null : { kind: 'path' }));
    graph.querySelector('[data-st-action="reset"]').addEventListener('click', () => select(null));
    graph.addEventListener('keydown', (event) => {
      if (!selection || event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      select(null);
    });
  }
  setupVisuals();

  collectTargets();
  applyBindings();
  updateScroll();
  if (window.parent !== window) {
    // 预览中通知外壳已就绪
    try {
      window.parent.postMessage({ type: 'st-ready' }, '*');
    } catch (e) {
      void e;
    }
  }
})();
