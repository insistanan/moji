import type { ContentItem, StoryNode } from '@shared/export/page.ts';
import { numeric, axisValues } from '@shared/export/numbers.ts';
import { h, svgEl } from './dom.ts';

function dataTable(item: Extract<ContentItem, { kind: 'table' }>) {
  const table = h('table', 'st-data-table');
  const thead = h('thead');
  const headRow = h('tr');
  for (const header of item.headers) headRow.append(h('th', undefined, header));
  thead.append(headRow);
  const tbody = h('tbody');
  for (const row of item.rows) {
    const tr = h('tr');
    row.forEach((cell, i) => tr.append(h(i === 0 ? 'th' : 'td', undefined, cell)));
    tbody.append(tr);
  }
  table.append(thead, tbody);
  const wrap = h('div', 'st-table-wrap');
  wrap.append(table);
  return wrap;
}

type Table = Extract<ContentItem, { kind: 'table' }>;
type DataViewNode = Extract<StoryNode, { type: 'dataview' }>;
function drawBars(figure: HTMLElement, item: Table, node: DataViewNode, nums: number[], yIndex: number) {
  const max = Math.max(...nums.map(Math.abs), 1e-9);
  const total = nums.reduce((sum, n) => sum + Math.max(0, n), 0) || 1;
  item.rows.forEach((row, i) => {
    const value = nums[i];
    const width = node.view === 'share' ? (Math.max(0, value) / total) * 100 : (Math.abs(value) / max) * 100;
    const line = h('div', 'st-data-row');
    if (value < 0) line.dataset.negative = 'true';
    line.append(h('span', 'st-data-label', row[0] ?? ''));
    const track = h('div', 'st-data-track');
    const fill = h('i', 'st-data-fill');
    fill.style.setProperty('--w', `${Math.max(0, width).toFixed(1)}%`);
    track.append(fill);
    line.append(track);
    const text = node.view === 'share' ? `${width.toFixed(1)}%` : (row[yIndex] ?? String(value));
    line.append(h('span', 'st-data-value', text));
    figure.append(line);
  });
}
function drawSeries(
  figure: HTMLElement,
  item: Table,
  node: DataViewNode,
  nums: number[],
  yIndex: number,
  title: string
) {
  const w = 640;
  const hgt = 260;
  const padL = 46;
  const padR = 18;
  const padT = 18;
  const padB = 40;
  const min = Math.min(...nums, 0);
  const max = Math.max(...nums, 1);
  const span = max - min || 1;
  const xs = axisValues(item.rows.map((row) => row[0]));
  if (!xs) throw new Error('横轴需要日期或数值。');
  const left = Math.min(...xs),
    right = Math.max(...xs);
  const px = (index: number) => padL + (right === left ? 0.5 : (xs[index] - left) / (right - left)) * (w - padL - padR);
  const py = (value: number) => padT + (1 - (value - min) / span) * (hgt - padT - padB);
  const svg = svgEl('svg', { viewBox: `0 0 ${w} ${hgt}`, role: 'img', 'aria-label': node.alt ?? title });
  // 刻度
  for (let i = 0; i <= 3; i++) {
    const value = min + (span * i) / 3;
    const y = py(value);
    svg.append(svgEl('line', { x1: padL, x2: w - padR, y1: y, y2: y, class: 'st-data-axis' }));
    const label = svgEl('text', { x: padL - 8, y: y + 4, 'text-anchor': 'end' });
    label.textContent = Number.isInteger(value) ? String(value) : value.toFixed(1);
    svg.append(label);
  }
  item.rows.forEach((row, i) => {
    if (i % Math.ceil(nums.length / 6)) return;
    const label = svgEl('text', { x: px(i), y: hgt - 14, 'text-anchor': 'middle' });
    label.textContent = (row[0] ?? '').slice(0, 14);
    svg.append(label);
  });
  if (node.view === 'line') {
    const points = nums.map((value, i) => `${px(i).toFixed(1)},${py(value).toFixed(1)}`).join(' ');
    svg.append(svgEl('polyline', { points, class: 'st-data-line' }));
  }
  nums.forEach((value, i) => {
    const dot = svgEl('circle', { cx: px(i), cy: py(value), r: 4.5, class: 'st-data-dot' });
    const tip = svgEl('title');
    tip.textContent = `${item.rows[i][0]}：${item.rows[i][yIndex]}`;
    dot.append(tip);
    svg.append(dot);
  });
  figure.append(svg);
}
export function dataview(item: ContentItem | undefined, node: Extract<StoryNode, { type: 'dataview' }>): HTMLElement {
  if (item?.kind !== 'table') throw new Error('图表缺少数据表。');
  const figure = h('figure', 'st-data');
  figure.dataset.view = node.view;
  figure.setAttribute('role', 'group');
  figure.setAttribute('aria-label', node.alt ?? node.title ?? item.caption ?? `${node.view} 图表`);

  const yIndex = node.y ? item.headers.indexOf(node.y) : 1;
  const yHeader = item.headers[yIndex] ?? '';
  const title = node.title ?? `${yHeader} ／ ${item.headers[0]}`;
  figure.append(h('figcaption', undefined, title));
  const values = item.rows.map((row) => numeric(row[yIndex] ?? ''));
  if (node.view === 'table' || values.some((value) => !value)) {
    figure.append(dataTable(item));
  } else {
    const nums = values.map((value) => value!.value);
    if (node.view === 'bars' || node.view === 'share') drawBars(figure, item, node, nums, yIndex);
    else drawSeries(figure, item, node, nums, yIndex, title);
  }
  if (node.view !== 'table' && values.every(Boolean)) {
    const details = h('details', 'st-details');
    details.append(h('summary', undefined, '查看原始数据'), dataTable(item));
    figure.append(details);
  }
  if (item.caption || item.source || item.unit)
    figure.append(
      h(
        'figcaption',
        undefined,
        [item.caption, item.source ? `来源：${item.source}` : '', item.unit ? `单位：${item.unit}` : '']
          .filter(Boolean)
          .join(' · ')
      )
    );
  return figure;
}
