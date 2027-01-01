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
            buttons[b].setAttribute('aria-pressed', buttons[b].getAttribute('data-st-column') === column ? 'true' : 'false');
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

    var graphs = root.querySelectorAll('.st-visual-graph');
    for (var gIndex = 0; gIndex < graphs.length; gIndex++) {
      (function (graph) {
        var kind = graph.getAttribute('data-visual-kind');
        var nodeEls = Array.prototype.slice.call(graph.querySelectorAll('.st-visual-node'));
        var edgeEls = Array.prototype.slice.call(graph.querySelectorAll('.st-visual-edge'));
        var stepEls = Array.prototype.slice.call(graph.querySelectorAll('[data-st-step]'));
        var detail = graph.querySelector('.st-visual-detail');
        var hint = graph.querySelector('.st-visual-hint');
        var initialDetail = detail ? detail.textContent : '';
        var stepStatus = graph.querySelector('.st-visual-step-nav small');
        var pathButton = graph.querySelector('button[data-st-action="path"]');
        var byId = Object.create(null);
        nodeEls.forEach(function (el) {
          byId[el.getAttribute('data-st-node')] = el;
        });
        var incoming = Object.create(null);
        var outgoing = Object.create(null);
        edgeEls.forEach(function (edge) {
          var from = edge.getAttribute('data-st-from');
          var to = edge.getAttribute('data-st-to');
          var label = edge.getAttribute('data-st-label') || '';
          (outgoing[from] || (outgoing[from] = [])).push({ id: to, label: label });
          (incoming[to] || (incoming[to] = [])).push({ id: from, label: label });
        });
        function labelOf(id) {
          var el = byId[id];
          return el.getAttribute('data-st-label');
        }
        function roleOf(id) {
          var el = byId[id];
          return el ? el.getAttribute('data-st-role') || '' : '';
        }
        function noteOf(id) {
          var el = byId[id];
          return el ? el.getAttribute('data-st-note') || '' : '';
        }
        function relations(id) {
          var list = outgoing[id] || [];
          var back = incoming[id] || [];
          return { outgoing: list, incoming: back };
        }
        function clearClasses() {
          nodeEls.forEach(function (el) {
            el.classList.remove('is-focus', 'is-neighbor', 'is-path', 'is-dim');
            el.setAttribute('aria-pressed', 'false');
          });
          edgeEls.forEach(function (el) {
            el.classList.remove('is-neighbor', 'is-path', 'is-dim');
          });
        }
        var focusId = null;
        var startId = null;
        var endId = null;
        var pathMode = false;
        var stepIndex = -1;
        var activePath = null;

        function stepTarget(button) {
          var targetNode = button.getAttribute('data-st-target-node');
          var targetPath = button.getAttribute('data-st-target-path');
          if (targetNode) return { type: 'node', id: targetNode };
          if (targetPath) return { type: 'path', nodes: targetPath.split(' ').filter(Boolean) };
          return null;
        }
        function updateSteps() {
          for (var i = 0; i < stepEls.length; i++) {
            var active = i === stepIndex;
            stepEls[i].setAttribute('aria-pressed', active ? 'true' : 'false');
            var row = stepEls[i].parentElement;
            if (row) row.setAttribute('data-active', active ? 'true' : 'false');
          }
          if (stepStatus) {
            stepStatus.textContent = stepIndex < 0 ? '共 ' + stepEls.length + ' 步' : '第 ' + (stepIndex + 1) + ' / ' + stepEls.length + ' 步';
          }
        }
        function applyPath(nodes) {
          activePath = nodes || null;
          if (!activePath) return;
          var set = Object.create(null);
          activePath.forEach(function (id) {
            set[id] = true;
          });
          nodeEls.forEach(function (el) {
            var id = el.getAttribute('data-st-node');
            var on = !!set[id];
            el.classList.toggle('is-path', on);
            el.classList.toggle('is-dim', !on);
            el.setAttribute('aria-pressed', on ? 'true' : 'false');
          });
          var pairs = Object.create(null);
          for (var i = 1; i < activePath.length; i++) pairs[activePath[i - 1] + '\u0001' + activePath[i]] = true;
          edgeEls.forEach(function (el) {
            var key = el.getAttribute('data-st-from') + '\u0001' + el.getAttribute('data-st-to');
            var on = !!pairs[key];
            el.classList.toggle('is-path', on);
            el.classList.toggle('is-dim', !on);
          });
        }
        function showFocus(id, keepStep) {
          focusId = id;
          if (!keepStep) {
            stepIndex = stepEls.findIndex(function (button) {
              return button.getAttribute('data-st-target-node') === id;
            });
            if (stepIndex < 0) {
              stepIndex = stepEls.findIndex(function (button) {
                var target = stepTarget(button);
                return target && target.type === 'path' && target.nodes.includes(id);
              });
            }
            updateSteps();
          }
          clearClasses();
          var rel = relations(id);
          var neighbor = Object.create(null);
          rel.outgoing.forEach(function (item) {
            neighbor[item.id] = true;
          });
          rel.incoming.forEach(function (item) {
            neighbor[item.id] = true;
          });
          nodeEls.forEach(function (el) {
            var current = el.getAttribute('data-st-node');
            var focused = current === id;
            var related = !!neighbor[current];
            el.classList.toggle('is-focus', focused);
            el.classList.toggle('is-neighbor', related && !focused);
            el.classList.toggle('is-dim', !focused && !related);
            el.setAttribute('aria-pressed', focused ? 'true' : 'false');
          });
          edgeEls.forEach(function (el) {
            var from = el.getAttribute('data-st-from');
            var to = el.getAttribute('data-st-to');
            var related = from === id || to === id;
            el.classList.toggle('is-neighbor', related);
            el.classList.toggle('is-dim', !related);
          });
          if (detail) {
            var lines = [];
            lines.push(labelOf(id) + (roleOf(id) ? '（' + roleOf(id) + '）' : ''));
            if (noteOf(id)) lines.push(noteOf(id));
            var up = rel.incoming.map(function (item) {
              return labelOf(item.id) + (item.label ? '（' + item.label + '）' : '');
            });
            var down = rel.outgoing.map(function (item) {
              return labelOf(item.id) + (item.label ? '（' + item.label + '）' : '');
            });
            lines.push('直接上游：' + (up.length ? up.join('、') : '无'));
            lines.push('直接下游：' + (down.length ? down.join('、') : '无'));
            if (stepIndex >= 0 && stepEls[stepIndex]) {
              lines.push('相关步骤：' + stepEls[stepIndex].textContent);
            }
            detail.textContent = lines.join('\n');
          }
        }
        function findPath(from, to) {
          if (!from || !to || from === to) return null;
          var queue = [from];
          var previous = Object.create(null);
          previous[from] = '';
          var visited = Object.create(null);
          visited[from] = true;
          while (queue.length) {
            var current = queue.shift();
            if (current === to) break;
            var list = outgoing[current] || [];
            for (var i = 0; i < list.length; i++) {
              var next = list[i].id;
              if (visited[next] || !byId[next]) continue;
              visited[next] = true;
              previous[next] = current;
              queue.push(next);
            }
          }
          if (!(to in previous)) return null;
          var path = [to];
          var cursor = to;
          while (cursor !== from) {
            cursor = previous[cursor];
            if (!cursor) return null;
            path.unshift(cursor);
          }
          return path;
        }
        function multiplePaths(from, to) {
          var count = 0;
          var seen = Object.create(null);
          seen[from] = true;
          function walk(id) {
            if (count > 1) return;
            if (id === to) {
              count++;
              return;
            }
            var list = outgoing[id] || [];
            for (var i = 0; i < list.length; i++) {
              var next = list[i].id;
              if (seen[next] || !byId[next]) continue;
              seen[next] = true;
              walk(next);
              delete seen[next];
            }
          }
          walk(from);
          return count > 1;
        }
        function showPath() {
          if (!hint) return;
          if (!pathMode) {
            hint.textContent = '';
            return;
          }
          if (!startId) hint.textContent = '请选择起点';
          else if (!endId) hint.textContent = '请选择终点';
          else hint.textContent = findPath(startId, endId) ? '已显示路径' : '没有已记录的有向路径';
        }
        function updatePath() {
          clearClasses();
          focusId = null;
          if (activePath) {
            applyPath(activePath);
            if (detail) detail.textContent = '有向路径：' + activePath.map(labelOf).join(' → ');
            return;
          }
          if (startId && endId) {
            var path = findPath(startId, endId);
            clearClasses();
            if (path) {
              applyPath(path);
              var extra = multiplePaths(startId, endId) ? '（材料里有多条路径，这里显示其中一条，不是全部）' : '';
              if (detail) detail.textContent = '有向路径：' + path.map(labelOf).join(' → ') + extra;
            } else if (detail) {
              detail.textContent = '没有已记录的有向路径';
            }
            return;
          }
          if (startId) {
            var el = byId[startId];
            if (el) {
              el.classList.add('is-path');
              el.setAttribute('aria-pressed', 'true');
            }
            if (detail) detail.textContent = '已选择起点：' + labelOf(startId) + '，请选择终点。';
            return;
          }
          if (detail) detail.textContent = initialDetail;
        }
        function clearAll() {
          focusId = null;
          startId = null;
          endId = null;
          stepIndex = -1;
          activePath = null;
          pathMode = false;
          clearClasses();
          updateSteps();
          if (pathButton) pathButton.setAttribute('aria-pressed', 'false');
          if (detail) detail.textContent = initialDetail;
          showPath();
        }
        function selectStep(index) {
          var button = stepEls[index];
          if (!button) return;
          stepIndex = index;
          focusId = null;
          pathMode = false;
          startId = null;
          endId = null;
          activePath = null;
          if (pathButton) pathButton.setAttribute('aria-pressed', 'false');
          clearClasses();
          updateSteps();
          showPath();
          var target = stepTarget(button);
          if (!target) return;
          if (target.type === 'node') {
            showFocus(target.id, true);
          } else {
            startId = target.nodes[0] || null;
            endId = target.nodes[target.nodes.length - 1] || null;
            applyPath(target.nodes);
            if (detail) detail.textContent = '步骤「' + button.textContent + '」\n有向路径：' + target.nodes.map(labelOf).join(' → ');
          }
        }
        function clickNode(id) {
          if (kind === 'workflow' && pathMode) {
            activePath = null;
            stepIndex = -1;
            updateSteps();
            if (!startId) startId = id;
            else if (!endId && id !== startId) endId = id;
            else {
              startId = id;
              endId = null;
            }
            updatePath();
            showPath();
            return;
          }
          if (focusId === id) return clearAll();
          startId = null;
          endId = null;
          activePath = null;
          showFocus(id);
          showPath();
        }
        nodeEls.forEach(function (el) {
          var id = el.getAttribute('data-st-node');
          el.addEventListener('click', function () {
            clickNode(id);
          });
          el.addEventListener('keydown', function (event) {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            clickNode(id);
          });
        });
        stepEls.forEach(function (button, index) {
          button.addEventListener('click', function () {
            selectStep(index);
          });
        });
        var prevButton = graph.querySelector('button[data-st-action="prev-step"]');
        var nextButton = graph.querySelector('button[data-st-action="next-step"]');
        if (prevButton)
          prevButton.addEventListener('click', function () {
            selectStep(stepIndex < 0 ? 0 : Math.max(0, stepIndex - 1));
          });
        if (nextButton)
          nextButton.addEventListener('click', function () {
            selectStep(stepIndex < 0 ? 0 : Math.min(stepEls.length - 1, stepIndex + 1));
          });
        if (pathButton)
          pathButton.addEventListener('click', function () {
            pathMode = !pathMode;
            pathButton.setAttribute('aria-pressed', pathMode ? 'true' : 'false');
            startId = null;
            endId = null;
            focusId = null;
            activePath = null;
            stepIndex = -1;
            clearClasses();
            updateSteps();
            if (detail) detail.textContent = initialDetail;
            showPath();
          });
        var resetButton = graph.querySelector('button[data-st-action="reset"]');
        if (resetButton) resetButton.addEventListener('click', clearAll);
        graph.addEventListener('keydown', function (event) {
          if (event.key !== 'Escape' || event.defaultPrevented) return;
          event.preventDefault();
          clearAll();
        });
      })(graphs[gIndex]);
    }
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
