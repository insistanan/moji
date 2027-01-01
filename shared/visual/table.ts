// 表格数据的纯计算：识别列、时间轴、单位、对比、矩阵与可画视图。不依赖 React、DOM 或 HAST。
export type TableData = { headers: string[]; rows: string[][] };
export type Column = { name: string; values: number[]; index: number; unit: string };
export type TableMode =
  | 'line'
  | 'scatter'
  | 'bars'
  | 'share'
  | 'changes'
  | 'steps'
  | 'timeline'
  | 'metrics'
  | 'matrix'
  | 'diagram'
  | 'table';

export const tableModeLabels: Record<TableMode, string> = {
  line: '折线图',
  scatter: '散点图',
  bars: '条形图',
  share: '环形图',
  diagram: '关系图',
  timeline: '时间轴',
  steps: '步骤',
  metrics: '指标',
  changes: '变化对比',
  matrix: '比较矩阵',
  table: '表格',
};

export type Value = { text: string; value: number; unit: string };
export type Pair = { before: Value; after: Value };
export type Measure = { title: string; pairs: Pair[]; min: number; max: number };
export type Comparison = { common: Measure[]; measures: Measure[]; labels: string[] };
export type Parse = (text: string) => Value | undefined;

const changeFormat = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 8, signDisplay: 'exceptZero' });

export function changeDelta({ before, after }: Pair, title: string) {
  const diff = after.value - before.value;
  if (diff === 0) return '持平';
  const percent = before.unit === '%' || (!before.unit && /[%％]/.test(title));
  const currency = before.unit.match(/^[¥￥$]/)?.[0] ?? '';
  const suffix = percent ? ' 个百分点' : before.unit.slice(currency.length);
  const delta = changeFormat.format(diff).replace(/^([+-])/, (_, sign: string) => sign + currency);
  return `${delta}${suffix}`;
}
export type Chart = TableData & {
  options: TableMode[];
  columns: Column[];
  comparison?: Comparison;
  time?: number[];
  source?: string;
};

const numberPattern =
  /^([¥￥$]?)([+−-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(%|％|万亿元|亿元|万元|元|亿|万|点|人|次|个|股|台|倍|天|小时|分钟|秒|ms|[KMG]B|km|kg|°C|℃)?$/i;
const identifierPattern = /编号|代码|排名|序号|名次|^(id|rank|code|index|#)$/i;
const summaryLabel = /^(?:合计|总计|小计|平均值?|total|subtotal|average)$/i;

export function parseValue(text: string): Value | undefined {
  const match = numberPattern.exec(text.trim());
  if (!match || /^0\d/.test(match[2])) return;
  const value = Number(match[2].replaceAll(',', '').replace('−', '-'));
  if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) return;
  const unit = match[1] + (match[3] ?? '').replace('％', '%');
  return { value, unit, text: text.trim() };
}

export function numericColumn(data: TableData, index: number): Column | undefined {
  const header = data.headers[index];
  if (!header || identifierPattern.test(header) || /日期|年份|时间|^(date|year|time)$/i.test(header)) return;
  let unit: string | undefined;
  const values: number[] = [];
  for (const row of data.rows) {
    const parsed = parseValue(row[index] ?? '');
    if (!parsed || (unit !== undefined && parsed.unit !== unit)) return;
    unit = parsed.unit;
    values.push(parsed.value);
  }
  return { name: header, unit: unit ?? '', values, index };
}

export function scatterAxes(columns: Column[]) {
  // 至少三个不同取值，且不拿完全重复的列互相作图。
  return columns.filter(
    ({ values }, i) =>
      new Set(values).size >= 3 && !columns.slice(0, i).some((other) => other.values.every((v, j) => v === values[j]))
  );
}

function parseTimeLabel(label: string, header: string) {
  const date = /^(\d{4})(?:年|(?:年|[-/.])(\d{1,2})(?:月|(?:月|[-/.])(\d{1,2})日?)?)?$/.exec(label);
  const month = /^(\d{1,2})月(?:(\d{1,2})日)?$/.exec(label);
  const clock = /^(\d{1,2}):(\d{2})$/.exec(label);
  const quarter = /^(\d{4})[- ]?Q([1-4])$/i.exec(label);
  let kind: string;
  let value: number;
  if (date && (date[2] || label.endsWith('年') || /年|日期|时间|year|date|period/i.test(header))) {
    const y = +date[1],
      m = Number(date[2] ?? 1),
      d = Number(date[3] ?? 1);
    value = Date.UTC(y, m - 1, d);
    if (m < 1 || m > 12 || new Date(value).getUTCDate() !== d) return;
    kind = date[3] ? 'day' : date[2] ? 'month' : 'year';
  } else if (month) {
    const m = +month[1],
      d = Number(month[2] ?? 1);
    value = Date.UTC(2000, m - 1, d);
    if (m < 1 || m > 12 || new Date(value).getUTCDate() !== d) return;
    kind = month[2] ? 'month-day' : 'month-only';
  } else if (clock && +clock[1] < 24 && +clock[2] < 60) {
    kind = 'time';
    value = +clock[1] * 60 + +clock[2];
  } else if (quarter) {
    kind = 'quarter';
    value = +quarter[1] * 4 + +quarter[2];
  } else return;
  return { kind, value };
}

export function timeAxis(labels: string[], header: string) {
  const points: number[] = [];
  let format = '';
  for (const label of labels) {
    const point = parseTimeLabel(label, header);
    if (!point) return;
    const { kind, value } = point;
    if (format && format !== kind) return;
    format = kind;
    points.push(value);
  }
  if (new Set(points).size === points.length) return points;
}

export function ordered(values: number[]) {
  return values.every((n, i) => !i || n > values[i - 1]) || values.every((n, i) => !i || n < values[i - 1]);
}

export function isShare(column: Column) {
  if (!/(占比|比重|份额|构成|配比|分布|权重|比例|share|allocation|composition)/i.test(column.name)) return false;
  if (column.unit && column.unit !== '%') return false;
  const total = column.values.reduce((sum, n) => sum + n, 0);
  return (
    column.values.every((n) => n >= 0) &&
    column.values.filter((n) => n > 0).length >= 2 &&
    (Math.abs(total - 100) <= 0.15 || (!column.unit && !/[%％]/.test(column.name) && Math.abs(total - 1) <= 0.0015))
  );
}

const arrow = /\s*(?:→|⇒|⟶|->|=>)\s*/;
const periods = [
  ['过去', '现在'],
  ['之前', '之后'],
  ['原来', '现在'],
  ['初始', '当前'],
  ['期初', '期末'],
  ['上期', '本期'],
  ['去年', '今年'],
  ['调整前', '调整后'],
  ['变化前', '变化后'],
  ['原先', '当前'],
  ['此前', '当前'],
  ['before', 'after'],
  ['old', 'new'],
  ['前', '后'],
  ['原', '现'],
];

// 先配对相同指标的前后标记，列的顺序和间距不影响结果。多种配对都成立时保留原表。
function pairedTitle(first: string, second: string) {
  const normalize = (s: string) => s.replaceAll('（', '(').replaceAll('）', ')').toLowerCase();
  const a = normalize(first),
    b = normalize(second);
  for (const [before, after] of periods) {
    if (a === before && b === after) return `${first} → ${second}`;
    for (const [left, right] of [
      [before, after],
      [`(${before})`, `(${after})`],
    ]) {
      if (a.startsWith(left) && b.startsWith(right)) {
        const title = first.slice(left.length).replace(/^[\s·:_-]+/, '');
        if (title && normalize(title) === b.slice(right.length).replace(/^[\s·:_-]+/, '')) return title;
      }
      if (a.endsWith(left) && b.endsWith(right)) {
        const title = first.slice(0, -left.length).replace(/[\s·:_-]+$/, '');
        if (title && normalize(title) === b.slice(0, -right.length).replace(/[\s·:_-]+$/, '')) return title;
      }
    }
  }
}

function pairedColumns(headers: string[]) {
  const pairs = new Map<number, { title: string; before: number; after: number }>();
  for (let i = 1; i < headers.length; i++) {
    for (let j = 1; j < headers.length; j++) {
      if (i === j) continue;
      const title = pairedTitle(headers[i], headers[j]);
      if (!title) continue;
      if (pairs.has(i) || pairs.has(j)) return;
      const pair = { title, before: i, after: j };
      pairs.set(i, pair);
      pairs.set(j, pair);
    }
  }
  return pairs;
}

function comparisonPairs(rows: TableData['rows'], i: number, parse: Parse, paired?: { after: number }) {
  const pairs: Pair[] = [];
  for (const row of rows) {
    const parts = paired ? [row[i], row[paired.after]] : row[i].split(arrow);
    if (parts.length !== 2) return;
    const before = parse(parts[0].trim()),
      after = parse(parts[1].trim());
    if (!before || !after || before.unit !== after.unit) return;
    if (pairs.length && before.unit !== pairs[0].before.unit) return;
    pairs.push({ before, after });
  }
  return pairs;
}

export function readComparison({ headers, rows }: TableData, parse: Parse = parseValue): Comparison | undefined {
  const labels = rows.map((row) => row[0]);
  if (
    headers.length > 13 ||
    rows.length > 12 ||
    new Set(labels).size !== rows.length ||
    labels.some((label) => label.length > 24)
  )
    return;
  if (headers.some((h) => !h) || rows.some((row) => row.length !== headers.length)) return;
  const columns = pairedColumns(headers);
  if (!columns) return;
  const common: Measure[] = [];
  const measures: Measure[] = [];
  const titles = new Set<string>();
  for (let i = 1; i < headers.length; i++) {
    const paired = columns.get(i);
    if (paired && i !== paired.before) continue;
    const title = paired?.title ?? headers[i];
    if (titles.has(title)) return;
    titles.add(title);
    const pairs = comparisonPairs(rows, i, parse, paired);
    if (!pairs) return;
    const values = pairs.flatMap((p) => [p.before.value, p.after.value]);
    const measure = { title, pairs, min: Math.min(0, ...values), max: Math.max(0, ...values) };
    const same = pairs.every((p) => p.before.value === pairs[0].before.value && p.after.value === pairs[0].after.value);
    (same ? common : measures).push(measure);
  }
  if (!measures.length || measures.length > 3 || common.length > 3) return;
  if (!measures.some((m) => m.pairs.some((p) => p.before.value !== p.after.value))) return;
  return { common, measures, labels };
}

export function relationEdges(
  data: TableData
): { nodes: string[]; edges: { from: string; to: string; label?: string }[] } | undefined {
  const { headers, rows } = data;
  if (rows.length > 32 || (headers.length !== 2 && headers.length !== 3)) return;
  const pair = headers.slice(0, 2).join('→').toLowerCase();
  if (
    ![
      '起点→终点',
      '源节点→目标节点',
      '调用方→被调用方',
      '发送方→接收方',
      'from→to',
      'source→target',
      'caller→callee',
    ].includes(pair)
  )
    return;
  if (headers.length === 3 && !/^(关系|关系类型|动作|标签|relation|label)$/i.test(headers[2])) return;
  if (
    rows.some(
      (row) => row.length !== headers.length || row.some((value) => !/^[\p{L}\p{N}_. /:（）()-]{1,32}$/u.test(value))
    )
  )
    return;
  const nodes = [...new Set(rows.flatMap((row) => row.slice(0, 2)))];
  const edges = rows.map(([from, to, label]) => ({ from, to, label }));
  return { nodes, edges };
}

export function relationSource(data: TableData) {
  const relation = relationEdges(data);
  if (!relation) return;
  const names = relation.nodes;
  const nodes = names.map((name, i) => `n${i}["${name}"]`);
  const edges = relation.edges.map(
    ({ from, to, label }) => `n${names.indexOf(from)} -->${label ? `|${label}|` : ''} n${names.indexOf(to)}`
  );
  return ['flowchart TD', ...nodes, ...edges].join('\n');
}

// 明确的候选方案 × 同一组维度；不把普通两列表格或带合计行的表当作矩阵。
export function matrixEligible(data: TableData) {
  const { headers, rows } = data;
  if (headers.length < 3 || headers.length > 8 || rows.length < 2 || rows.length > 24) return false;
  if (headers.some((header) => !header || header.length > 40) || new Set(headers).size !== headers.length) return false;
  if (rows.some((row) => row.length !== headers.length)) return false;
  const labels = rows.map((row) => row[0]);
  if (labels.some((label) => !label || label.length > 24 || summaryLabel.test(label))) return false;
  if (new Set(labels).size !== rows.length) return false;
  if (identifierPattern.test(headers[0]) || numericColumn(data, 0) || timeAxis(labels, headers[0])) return false;
  return rows.every((row) => row.every((cell) => cell && cell.length <= 120));
}

function simpleOptions({ headers, rows }: TableData, parsed: Column[], time: ReturnType<typeof timeAxis>) {
  const simple =
    headers.length <= 3 &&
    rows.length <= 10 &&
    rows.every((row) => row.length === headers.length && row.every((value) => value && value.length <= 180));
  const options: TableMode[] = [];
  if (simple && /^(步骤|阶段|流程|环节|step|phase)s?$/i.test(headers[0])) options.push('steps');
  if (
    simple &&
    !parsed.some((c) => c.index !== 0) &&
    (time || /^(时期|时间|时间节点|日期|年份|年代|date|year|time)$/i.test(headers[0]))
  )
    options.push('timeline');
  if (
    simple &&
    headers.length === 2 &&
    rows.length <= 6 &&
    /^(?:核心|关键)?(?:指标|参数|项目|metric|key)s?$/i.test(headers[0]) &&
    /数值|值|数据|结果|value/i.test(headers[1]) &&
    rows.every((row) => row[1].length <= 18 && /\d/.test(row[1]))
  )
    options.push('metrics');
  return options;
}
function categoryAxis({ headers, rows }: TableData, labels: string[], columns: Column[]) {
  return (
    columns[0].index !== 0 &&
    rows.length <= 18 &&
    new Set(labels).size === rows.length &&
    labels.every((label) => label.length <= 24 && !numberPattern.test(label)) &&
    !identifierPattern.test(headers[0])
  );
}
function measureOptions(
  data: TableData,
  labels: string[],
  parsed: Column[],
  time: ReturnType<typeof timeAxis>
): Chart | undefined {
  const { headers, rows } = data;
  const options: TableMode[] = [];
  // 无差异的列不进入绘图或指标选择。若只有局部可画，原表仍是默认视图。
  const columns = parsed.filter((c) => c.values.some((n) => n !== c.values[0]));
  const measures = columns.filter((c) => c.index !== 0);
  const matrix = matrixEligible(data);
  if (!measures.length) return matrix ? { ...data, columns: [], options: ['matrix', 'table'] } : undefined;
  const mapping = !time && columns[0].index === 0 && ordered(columns[0].values);
  if ((time || mapping) && rows.length >= 3) options.push('line');
  if (!time && categoryAxis(data, labels, columns)) {
    if (rows.length <= 8 && measures.some(isShare)) options.push('share');
    options.push('bars');
  }
  if (rows.length >= 4 && scatterAxes(columns).length >= 2) options.push('scatter');
  if (!options.length && !matrix) return;
  if (matrix) options.unshift('matrix');
  if (headers.length > measures.length + 1 || columns.length > 3) options.unshift('table');
  else options.push('table');
  return { ...data, time, columns, options };
}

export function chartOptions(data: TableData): Chart | undefined {
  const { headers, rows } = data;
  if (headers.length < 2 || !headers[0] || rows.length < 2 || rows.length > 250) return;
  const source = relationSource(data);
  if (source) return { ...data, source, columns: [], options: ['diagram', 'table'] };
  const labels = rows.map((row) => row[0]);
  if (labels.some((label) => !label || summaryLabel.test(label))) return;
  // 先看整张表。能完整表达前后关系时，不把两端拆成互不相关的排名或坐标轴。
  const comparison = readComparison(data);
  if (comparison)
    return {
      ...data,
      comparison,
      columns: [],
      options: matrixEligible(data) ? ['changes', 'matrix', 'table'] : ['changes', 'table'],
    };

  const time = timeAxis(labels, headers[0]);
  const parsed: Column[] = [];
  headers.forEach((_, i) => {
    if (time && i === 0) return;
    const column = numericColumn(data, i);
    if (column) parsed.push(column);
  });
  const options = simpleOptions(data, parsed, time);
  if (options.length) return { ...data, columns: [], options: [...options, 'table'] };
  return measureOptions(data, labels, parsed, time);
}

export type NumericMode = 'line' | 'scatter' | 'bars' | 'share';

// 图表候选列已按单位、标识符和变化量筛选。阅读和导出都从这一组列选择。
export function chartSeries(data: Chart, mode: NumericMode, horizontal?: number, vertical?: number) {
  const scatter = mode === 'scatter';
  const columns = scatter ? scatterAxes(data.columns) : data.columns;
  const x = (scatter && columns.find((column) => column.index === horizontal)) || columns[0];
  const choices = columns.filter((column) =>
    scatter ? column !== x : column.index !== 0 && (mode !== 'share' || isShare(column))
  );
  const y = choices.find((column) => column.index === vertical) ?? choices[0];
  if (!x || !y) throw new Error('找不到可绘制的指标，请检查数据列及单位。');
  return { columns, choices, x, y, time: mode === 'line' ? data.time : undefined };
}

export function listChart(rows: string[][]): Chart | undefined {
  if (rows.length < 2 || rows.length > 10) return;
  const labels = rows.map((row) => row[0]);
  const dates = timeAxis(labels, '日期');
  if (dates && ordered(dates) && labels.every((label) => /[年月日./-]|^\d{4}Q[1-4]$/i.test(label))) {
    return chartOptions({ headers: ['日期', '事件'], rows });
  }
  if (labels.every((label) => /.+(?:占比|份额|比重|权重)$/.test(label))) {
    const chart = chartOptions({ headers: ['类别', '占比'], rows });
    if (chart?.options[0] === 'share') return chart;
  }
}

export function niceScale(values: number[]) {
  const low = Math.min(...values),
    high = Math.max(...values);
  const pad = low === high ? Math.max(1, Math.abs(low) * 0.05) : (high - low) * 0.045;
  const start = low - pad,
    end = high + pad;
  const raw = (end - start) / 5;
  const base = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5, 10].find((n) => n * base >= raw) ?? 10) * base;
  const first = Math.ceil(start / step);
  const ticks = Array.from({ length: Math.max(0, Math.floor(end / step) - first + 1) }, (_, i) => {
    const n = Number(((first + i) * step).toPrecision(12));
    const label = String(n);
    return { value: n, label: label.length > 10 ? n.toExponential(3) : label };
  });
  return { ticks, at: (n: number) => (n - start) / (end - start) };
}

export function coordinateSeries(data: TableData, x: Column, y: Column, time: number[] | undefined, line: boolean) {
  const xs = time ?? x.values;
  const xScale = niceScale(xs);
  const yScale = niceScale(y.values);
  const xi = time ? 0 : x.index;
  const points = data.rows.map((row, i) => ({
    x: 88 + xScale.at(xs[i]) * 568,
    y: 232 - yScale.at(y.values[i]) * 210,
    label: row[xi],
    detail: [xi && y.index ? row[0] : '', `${data.headers[xi]}：${row[xi]}`, `${y.name}：${row[y.index]}`]
      .filter(Boolean)
      .join(' · '),
  }));
  if (line) points.sort((a, b) => a.x - b.x);
  const last = points.at(-1);
  let previous = -Infinity;
  const labels =
    time && last
      ? points.filter((point) => {
          if (point !== last && (point.x - previous <= 104 || last.x - point.x <= 104)) return false;
          previous = point.x;
          return true;
        })
      : xScale.ticks.map(({ value, label }) => ({ x: 88 + xScale.at(value) * 568, label }));
  return {
    axis: time ? data.headers[0] : columnCaption(x),
    points,
    labels,
    ticks: yScale.ticks.map(({ value, label }) => ({ value, label, y: 232 - yScale.at(value) * 210 })),
  };
}

export function barScale(values: number[]) {
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const at = (n: number) => (100 * (n - min)) / (max - min);
  return { at, min };
}

export function columnCaption(column: Column) {
  return column.unit && !column.name.includes(column.unit) ? `${column.name}（${column.unit}）` : column.name;
}

export function formatNumber(value: number) {
  return value.toLocaleString('zh-CN', { maximumSignificantDigits: 15 });
}
