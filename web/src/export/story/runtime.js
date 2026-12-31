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
