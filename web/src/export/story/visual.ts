import type { Presentation } from '@shared/presentation.ts';
import type { StoryNode } from '@shared/export/page.ts';
import {
  changeDelta,
  columnCaption,
  formatNumber,
  barScale,
  chartSeries,
  coordinateSeries,
  parseValue,
  type Chart,
  type NumericMode,
  type TableMode,
  type Pair,
  type TableData,
} from '@shared/visual/table.ts';
import { layoutTree, layoutWorkflow, stepLabel, type TreeBlock, type WorkflowBlock } from '@shared/visual/graph.ts';
import { resourceTable, type VisualResource } from '@shared/visual/resource.ts';
import { h, svgEl } from './dom.ts';

type VisualNode = Extract<StoryNode, { type: 'visual' }>;
const factLabels = { fact: '事实', exception: '例外', next: '下一步' } as const;

function tableElement(data: TableData, className = 'st-data-table'): HTMLElement {
  const wrap = h('div', 'st-table-wrap');
  const table = h('table', className);
  const thead = h('thead');
  const headRow = h('tr');
  data.headers.forEach((header, i) => {
    const th = h('th', undefined, header);
    th.scope = 'col';
    th.dataset.stCol = String(i);
    headRow.append(th);
  });
  thead.append(headRow);
  const tbody = h('tbody');
  data.rows.forEach((row) => {
    const tr = h('tr');
    row.forEach((cell, i) => {
      const node = i === 0 ? h('th', undefined, cell) : h('td', undefined, cell);
      if (i === 0) (node as HTMLTableCellElement).scope = 'row';
      node.dataset.stCol = String(i);
      tr.append(node);
    });
    tbody.append(tr);
  });
  table.append(thead, tbody);
  wrap.append(table);
  return wrap;
}

function rawData(data: TableData) {
  const details = h('details', 'st-details st-visual-data');
  details.open = true;
  details.append(h('summary', undefined, '查看原始数据'), tableElement(data));
  return details;
}

function numericView(data: Chart, view: NumericMode) {
  const { x, y, time } = chartSeries(data, view);
  const wrap = h('div', 'st-data');
  if (view === 'bars' || view === 'share') {
    const { at } = barScale(y.values);
    const total = y.values.reduce((sum, n) => sum + n, 0);
    wrap.append(h('div', 'st-visual-title', `${columnCaption(y)} ／ ${data.headers[0]}`));
    data.rows.forEach((row, i) => {
      const value = y.values[i];
      const share = view === 'share';
      const width = share ? (value / total) * 100 : Math.abs(at(value) - at(0));
      const line = h('div', 'st-data-row');
      if (value < 0) line.dataset.negative = 'true';
      line.append(h('span', 'st-data-label', row[0]));
      const track = h('div', 'st-data-track');
      const fill = h('i', 'st-data-fill');
      fill.style.width = `${width}%`;
      if (!share) fill.style.marginLeft = `${Math.min(at(value), at(0))}%`;
      track.append(fill);
      line.append(track, h('span', 'st-data-value', share ? `${width.toFixed(1)}%` : row[y.index]));
      wrap.append(line);
    });
    return wrap;
  }

  const line = view === 'line';
  const { axis, points, ticks, labels } = coordinateSeries(data, x, y, time, line);
  const caption = `${columnCaption(y)} ／ ${axis}`;
  wrap.append(h('div', 'st-visual-title', caption));
  const svg = svgEl('svg', { viewBox: '0 0 710 275', role: 'img', 'aria-label': caption });
  for (const tick of ticks) {
    svg.append(svgEl('line', { x1: 88, x2: 656, y1: tick.y, y2: tick.y, class: 'st-data-axis' }));
    const label = svgEl('text', { x: 78, y: tick.y + 4, 'text-anchor': 'end' });
    label.textContent = tick.label;
    svg.append(label);
  }
  for (const tick of labels) {
    const label = svgEl('text', { x: tick.x, y: 257, 'text-anchor': 'middle' });
    label.textContent = tick.label;
    svg.append(label);
  }
  if (line) {
    const path = points.map((p) => `${p.x},${p.y}`).join(' ');
    svg.append(svgEl('polyline', { points: path, class: 'st-data-line' }));
  }
  for (const point of points) {
    const dot = svgEl('circle', { cx: point.x, cy: point.y, r: line ? 4 : 5, class: 'st-data-dot' });
    const tip = svgEl('title');
    tip.textContent = point.detail;
    dot.append(tip);
    svg.append(dot);
  }
  const scroll = h('div', 'st-visual-scroll');
  scroll.append(svg);
  wrap.append(scroll);
  return wrap;
}

function narrativeTable(data: TableData) {
  const list = h('div', 'st-visual-rows');
  data.rows.forEach((row) => {
    const item = h('div', 'st-visual-row');
    item.append(h('strong', undefined, row[0] ?? ''));
    const rest = row.slice(1).filter(Boolean);
    if (rest.length) item.append(h('p', undefined, rest.join(' · ')));
    list.append(item);
  });
  return list;
}

function changeLine(label: string, title: string, pair: Pair) {
  return `${label}：${pair.before.text} → ${pair.after.text}（${changeDelta(pair, title)}）`;
}

function changeView(resource: Extract<VisualResource, { kind: 'table' }>) {
  const comparison = resource.chart?.comparison;
  if (!comparison) throw new Error('变化对比缺少可比较的指标。');
  const wrap = h('div', 'st-visual-changes');
  const all = [
    ...comparison.common.map((measure) => ({ measure, common: true })),
    ...comparison.measures.map((measure) => ({ measure, common: false })),
  ];
  all.forEach(({ measure, common }) => {
    const block = h('section', 'st-visual-change');
    block.append(h('strong', undefined, measure.title));
    const list = h('ul');
    if (common) {
      list.append(h('li', undefined, changeLine('', measure.title, measure.pairs[0]).replace(/^：/, '')));
    } else {
      measure.pairs.forEach((pair, i) => {
        list.append(h('li', undefined, changeLine(comparison.labels[i] ?? '', measure.title, pair)));
      });
    }
    block.append(list);
    wrap.append(block);
  });
  return wrap;
}

function diagramFrame(ctx: { diagrams?: Map<string, string>; ref: string }, alt: string) {
  const src = ctx.diagrams?.get(`visual:${ctx.ref}`);
  if (!src) throw new Error(`材料 ${ctx.ref} 的关系图无法显示，请修改材料后重试。`);
  const frame = h('div', 'st-diagram-frame');
  const img = document.createElement('img');
  img.src = src;
  img.alt = alt;
  img.decoding = 'async';
  frame.append(img);
  return frame;
}

function tableResource(
  resource: Extract<VisualResource, { kind: 'table' }>,
  view: TableMode,
  ctx: { diagrams?: Map<string, string>; ref: string },
  column?: string
) {
  if (view === 'table' || view === 'matrix') {
    const wrap = h('div', 'st-visual-matrix');
    const active = view === 'matrix' && column && resource.data.headers.indexOf(column) > 0 ? column : '';
    if (view === 'matrix') {
      const tools = h('div', 'st-visual-tools');
      tools.setAttribute('role', 'group');
      tools.setAttribute('aria-label', '突出维度');
      const addButton = (label: string, name: string) => {
        const button = h('button', 'st-visual-tool', label);
        button.type = 'button';
        button.dataset.stAction = 'matrix';
        button.dataset.stColumn = name;
        button.setAttribute('aria-pressed', name === active ? 'true' : 'false');
        tools.append(button);
      };
      addButton('全部', '');
      resource.data.headers.slice(1).forEach((header) => addButton(header, header));
      wrap.append(tools);
      const status = h('output', 'st-visual-status', active ? `正在突出：${active}` : '显示全部维度');
      status.setAttribute('aria-live', 'polite');
      wrap.append(status);
    }
    const table = tableElement(resource.data, view === 'matrix' ? 'st-data-table st-visual-matrix-table' : 'st-data-table');
    if (active) {
      const index = resource.data.headers.indexOf(active);
      table.querySelectorAll('[data-st-col]').forEach((node) => {
        const col = Number(node.getAttribute('data-st-col'));
        node.classList.toggle('is-focus', col === index);
        node.classList.toggle('is-dim', col !== index && col !== 0);
      });
    }
    wrap.append(table);
    return wrap;
  }
  if (view === 'diagram') {
    return diagramFrame(ctx, '关系图');
  }
  if (view === 'bars' || view === 'share' || view === 'line' || view === 'scatter') {
    if (!resource.chart) throw new Error('图表缺少可绘制的数据。');
    return numericView(resource.chart, view);
  }
  if (view === 'changes') return changeView(resource);
  return narrativeTable(resource.data);
}

function graphBlock(block: TreeBlock | WorkflowBlock, title: string, instance: string) {
  const layout = block.type === 'tree' ? layoutTree(block) : layoutWorkflow(block);
  const nodes = new Map(block.nodes.map((item) => [item.id, item]));
  const figure = h('div', 'st-visual-graph');
  figure.dataset.visualKind = block.type;
  const tools = h('div', 'st-visual-tools');
  tools.setAttribute('role', 'group');
  tools.setAttribute('aria-label', '图操作');
  if (block.type === 'workflow') {
    const path = h('button', 'st-visual-tool', '追踪路径');
    path.type = 'button';
    path.dataset.stAction = 'path';
    path.setAttribute('aria-pressed', 'false');
    tools.append(path);
  }
  const reset = h('button', 'st-visual-tool', '恢复全图');
  reset.type = 'button';
  reset.dataset.stAction = 'reset';
  tools.append(reset);
  figure.append(tools);
  const hint = h('p', 'st-visual-hint');
  hint.setAttribute('role', 'status');
  figure.append(hint);

  const markerId = `${instance}-arrow`;
  const svg = svgEl('svg', {
    xmlns: 'http://www.w3.org/2000/svg',
    class: 'st-visual-svg',
    viewBox: `0 0 ${layout.width} ${layout.height}`,
    width: layout.width,
    height: layout.height,
    role: 'group',
    'aria-label': title,
  });
  const defs = svgEl('defs');
  const marker = svgEl('marker', {
    id: markerId,
    viewBox: '0 0 10 10',
    refX: 9,
    refY: 5,
    markerWidth: 7,
    markerHeight: 7,
    orient: 'auto-start-reverse',
  });
  marker.append(svgEl('path', { d: 'M0 0 L10 5 L0 10 z', class: 'st-visual-arrow' }));
  defs.append(marker);
  svg.append(defs);
  layout.edges.forEach((edge) => {
    const path = svgEl('path', {
      d: edge.d,
      class: `st-visual-edge${edge.back ? ' is-back' : ''}`,
      fill: 'none',
      'marker-end': `url(#${markerId})`,
      'data-st-from': edge.from,
      'data-st-to': edge.to,
      'data-st-label': edge.label ?? '',
    });
    svg.append(path);
    if (edge.label) {
      const label = svgEl('text', { x: edge.lx, y: edge.ly, 'text-anchor': 'middle', class: 'st-visual-edge-label' });
      label.textContent = edge.label;
      svg.append(label);
    }
  });
  layout.nodes.forEach((item) => {
    const source = nodes.get(item.id)!;
    const group = svgEl('g', {
      class: 'st-visual-node',
      'data-st-node': item.id,
      'data-st-label': source.label,
      'data-st-role': source.role ?? '',
      'data-st-note': source.note ?? '',
      tabindex: 0,
      role: 'button',
      'aria-label': `${source.label}${source.role ? `，${source.role}` : ''}`,
      'aria-pressed': 'false',
    });
    group.append(svgEl('rect', { x: item.x, y: item.y, width: item.w, height: item.h, rx: 8 }));
    if (source.role) {
      const role = svgEl('text', { x: item.x + item.w / 2, y: item.y + 16, 'text-anchor': 'middle', class: 'st-visual-role' });
      role.textContent = source.role;
      group.append(role);
    }
    item.lines.forEach((line, index) => {
      const text = svgEl('text', {
        x: item.x + item.w / 2,
        y: item.y + (source.role ? 34 : 22) + index * 18,
        'text-anchor': 'middle',
        class: 'st-visual-label',
      });
      text.textContent = line;
      group.append(text);
    });
    svg.append(group);
  });
  const scroll = h('div', 'st-visual-scroll');
  scroll.tabIndex = 0;
  scroll.setAttribute('aria-label', `${block.type === 'tree' ? '知识树' : '流程图'}，可横向滚动`);
  scroll.append(svg);
  figure.append(scroll);

  if (block.type === 'workflow' && block.steps?.length) {
    const section = h('section', 'st-visual-steps');
    section.setAttribute('aria-label', '讲解步骤');
    const nav = h('div', 'st-visual-step-nav');
    const prev = h('button', 'st-visual-tool', '上一步');
    prev.type = 'button';
    prev.dataset.stAction = 'prev-step';
    const status = h('small', undefined, `共 ${block.steps.length} 步`);
    const next = h('button', 'st-visual-tool', '下一步');
    next.type = 'button';
    next.dataset.stAction = 'next-step';
    nav.append(prev, status, next);
    section.append(nav);
    const list = h('ol', 'st-visual-step-list');
    block.steps.forEach((step, index) => {
      const li = h('li');
      const button = h('button', 'st-visual-step');
      button.type = 'button';
      button.dataset.stAction = 'step';
      button.dataset.stStep = String(index);
      button.setAttribute('aria-pressed', 'false');
      if (step.target.type === 'node') button.dataset.stTargetNode = step.target.id;
      else button.dataset.stTargetPath = step.target.nodes.join(' ');
      button.setAttribute('aria-label', `${step.title}，目标：${stepLabel(block, step)}`);
      const strong = h('strong', undefined, step.title);
      button.append(strong);
      if (step.text) button.append(h('span', undefined, step.text));
      li.append(button);
      list.append(li);
    });
    section.append(list);
    figure.append(section);
  }

  const detail = h('output', 'st-visual-detail');
  detail.setAttribute('aria-live', 'polite');
  detail.textContent =
    block.type === 'workflow'
      ? '选择节点查看说明与直接上下游；选中两个节点可追踪已声明的有向路径。'
      : '选择节点查看说明与上下级。';
  figure.append(detail);

  const text = h('details', 'st-details st-visual-text');
  text.append(h('summary', undefined, '文字说明'));
  const nodeList = h('ul');
  for (const item of block.nodes) {
    const li = h('li');
    li.append(h('strong', undefined, item.label));
    if (item.role) li.append(document.createTextNode(`（${item.role}）`));
    if (block.type === 'tree' && 'parent' in item && item.parent) {
      li.append(document.createTextNode(` · 上级：${nodes.get(item.parent)?.label ?? item.parent}`));
    }
    if (item.note) li.append(h('p', undefined, item.note));
    nodeList.append(li);
  }
  text.append(nodeList);
  if (block.type === 'workflow') {
    const edgeList = h('ul');
    block.edges.forEach((edge) => {
      const li = h(
        'li',
        undefined,
        `${nodes.get(edge.from)?.label ?? edge.from} → ${nodes.get(edge.to)?.label ?? edge.to}${
          edge.label ? `（${edge.label}）` : ''
        }`
      );
      edgeList.append(li);
    });
    text.append(edgeList);
    if (block.steps?.length) {
      const stepList = h('ol');
      block.steps.forEach((step) => {
        const li = h('li');
        li.append(h('strong', undefined, step.title), document.createTextNode(` · ${stepLabel(block, step)}`));
        if (step.text) li.append(h('p', undefined, step.text));
        stepList.append(li);
      });
      text.append(stepList);
    }
  }
  figure.append(text);
  return figure;
}

function treeOutline(block: TreeBlock) {
  const children = new Map<string, TreeBlock['nodes']>();
  for (const item of block.nodes) {
    if (!item.parent) continue;
    const list = children.get(item.parent) ?? [];
    list.push(item);
    children.set(item.parent, list);
  }
  const branch = (item: TreeBlock['nodes'][number], depth: number): HTMLElement => {
    const kids = children.get(item.id) ?? [];
    const li = h('li');
    const label = h('span');
    label.append(h('span', undefined, item.label));
    if (item.role) label.append(h('small', undefined, ` ${item.role}`));
    if (!kids.length) {
      li.append(label);
      if (item.note) li.append(h('p', undefined, item.note));
      return li;
    }
    const details = h('details');
    details.open = depth < 1;
    const summary = h('summary');
    summary.append(label);
    details.append(summary);
    if (item.note) details.append(h('p', undefined, item.note));
    const list = h('ul');
    kids.forEach((child) => list.append(branch(child, depth + 1)));
    details.append(list);
    li.append(details);
    return li;
  };
  const nav = h('nav', 'st-visual-outline');
  const root = block.nodes.find((item) => !item.parent);
  const list = h('ul');
  if (root) list.append(branch(root, 0));
  nav.append(list);
  return nav;
}

function viewBlock(block: Presentation, view: string) {
  if (block.type === 'facts') {
    const figure = h('div', 'st-visual-facts');
    block.items.forEach((item) => {
      const row = h('div', 'st-visual-fact');
      row.dataset.kind = item.kind;
      row.append(h('strong', undefined, item.label ?? factLabels[item.kind]), h('p', undefined, item.text));
      figure.append(row);
    });
    return figure;
  }
  if (block.type === 'timeline') {
    const list = h('ol', 'st-visual-timeline');
    block.items.forEach((item) => {
      const li = h('li');
      li.append(h('small', undefined, item.label), h('strong', undefined, item.title));
      if (item.text) li.append(h('p', undefined, item.text));
      list.append(li);
    });
    return list;
  }
  if (block.type === 'metrics') {
    const list = h('dl', 'st-visual-metrics');
    block.items.forEach((item) => {
      const row = h('div');
      row.append(h('dt', undefined, item.label));
      const dd = h('dd');
      dd.append(h('span', undefined, item.value));
      if (item.limit !== undefined && item.unit && item.direction) {
        const current = parseValue(item.value);
        const sign = item.direction === 'atLeast' ? '≥' : '≤';
        dd.append(h('small', undefined, `界限：${sign} ${formatNumber(item.limit)} ${item.unit}`));
        if (current && current.unit === item.unit) {
          const met = item.direction === 'atLeast' ? current.value >= item.limit : current.value <= item.limit;
          const mark = h('em', undefined, met ? '达到界限' : '未达界限');
          mark.dataset.met = String(met);
          dd.append(mark);
        }
      }
      row.append(dd);
      if (item.note) row.append(h('p', 'st-visual-note', item.note));
      list.append(row);
    });
    return list;
  }
  if (block.type === 'bars') {
    const max = Math.max(...block.items.map((item) => Math.abs(item.value)), 1e-9);
    const list = h('div', 'st-visual-bars');
    block.items.forEach((item) => {
      const line = h('div', 'st-data-row');
      if (item.value < 0) line.dataset.negative = 'true';
      line.append(h('span', 'st-data-label', item.label));
      const track = h('div', 'st-data-track');
      const fill = h('i', 'st-data-fill');
      fill.style.width = `${((Math.abs(item.value) / max) * 100).toFixed(1)}%`;
      track.append(fill);
      line.append(track, h('span', 'st-data-value', `${formatNumber(item.value)} ${block.unit}`));
      list.append(line);
    });
    return list;
  }
  if (block.type === 'comparison') {
    const list = h('div', 'st-visual-compare');
    block.items.forEach((item) => {
      const section = h('section');
      section.append(h('strong', undefined, item.title), h('p', undefined, item.text));
      const points = h('ul');
      item.points.forEach((point) => points.append(h('li', undefined, point)));
      section.append(points);
      list.append(section);
    });
    return list;
  }
  if (block.type === 'checklist') {
    const list = h('ul', 'st-visual-checklist');
    block.items.forEach((item) => list.append(h('li', undefined, item)));
    return list;
  }
  if (block.type === 'palette') {
    const list = h('div', 'st-visual-palette');
    block.items.forEach((item) => {
      const swatch = h('div');
      const color = h('span');
      color.style.background = item.value;
      swatch.append(color, h('strong', undefined, item.label), h('small', undefined, item.value));
      list.append(swatch);
    });
    return list;
  }
  if (block.type === 'workflow' && view === 'steps') {
    const list = h('ol', 'st-visual-step-list');
    if (!block.steps?.length) throw new Error('流程图没有讲解步骤，请选择流程图视图。');
    for (const step of block.steps) {
      const li = h('li');
      li.append(h('strong', undefined, step.title));
      if (step.text) li.append(h('p', undefined, step.text));
      li.append(h('small', undefined, `目标：${stepLabel(block, step)}`));
      list.append(li);
    }
    return list;
  }
  return undefined;
}

export function renderVisual(
  node: VisualNode,
  resource: VisualResource,
  ctx: { instance: string; ref: string; diagrams?: Map<string, string> }
): HTMLElement {
  const view = node.view ?? resource.defaultView;
  const figure = h('figure', 'st-visual');
  figure.dataset.view = view;
  figure.dataset.resourceKind = resource.kind;
  if (node.column) figure.dataset.column = node.column;
  if (node.size) figure.dataset.size = node.size;
  const title = node.title ?? ('presentation' in resource && 'title' in resource.presentation ? resource.presentation.title : undefined);
  if (title) figure.append(h('div', 'st-visual-title', title));

  if (resource.kind === 'mermaid') {
    figure.append(diagramFrame(ctx, resource.alt ?? title ?? '关系图'));
  } else if (resource.kind === 'view') {
    const block = resource.presentation;
    const built =
      view === 'table'
        ? tableElement(resourceTable(resource))
        : block.type === 'tree'
          ? view === 'outline'
            ? treeOutline(block)
            : graphBlock(block, title ?? '知识树', ctx.instance)
          : block.type === 'workflow'
            ? view === 'steps'
              ? viewBlock(block, view)
              : graphBlock(block, title ?? '流程图', ctx.instance)
            : viewBlock(block, view);
    if (!built) throw new Error('该材料不支持当前视图。');
    figure.append(built);
    if (
      view !== 'table' &&
      (block.type !== 'workflow' || view === 'steps') &&
      block.type !== 'tree'
    ) {
      figure.append(rawData(resourceTable(resource)));
    }
  } else if (resource.kind === 'table') {
    figure.append(tableResource(resource, view as TableMode, ctx, node.column));
    if (view !== 'table' && view !== 'matrix') figure.append(rawData(resource.data));
  }
  if (node.caption) figure.append(h('div', 'st-visual-caption', node.caption));
  return figure;
}
