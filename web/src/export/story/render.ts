import katex from 'katex';
import { webUrl } from '@shared/urls.ts';
import { h, setVars, svgEl } from './dom.ts';
import { dataview } from './dataview.ts';
import { renderVisual } from './visual.ts';
import type { VisualResource } from '@shared/visual/resource.ts';
import type { Art, ContentItem, Interaction, PageSpec, Scene, StoryAsset, StoryNode } from '@shared/export/page.ts';
import { artVariables } from './tokens.ts';
import { flattenScene, type FlatNode } from './tree.ts';

// 纯渲染：把校验后的 PageSpec 生成语义 HTML 节点（DOM API），不拼接 HTML 字符串、不执行材料代码。
// 所有用户/模型文本通过 textContent 写入；属性值只来自受控枚举或数值。

export type RenderOptions = {
  /** 资源 id → 可直接放进 img src 的地址（已内嵌的 data URL 或预览用 object URL）。 */
  assetUrl: (assetId: string) => string | undefined;
  /** 来源链接 ref → 公开来源；未提供的链接不渲染为可点击地址。 */
  sources: { ref: string; title: string; url: string }[];
  /** 图表内容 id 或 visual 资源编号 → 已编译为 data URL 的 SVG。 */
  diagrams?: Map<string, string>;
  /** 已确认材料编号 → 从同一原文提取的受控可视化资源。 */
  visuals?: Map<string, VisualResource>;
  /** 节标题显示序号（索引页），默认关闭。 */
  numbered?: boolean;
};

type RenderContext = { sceneId: string; used: Set<string> };
type ShapeNode = Extract<StoryNode, { type: 'shape' }>;
function shapeGeometry(node: ShapeNode) {
  const from: [number, number] = node.from ?? (node.shape === 'ring' || node.shape === 'dot' ? [100, 100] : [20, 50]);
  const to: [number, number] = node.to ?? (node.shape === 'rect' ? [180, 120] : [180, 50]);
  const points = node.shape === 'path' && node.points ? node.points : [from, to];
  let minX = Math.min(...points.map((p) => p[0]));
  let maxX = Math.max(...points.map((p) => p[0]));
  let minY = Math.min(...points.map((p) => p[1]));
  let maxY = Math.max(...points.map((p) => p[1]));
  const bend = node.shape === 'curve' ? (node.bend ?? 24) : node.shape === 'underline' ? (node.bend ?? 0) : 0;
  const pad = Math.max(node.shape === 'arrow' ? 10 : 4, Math.abs(bend) / 2 + 4);
  if (node.shape === 'ring' || node.shape === 'dot') {
    const r =
      node.radius ?? (node.to ? Math.hypot(node.to[0] - from[0], node.to[1] - from[1]) : node.shape === 'dot' ? 6 : 40);
    minX = from[0] - r - 4;
    maxX = from[0] + r + 4;
    minY = from[1] - r - 4;
    maxY = from[1] + r + 4;
  } else {
    minX -= pad;
    maxX += pad;
    minY -= pad;
    maxY += pad;
  }
  const width = Math.max(1, maxX - minX);
  const height = Math.max(1, maxY - minY);
  return { from, to, minX, minY, width, height };
}

function drawShape(node: ShapeNode, svg: SVGElement, from: [number, number], to: [number, number]) {
  const line = (el: SVGElement) => {
    el.setAttribute('pathLength', '1');
    svg.append(el);
  };
  switch (node.shape) {
    case 'line':
    case 'arrow': {
      line(svgEl('line', { x1: from[0], y1: from[1], x2: to[0], y2: to[1] }));
      if (node.shape === 'arrow') {
        const angle = Math.atan2(to[1] - from[1], to[0] - from[0]);
        const size = 7 + (node.weight === 'bold' ? 3 : 0);
        const ax = to[0] - size * Math.cos(angle - 0.45);
        const ay = to[1] - size * Math.sin(angle - 0.45);
        const bx = to[0] - size * Math.cos(angle + 0.45);
        const by = to[1] - size * Math.sin(angle + 0.45);
        const head = svgEl('path', {
          d: `M${ax.toFixed(2)} ${ay.toFixed(2)} L${to[0]} ${to[1]} L${bx.toFixed(2)} ${by.toFixed(2)}`,
        });
        head.setAttribute('pathLength', '1');
        svg.append(head);
      }
      break;
    }
    case 'curve': {
      const mx = (from[0] + to[0]) / 2;
      const my = (from[1] + to[1]) / 2;
      const dx = to[0] - from[0];
      const dy = to[1] - from[1];
      const len = Math.hypot(dx, dy) || 1;
      const bend = node.bend ?? 24;
      const cx = mx - (dy / len) * bend;
      const cy = my + (dx / len) * bend;
      line(svgEl('path', { d: `M${from[0]} ${from[1]} Q${cx.toFixed(2)} ${cy.toFixed(2)} ${to[0]} ${to[1]}` }));
      break;
    }
    case 'underline': {
      const dips = node.bend ?? 0;
      const cx = (from[0] + to[0]) / 2;
      const cy = from[1] + dips;
      line(svgEl('path', { d: `M${from[0]} ${from[1]} Q${cx} ${cy} ${to[0]} ${to[1]}` }));
      break;
    }
    case 'path': {
      const pts = node.points ?? [from, to];
      let d = `M${pts[0][0]} ${pts[0][1]}`;
      if (pts.length === 2) d += ` L${pts[1][0]} ${pts[1][1]}`;
      else {
        for (let i = 1; i < pts.length - 1; i++) {
          const mx = (pts[i][0] + pts[i + 1][0]) / 2;
          const my = (pts[i][1] + pts[i + 1][1]) / 2;
          d += ` Q${pts[i][0]} ${pts[i][1]} ${mx.toFixed(2)} ${my.toFixed(2)}`;
        }
        d += ` L${pts[pts.length - 1][0]} ${pts[pts.length - 1][1]}`;
      }
      if (node.closed) d += ' Z';
      line(svgEl('path', { d }));
      break;
    }
    case 'rect': {
      const x = Math.min(from[0], to[0]);
      const y = Math.min(from[1], to[1]);
      const w = Math.abs(to[0] - from[0]);
      const hh = Math.abs(to[1] - from[1]);
      const rect = svgEl('rect', { x, y, width: w, height: hh, rx: node.radius ?? 6 });
      rect.setAttribute('pathLength', '1');
      svg.append(rect);
      break;
    }
    case 'ring':
    case 'dot': {
      const r = node.radius ?? (node.to ? Math.hypot(to[0] - from[0], to[1] - from[1]) : node.shape === 'dot' ? 6 : 40);
      const circle = svgEl('circle', { cx: from[0], cy: from[1], r });
      circle.setAttribute('pathLength', '1');
      svg.append(circle);
      break;
    }
    default:
      break;
  }
}

export class StoryRenderer {
  private content: Map<string, ContentItem>;
  private assets: Map<string, StoryAsset>;
  private interactions: Map<string, Interaction>;
  private options: RenderOptions;
  private visualCount = 0;

  constructor(
    private spec: PageSpec,
    options: RenderOptions
  ) {
    this.options = options;
    this.content = new Map(spec.content.map((item) => [item.id, item]));
    this.assets = new Map(spec.assets.map((item) => [item.id, item]));
    this.interactions = new Map((spec.interactions ?? []).map((item) => [item.id, item]));
  }

  render(): HTMLElement {
    const root = h('div', 'st-root');
    root.dataset.texture = this.spec.art.texture;
    root.dataset.motion = this.spec.motion ?? 'full';
    root.setAttribute('style', artVariables(this.spec.art));
    const skip = h('a', 'st-skip', '跳到正文');
    skip.href = '#st-main';
    root.append(skip);
    const main = h('main');
    main.id = 'st-main';
    for (const [index, scene] of this.spec.scenes.entries()) {
      main.append(this.scene(scene, index));
    }
    if (this.spec.ending) main.append(this.ending());
    root.append(main);
    return root;
  }

  private scene(scene: Scene, index: number): HTMLElement {
    const section = h('section', 'st-scene');
    section.dataset.scene = scene.id;
    section.dataset.sceneName = scene.name;
    if (scene.background) section.dataset.bg = scene.background;
    if (scene.pad) section.dataset.pad = scene.pad;
    if (scene.height) section.dataset.height = scene.height;
    if (scene.motion && scene.motion.enter !== 'none') {
      section.dataset.enter = scene.motion.enter;
      setVars(section, {
        '--enter-delay': `${scene.motion.delayMs ?? 0}ms`,
        '--enter-dur': `${scene.motion.durationMs ?? 480}ms`,
      });
    }
    section.setAttribute('aria-label', this.spec.scenes.length > 1 ? `第 ${index + 1} 幕：${scene.name}` : scene.name);
    const wrap = h('div', 'st-wrap');
    wrap.append(this.node(scene.layout, { sceneId: scene.id, used: new Set() }));
    section.append(wrap);
    return section;
  }

  private ending(): HTMLElement {
    const ending = this.spec.ending!;
    const section = h('footer', 'st-ending');
    const inner = h('div', 'st-ending-inner');
    if (ending.quote) {
      const item = this.content.get(ending.quote);
      if (item?.kind === 'text') {
        const quote = h('blockquote', 'st-ending-quote');
        quote.textContent = item.text;
        inner.append(quote);
        if (item.source) inner.append(h('p', 'st-ending-source', `—— ${item.source}`));
      }
    }
    if (ending.signature) inner.append(h('p', 'st-ending-signature', ending.signature));
    if (ending.note) inner.append(h('p', 'st-ending-note', ending.note));
    section.append(inner);
    return section;
  }

  private node(node: StoryNode, ctx: RenderContext): HTMLElement {
    const wrapper = h('div', 'st-node');
    wrapper.dataset.nodeType = node.type;
    if (node.id) wrapper.dataset.node = node.id;
    if (node.span !== undefined) wrapper.style.setProperty('--span', String(node.span));
    if (node.start !== undefined) wrapper.style.setProperty('--start', String(node.start));
    if (node.row !== undefined) wrapper.style.setProperty('--row', String(node.row));
    if (node.rowSpan !== undefined) wrapper.style.setProperty('--rowspan', String(node.rowSpan));
    if (node.mSpan !== undefined) wrapper.style.setProperty('--mspan', String(node.mSpan));
    if (node.mStart !== undefined) wrapper.style.setProperty('--mstart', String(node.mStart));
    if (node.mOrder !== undefined) wrapper.style.setProperty('--morder', String(node.mOrder));
    if (node.tone) wrapper.dataset.tone = node.tone;

    if ('items' in node && node.type !== 'layers' && node.type !== 'list' && node.type !== 'sources') {
      wrapper.classList.add('st-node-container');
    }

    switch (node.type) {
      case 'grid':
        this.renderGrid(node, wrapper, ctx);
        break;
      case 'stack':
        this.renderStack(node, wrapper, ctx);
        break;
      case 'split':
        this.renderSplit(node, wrapper, ctx);
        break;
      case 'layers':
        this.renderLayers(node, wrapper, ctx);
        break;
      case 'sticky':
        this.renderSticky(node, wrapper, ctx);
        break;
      case 'rail':
        this.renderRail(node, wrapper, ctx);
        break;
      case 'details':
        this.renderDetails(node, wrapper, ctx);
        break;
      default:
        wrapper.append(this.leaf(node));
    }
    return wrapper;
  }

  private renderGrid(node: Extract<StoryNode, { type: 'grid' }>, wrapper: HTMLElement, ctx: RenderContext) {
    wrapper.classList.add('st-grid');
    wrapper.style.setProperty('--cols', String(node.columns ?? 12));
    if (node.rows) wrapper.style.gridTemplateRows = `repeat(${node.rows}, auto)`;
    if (node.gap) wrapper.dataset.gap = node.gap;
    if (node.align) wrapper.style.alignItems = node.align;
    wrapper.append(...node.items.map((child) => this.node(child, ctx)));
  }

  private renderStack(node: Extract<StoryNode, { type: 'stack' }>, wrapper: HTMLElement, ctx: RenderContext) {
    wrapper.classList.add('st-stack');
    wrapper.dataset.direction = node.direction;
    if (node.gap) wrapper.dataset.gap = node.gap;
    if (node.align) wrapper.dataset.align = node.align;
    if (node.justify) wrapper.dataset.justify = node.justify;
    if (node.wrap) wrapper.dataset.wrap = 'true';
    wrapper.append(...node.items.map((child) => this.node(child, ctx)));
  }

  private renderSplit(node: Extract<StoryNode, { type: 'split' }>, wrapper: HTMLElement, ctx: RenderContext) {
    wrapper.classList.add('st-split');
    if (node.collapse) wrapper.dataset.collapse = node.collapse;
    if (node.ratio) wrapper.dataset.ratio = node.ratio;
    if (node.gap) wrapper.dataset.gap = node.gap;
    if (node.reverseMobile) wrapper.dataset.reverse = 'true';
    const first = this.node(node.first, ctx);
    first.classList.add('st-split-first');
    const second = this.node(node.second, ctx);
    second.classList.add('st-split-second');
    wrapper.append(first, second);
  }

  private renderLayers(node: Extract<StoryNode, { type: 'layers' }>, wrapper: HTMLElement, ctx: RenderContext) {
    wrapper.classList.add('st-layers');
    if (node.ratio) wrapper.dataset.ratio = node.ratio;
    const base = node.items.filter((item) => item.layer !== 'over');
    const over = node.items.filter((item) => item.layer === 'over');
    if (base.length) {
      const baseWrap = h('div', 'st-layer-base');
      const flow = h('div', 'st-layers-flow');
      flow.append(...base.map((item) => this.node(item.node, ctx)));
      baseWrap.append(flow);
      wrapper.append(baseWrap);
    }
    for (const item of over) {
      const layer = h('div', 'st-layer-over');
      if (item.x !== undefined) layer.style.left = `${item.x}%`;
      if (item.y !== undefined) layer.style.top = `${item.y}%`;
      layer.style.width = `${item.width ?? 40}%`;
      if (item.x !== undefined && item.align === 'center') layer.style.transform = 'translateX(-50%)';
      if (item.x !== undefined && item.align === 'right') layer.style.transform = 'translateX(-100%)';
      layer.append(this.node(item.node, ctx));
      wrapper.append(layer);
    }
  }

  private renderSticky(node: Extract<StoryNode, { type: 'sticky' }>, wrapper: HTMLElement, ctx: RenderContext) {
    wrapper.classList.add('st-sticky');
    if (node.side) wrapper.dataset.side = node.side;
    if (node.length) wrapper.dataset.length = node.length;
    if (node.mobileSticky) wrapper.dataset.mobileSticky = 'true';
    const visual = h('div', 'st-sticky-visual');
    visual.append(this.node(node.visual, ctx));
    const steps = h('div', 'st-sticky-steps');
    node.steps.forEach((step, index) => {
      const row = h('div', 'st-sticky-step');
      row.dataset.step = String(index);
      row.append(this.node(step, ctx));
      steps.append(row);
    });
    if (node.side === 'right') wrapper.append(steps, visual);
    else wrapper.append(visual, steps);
  }

  private renderRail(node: Extract<StoryNode, { type: 'rail' }>, wrapper: HTMLElement, ctx: RenderContext) {
    const outer = h('div', 'st-rail-wrap');
    if (node.label) outer.append(h('p', 'st-rail-label', node.label));
    const rail = h('div', 'st-rail');
    rail.setAttribute('role', 'list');
    rail.tabIndex = 0;
    rail.append(
      ...node.items.map((child) => {
        const item = this.node(child, ctx);
        item.setAttribute('role', 'listitem');
        return item;
      })
    );
    outer.append(rail);
    wrapper.append(outer);
  }

  private renderDetails(node: Extract<StoryNode, { type: 'details' }>, wrapper: HTMLElement, ctx: RenderContext) {
    const details = h('details', 'st-details');
    if (node.open) details.open = true;
    const summary = h('summary', undefined, node.summary);
    const body = h('div', 'st-details-body');
    body.append(this.node(node.content, ctx));
    details.append(summary, body);
    wrapper.append(details);
  }

  private leaf(
    node: Exclude<StoryNode, { type: 'grid' | 'stack' | 'split' | 'layers' | 'sticky' | 'rail' | 'details' }>
  ): HTMLElement {
    switch (node.type) {
      case 'text':
        return this.renderText(node);
      case 'figure':
        return this.renderFigure(node);
      case 'stat':
        return this.renderStat(node);
      case 'formula':
        return this.renderFormula(node);
      case 'code':
        return this.renderCode(node);
      case 'diagram':
        return this.renderDiagram(node);
      case 'list':
        return this.renderList(node);
      case 'sources':
        return this.renderSources(node);
      case 'visual':
        return this.renderVisual(node);
      case 'shape':
        return this.shape(node);
      case 'badge':
        return h('span', 'st-badge', node.text);
      case 'dataview':
        return dataview(this.content.get(node.content), node);
      case 'spacer': {
        const spacer = h('div', 'st-spacer');
        spacer.dataset.size = node.size;
        return spacer;
      }
      case 'control':
        return this.control(node);
      default:
        return h('div');
    }
  }

  private renderText(node: Extract<StoryNode, { type: 'text' }>): HTMLElement {
    const item = node.content ? this.content.get(node.content) : undefined;
    const textItem = item?.kind === 'text' ? item : undefined;
    const text = textItem?.text ?? node.text ?? node.title ?? '';
    const p = h('p', 'st-text', text);
    p.dataset.variant = node.variant;
    if (textItem?.role) p.dataset.role = textItem.role;
    else if (node.role) p.dataset.role = node.role;
    if (node.size) p.dataset.size = node.size;
    if (node.align) p.dataset.align = node.align;
    if (node.font) p.dataset.font = node.font;
    const source = textItem?.source ?? node.source;
    if (source) {
      const cite = h('span', 'st-cite', `（${source}）`);
      p.append(cite);
    } else if (textItem?.role === 'inference') {
      const cite = h('span', 'st-cite', '（推测）');
      p.append(cite);
    }
    if (node.variant === 'display' || node.variant === 'title') {
      const level = node.variant === 'display' ? 'h1' : 'h2';
      const heading = h(level, 'st-text', text);
      heading.dataset.variant = node.variant;
      if (node.align) heading.dataset.align = node.align;
      if (node.font) heading.dataset.font = node.font;
      if (node.size) heading.dataset.size = node.size;
      return heading;
    }
    return p;
  }

  private renderFigure(node: Extract<StoryNode, { type: 'figure' }>): HTMLElement {
    const item = this.content.get(node.content);
    const figure = h('figure', 'st-figure');
    if (node.frame) figure.dataset.frame = node.frame;
    if (node.ratio && node.ratio !== 'auto') {
      figure.dataset.ratio = node.ratio;
      figure.style.setProperty('--ratio', node.ratio);
    }
    figure.dataset.caption = node.caption ?? 'below';
    if (node.size) figure.dataset.size = node.size;
    const frame = h('div', 'st-figure-frame');
    const img = document.createElement('img');
    img.alt = item?.kind === 'image' ? item.alt : '图片';
    img.loading = 'eager';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    if (item?.kind === 'image') {
      const asset = this.assets.get(item.asset);
      const url = this.options.assetUrl(item.asset);
      if (url) img.src = url;
      if (asset) {
        const focus = asset.focus ?? [50, 50];
        img.style.objectPosition = `${focus[0]}% ${focus[1]}%`;
      }
    }
    frame.append(img);
    figure.append(frame);
    const caption = item?.kind === 'image' ? item.caption : undefined;
    if (caption && node.caption !== 'none') {
      const figcaption = h('figcaption', undefined, caption);
      figure.append(figcaption);
    }
    return figure;
  }

  private renderStat(node: Extract<StoryNode, { type: 'stat' }>): HTMLElement {
    const item = this.content.get(node.content);
    const wrap = h('div', 'st-stat');
    if (node.align) wrap.dataset.align = node.align;
    const value = h('span', 'st-stat-value');
    if (item?.kind === 'stat') {
      value.append(item.value);
      if (item.unit) value.append(h('span', 'st-stat-unit', item.unit));
    }
    wrap.append(value);
    const label = node.label ?? (item?.kind === 'stat' ? item.label : '');
    if (label) wrap.append(h('span', 'st-stat-label', label));
    return wrap;
  }

  private renderFormula(node: Extract<StoryNode, { type: 'formula' }>): HTMLElement {
    const item = this.content.get(node.content);
    const wrap = h('div', 'st-formula');
    if (item?.kind === 'formula') {
      try {
        const markup = katex.renderToString(item.tex, {
          displayMode: node.display !== false,
          output: 'mathml',
          trust: false,
          throwOnError: true,
          maxExpand: 500,
          maxSize: 20,
          strict: 'ignore',
        });
        const holder = h('span', 'st-formula-holder');
        // KaTeX 以 trust:false 输出的 MathML 是受控整体，不拼接材料 HTML。
        holder.innerHTML = markup;
        wrap.append(holder);
      } catch {
        throw new Error('公式无法排版，请检查公式后重做该场景。');
      }
    }
    return wrap;
  }

  private renderCode(node: Extract<StoryNode, { type: 'code' }>): HTMLElement {
    const item = this.content.get(node.content);
    const wrap = h('div', 'st-code-block');
    if (node.label) wrap.append(h('span', 'st-code-label', node.label));
    const pre = h('pre', 'st-code');
    pre.tabIndex = 0;
    pre.append(h('code', undefined, item?.kind === 'code' ? item.code : ''));
    wrap.append(pre);
    return wrap;
  }

  private renderDiagram(node: Extract<StoryNode, { type: 'diagram' }>): HTMLElement {
    const item = this.content.get(node.content);
    const src = this.options.diagrams?.get(node.content);
    if (!src) throw new Error('图表无法显示，请修改图表内容后重试。');
    const figure = h('figure', 'st-diagram');
    if (node.size) figure.dataset.size = node.size;
    const frame = h('div', 'st-diagram-frame');
    // 图表 SVG 按页面色板的 paper 预渲染；深色/强调色场景里也保持同一底色。
    frame.style.background = this.spec.art.palette.paper;
    const img = document.createElement('img');
    img.src = src;
    img.alt = item?.kind === 'mermaid' ? item.alt : '图表';
    img.loading = 'eager';
    img.decoding = 'async';
    frame.append(img);
    figure.append(frame);
    if (item?.kind === 'mermaid' && item.caption) figure.append(h('figcaption', undefined, item.caption));
    return figure;
  }

  private renderList(node: Extract<StoryNode, { type: 'list' }>): HTMLElement {
    const list = h('ul', 'st-list');
    if (node.variant) list.dataset.variant = node.variant;
    for (const entry of node.items) {
      const li = h('li');
      const contentItem = entry.content ? this.content.get(entry.content) : undefined;
      li.append(document.createTextNode(contentItem?.kind === 'text' ? contentItem.text : entry.text));
      list.append(li);
    }
    return list;
  }

  private renderSources(node: Extract<StoryNode, { type: 'sources' }>): HTMLElement {
    const wrap = h('div', 'st-sources');
    wrap.append(h('span', 'st-sources-label', node.label ?? '来源'));
    const refs = node.items ?? this.spec.sources ?? [];
    const list = h('ul', 'st-list');
    for (const ref of refs) {
      const source = this.options.sources.find((item) => item.ref === ref);
      const url = source && webUrl(source.url);
      if (!source || !url) throw new Error('网页来源不可用，请重新选择。');
      const li = h('li');
      const host = url.hostname.replace(/^www\./, '');
      const anchor = h('a', undefined, `${source.title} · ${host}`);
      anchor.href = url.href;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      li.append(anchor);
      list.append(li);
    }
    wrap.append(list);
    return wrap;
  }

  private renderVisual(node: Extract<StoryNode, { type: 'visual' }>): HTMLElement {
    const resource = this.options.visuals?.get(node.ref);
    if (!resource) throw new Error('资源展示缺少已确认的完整材料，请重新选择材料或重做该场景。');
    const instance = `stv-${++this.visualCount}`;
    return renderVisual(node, resource, {
      instance,
      ref: node.ref,
      diagrams: this.options.diagrams,
    });
  }

  private control(node: Extract<StoryNode, { type: 'control' }>): HTMLElement {
    const interaction = this.interactions.get(node.interaction);
    const wrap = h('div', 'st-control');
    if (!interaction || interaction.kind === 'hover' || interaction.kind === 'scroll')
      throw new Error('控件缺少可操作的交互。');
    wrap.dataset.control = interaction.id;
    if (interaction.kind === 'range') {
      const range = h('div', 'st-range-wrap');
      const head = h('div', 'st-range-head');
      head.append(h('label', undefined, interaction.label));
      const output = h('output', 'st-range-output');
      head.append(output);
      const input = document.createElement('input');
      input.type = 'range';
      input.className = 'st-range';
      input.min = String(interaction.min);
      input.max = String(interaction.max);
      input.step = String(interaction.step);
      input.value = String(interaction.default);
      input.setAttribute('aria-label', interaction.label);
      input.dataset.interaction = interaction.id;
      range.append(head, input);
      wrap.append(range);
      return wrap;
    }
    const group = h('div', 'st-control-group');
    group.dataset.variant = node.variant ?? (interaction.kind === 'choice' ? 'pills' : 'segments');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', interaction.label);
    if (interaction.kind === 'choice') {
      for (const option of interaction.options) {
        const button = h('button', 'st-control-btn', option.label);
        button.type = 'button';
        button.dataset.interaction = interaction.id;
        button.dataset.value = option.value;
        button.setAttribute('aria-pressed', 'false');
        if (option.hint) button.title = option.hint;
        group.append(button);
      }
    } else if (interaction.kind === 'toggle') {
      for (const [value, label] of [
        ['false', interaction.offLabel ?? '关'],
        ['true', interaction.onLabel ?? '开'],
      ] as const) {
        const button = h('button', 'st-control-btn', label);
        button.type = 'button';
        button.dataset.interaction = interaction.id;
        button.dataset.value = value;
        button.setAttribute('aria-pressed', 'false');
        group.append(button);
      }
    }
    wrap.append(group);
    return wrap;
  }

  private shape(node: Extract<StoryNode, { type: 'shape' }>): HTMLElement {
    const wrap = h('div', 'st-shape');
    wrap.dataset.shape = node.shape;
    wrap.dataset.draw = 'true';
    if (node.viewBox) wrap.dataset.viewBox = node.viewBox;
    if (node.stroke) wrap.dataset.tone = node.stroke;
    if (node.weight) wrap.dataset.weight = node.weight;
    if (node.fill) wrap.dataset.fill = 'true';
    const { from, to, minX, minY, width, height } = shapeGeometry(node);
    const svg = svgEl('svg', {
      viewBox: `${minX.toFixed(2)} ${minY.toFixed(2)} ${width.toFixed(2)} ${height.toFixed(2)}`,
      preserveAspectRatio: 'none',
    });
    svg.style.aspectRatio =
      node.viewBox === 'wide'
        ? '200 / 70'
        : node.viewBox === 'square'
          ? '1 / 1'
          : node.viewBox === 'tall'
            ? '70 / 200'
            : `${width.toFixed(2)} / ${height.toFixed(2)}`;
    if (node.viewBox === 'tall') svg.style.maxHeight = '70vh';
    svg.setAttribute('aria-hidden', 'true');
    drawShape(node, svg, from, to);
    wrap.append(svg);
    return wrap;
  }
}

/** 为指定场景生成节点定位表（预览修改面板与运行时共用）。 */
export function sceneIndex(spec: PageSpec) {
  const result = new Map<string, { scene: Scene; nodes: Map<string, FlatNode>; order: FlatNode[] }>();
  for (const scene of spec.scenes) {
    const flat = flattenScene(scene.id, scene.layout);
    result.set(scene.id, { scene, nodes: flat.nodes, order: flat.order });
  }
  return result;
}

export function renderStory(spec: PageSpec, options: RenderOptions): HTMLElement {
  return new StoryRenderer(spec, options).render();
}

export type { Art };
