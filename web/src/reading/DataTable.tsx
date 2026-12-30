import { useState, type ReactNode } from 'react';
import type { Element, Root } from 'hast';
import { ArrowLeftRight } from 'lucide-react';
import { Diagram } from './CodeBlock.tsx';
import { CoordinatePlot, Distribution, Ranking } from './Plots.tsx';
import { ChangePlot, readComparison, type Comparison } from './ChangePlot.tsx';

function elements(node: Element) {
  return node.children.filter(child => child.type === 'element');
}

function cellText(cell: Element): string {
  if (cell.children.length !== 1) return '';
  const child = cell.children[0];
  if (child.type === 'text') return child.value.trim();
  if (child.type === 'element' && ['code', 'strong', 'em'].includes(child.tagName) && !child.properties.dataFormula) {
    return cellText(child);
  }
  return '';
}

export type TableData = { headers: string[]; rows: string[][] };
export type Column = { name: string; values: number[]; index: number; unit: string };
const modes = {
  line: '折线图', scatter: '散点图', bars: '条形图', share: '环形图', diagram: '关系图',
  timeline: '时间轴', steps: '步骤', metrics: '指标', changes: '变化对比', table: '表格',
};
type Mode = keyof typeof modes;
type Chart = TableData & {
  options: Mode[];
  columns: Column[];
  comparison?: Comparison;
  time?: number[];
  source?: string;
};
const number = /^([¥￥$]?)([+−-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(%|％|万亿元|亿元|万元|元|亿|万|点|人|次|个|股|台|倍|天|小时|分钟|秒|ms|[KMG]B|km|kg|°C|℃)?$/i;
const identifier = /编号|代码|排名|序号|名次|^(id|rank|code|index|#)$/i;

export function readTable(node: Element): TableData | undefined {
  const [head, body] = elements(node);
  if (head?.tagName !== 'thead' || body?.tagName !== 'tbody') return;
  const headers = elements(head).flatMap(elements).map(cellText);
  const rows = elements(body).map(row => elements(row).map(cellText));
  return { headers, rows };
}

// 首列作为阅读起点，不让两列短数字都挤在表格右侧。
export function alignNumbers({ prefix, live }: { prefix: string; live: boolean }) {
  return (root: Root) => {
    function visit(node: Element) {
      if (node.properties.id === 'footnote-label') node.properties.id = prefix + 'footnote-label';
      if (node.properties.dataFootnoteRef) node.properties.ariaDescribedBy = [prefix + 'footnote-label'];
      if (node.tagName === 'table' && !live) {
        const [head, body] = elements(node);
        if (head && body) {
          const rows = elements(body).map(elements);
          const headers = elements(head).flatMap(elements);
          const compact = headers.length === 2 && rows.every(row => row.every(cell => {
            const value = cellText(cell);
            return value && value.length <= 22;
          }));
          if (compact) node.properties.className = ['compact-pairs'];
          headers.forEach((cell, i) => {
            if (!rows.length || !rows.every(row => row[i] && number.test(cellText(row[i])))) return;
            const align = cell.properties.align || (i === 0 ? 'left' : 'right');
            cell.properties.align = align;
            for (const row of rows) {
              row[i].properties.align = align;
              row[i].properties.className = ['numeric-value'];
            }
          });
        }
      }
      if (!live && node.tagName === 'ol' && !node.properties.start) {
        const items = elements(node);
        if (items.length >= 3 && items.length <= 8 && items.every(item => {
          const first = item.children[0];
          return first?.type === 'element' && first.tagName === 'strong' && item.children.length > 1;
        })) node.properties.className = ['prose-steps'];
      }
      for (const child of elements(node)) visit(child);
    }
    for (const child of root.children) if (child.type === 'element') visit(child);
  };
}

// 只有列名明确表达方向时才连线。单元格只作为文字。
function relationSource({ headers, rows }: TableData) {
  if (rows.length > 32 || (headers.length !== 2 && headers.length !== 3)) return;
  const pair = headers.slice(0, 2).join('→').toLowerCase();
  if (!['起点→终点', '源节点→目标节点', '调用方→被调用方', '发送方→接收方', 'from→to', 'source→target', 'caller→callee'].includes(pair)) return;
  if (headers.length === 3 && !/^(关系|关系类型|动作|标签|relation|label)$/i.test(headers[2])) return;
  if (rows.some(row => row.length !== headers.length || row.some(value => !/^[\p{L}\p{N}_. /:（）()-]{1,32}$/u.test(value)))) return;
  const names = [...new Set(rows.flatMap(row => row.slice(0, 2)))];
  const nodes = names.map((name, i) => `n${i}["${name}"]`);
  const edges = rows.map(([from, to, label]) =>
    `n${names.indexOf(from)} -->${label ? `|${label}|` : ''} n${names.indexOf(to)}`
  );
  return ['flowchart TD', ...nodes, ...edges].join('\n');
}

function parseValue(text: string) {
  const match = number.exec(text);
  if (!match || /^0\d/.test(match[2])) return;
  const value = Number(match[2].replaceAll(',', '').replace('−', '-'));
  if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) return;
  const unit = match[1] + (match[3] ?? '').replace('％', '%');
  return { value, unit, text };
}

function numericColumn(data: TableData, index: number): Column | undefined {
  const header = data.headers[index];
  if (!header || identifier.test(header) || /日期|年份|时间|^(date|year|time)$/i.test(header)) return;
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

function scatterAxes(columns: Column[]) {
  // 至少三个不同取值，且不拿完全重复的列互相作图。
  return columns.filter(({ values }, i) => new Set(values).size >= 3 &&
    !columns.slice(0, i).some(other => other.values.every((v, j) => v === values[j])));
}

function timeAxis(labels: string[], header: string) {
  const points: number[] = [];
  let format = '';
  for (const label of labels) {
    const date = /^(\d{4})(?:年|(?:年|[-/.])(\d{1,2})(?:月|(?:月|[-/.])(\d{1,2})日?)?)?$/.exec(label);
    const month = /^(\d{1,2})月(?:(\d{1,2})日)?$/.exec(label);
    const clock = /^(\d{1,2}):(\d{2})$/.exec(label);
    const quarter = /^(\d{4})[- ]?Q([1-4])$/i.exec(label);
    let kind: string;
    let value: number;
    if (date && (date[2] || label.endsWith('年') || /年|日期|时间|year|date|period/i.test(header))) {
      const y = +date[1], m = Number(date[2] ?? 1), d = Number(date[3] ?? 1);
      value = Date.UTC(y, m - 1, d);
      if (m < 1 || m > 12 || new Date(value).getUTCDate() !== d) return;
      kind = date[3] ? 'day' : date[2] ? 'month' : 'year';
    } else if (month) {
      const m = +month[1], d = Number(month[2] ?? 1);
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
    if (format && format !== kind) return;
    format = kind;
    points.push(value);
  }
  if (new Set(points).size === points.length) return points;
}

function ordered(values: number[]) {
  return values.every((n, i) => !i || n > values[i - 1]) || values.every((n, i) => !i || n < values[i - 1]);
}

function isShare(column: Column) {
  if (!/(占比|比重|份额|构成|配比|分布|权重|比例|share|allocation|composition)/i.test(column.name)) return false;
  if (column.unit && column.unit !== '%') return false;
  const total = column.values.reduce((sum, n) => sum + n, 0);
  return column.values.every(n => n >= 0) && column.values.filter(n => n > 0).length >= 2 &&
    (Math.abs(total - 100) <= 0.15 || (!column.unit && !/[%％]/.test(column.name) && Math.abs(total - 1) <= 0.0015));
}

export function chartOptions(data: TableData): Chart | undefined {
  const { headers, rows } = data;
  if (headers.length < 2 || !headers[0] || rows.length < 2 || rows.length > 250) return;
  const source = relationSource(data);
  if (source) return { ...data, source, columns: [], options: ['diagram', 'table'] };
  const labels = rows.map(row => row[0]);
  if (labels.some(label => !label || /^(?:合计|总计|小计|平均值?|total|subtotal|average)$/i.test(label))) return;
  // 先看整张表。能完整表达前后关系时，不把两端拆成互不相关的排名或坐标轴。
  const comparison = readComparison(data, parseValue);
  if (comparison) return { ...data, comparison, columns: [], options: ['changes', 'table'] };

  const time = timeAxis(labels, headers[0]);
  const parsed: Column[] = [];
  headers.forEach((_, i) => {
    if (time && i === 0) return;
    const column = numericColumn(data, i);
    if (column) parsed.push(column);
  });
  const simple = headers.length <= 3 && rows.length <= 10 && rows.every(row =>
    row.length === headers.length && row.every(value => value && value.length <= 180));
  const options: Mode[] = [];
  if (simple && /^(步骤|阶段|流程|环节|step|phase)s?$/i.test(headers[0])) options.push('steps');
  if (simple && !parsed.some(c => c.index !== 0) && (time || /^(时期|时间|时间节点|日期|年份|年代|date|year|time)$/i.test(headers[0]))) options.push('timeline');
  if (simple && headers.length === 2 && rows.length <= 6 && /^(?:核心|关键)?(?:指标|参数|项目|metric|key)s?$/i.test(headers[0]) &&
    /数值|值|数据|结果|value/i.test(headers[1]) && rows.every(row => row[1].length <= 18 && /\d/.test(row[1]))) options.push('metrics');
  if (options.length) return { ...data, columns: [], options: [...options, 'table'] };

  // 无差异的列不进入绘图或指标选择。若只有局部可画，原表仍是默认视图。
  const columns = parsed.filter(c => c.values.some(n => n !== c.values[0]));
  const measures = columns.filter(c => c.index !== 0);
  if (!measures.length) return;
  const mapping = !time && columns[0].index === 0 && ordered(columns[0].values);
  if ((time || mapping) && rows.length >= 3) options.push('line');
  const category = !time && columns[0].index !== 0 && rows.length <= 18 && new Set(labels).size === rows.length &&
    labels.every(label => label.length <= 24 && !number.test(label)) && !identifier.test(headers[0]);
  if (category) {
    if (rows.length <= 8 && measures.some(isShare)) options.push('share');
    options.push('bars');
  }
  if (rows.length >= 4 && scatterAxes(columns).length >= 2) options.push('scatter');
  if (!options.length) return;
  if (headers.length > measures.length + 1 || columns.length > 3) options.unshift('table');
  else options.push('table');
  return { ...data, time, columns, options };
}

// 只提取同构的短列表，保留原有列表作为可切换的原文。链接、代码、嵌套项不转换。
export function listView(node: Element): Chart | undefined {
  const items = elements(node);
  if (items.length < 2 || items.length > 10) return;
  const rows: string[][] = [];
  for (const item of items) {
    if (item.tagName !== 'li') return;
    let line = '';
    for (const part of item.children) {
      if (part.type === 'text') line += part.value;
      else if (part.type === 'element' && part.tagName === 'strong' && cellText(part)) line += cellText(part);
      else return;
    }
    const match = /^([^：:\n]{1,32}?)\s*[：:]\s*(.{1,160})$/u.exec(line.trim());
    if (!match) return;
    rows.push([match[1].trim(), match[2].trim()]);
  }
  const labels = rows.map(row => row[0]);
  const dates = timeAxis(labels, '日期');
  if (dates && ordered(dates) && labels.every(label => /[年月日./-]|^\d{4}Q[1-4]$/i.test(label))) {
    return chartOptions({ headers: ['日期', '事件'], rows });
  }
  if (labels.every(label => /.+(?:占比|份额|比重|权重)$/.test(label))) {
    const chart = chartOptions({ headers: ['类别', '占比'], rows });
    if (chart?.options[0] === 'share') return chart;
  }
}

function Narrative({ data, mode }: { data: Chart; mode: 'metrics' | 'timeline' | 'steps' }) {
  if (mode === 'metrics') return (
    <dl className="metrics">
      {data.rows.map(([label, value], i) => <div key={i}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>
  );
  return (
    <ol className="timeline">
      {data.rows.map(([label, title, detail], i) => (
        <li key={i}><small>{label}</small><strong>{title}</strong>{detail && <div>{detail}</div>}</li>
      ))}
    </ol>
  );
}

function Axis({ label, columns, current, choose }: {
  label: string; columns: Column[]; current: Column; choose: (index: number) => void;
}) {
  if (columns.length < 2) return null;
  return (
    <div className="axis-choices" role="group" aria-label={label}>
      <span>{label}</span>
      {columns.map(c => <button type="button" key={c.index} aria-pressed={current === c}
        onClick={() => choose(c.index)}>{c.name}</button>)}
    </div>
  );
}

function NumericView({ data, mode }: { data: Chart; mode: 'line' | 'scatter' | 'bars' | 'share' }) {
  const [horizontal, setHorizontal] = useState<number>();
  const [vertical, setVertical] = useState<number>();
  const scatter = mode === 'scatter';
  const columns = scatter ? scatterAxes(data.columns) : data.columns;
  const x = scatter ? columns.find(c => c.index === horizontal) ?? columns[0] : columns[0];
  const choices = scatter ? columns.filter(c => c !== x) : columns.filter(c => c.index !== 0 && (mode !== 'share' || isShare(c)));
  const y = choices.find(c => c.index === vertical) ?? choices[0];
  const swap = scatter && columns.length === 2;
  return (
    <>
      {(swap || choices.length > 1) && (
        <div className="plot-tools axis-tools">
          {swap ? (
            <button type="button" className="swap-axes" onClick={() => setHorizontal(y.index)}>
              <ArrowLeftRight />交换坐标轴
            </button>
          ) : (
            <>
              {scatter && <Axis label="横轴" current={x} columns={columns} choose={setHorizontal} />}
              <Axis label={scatter ? '纵轴' : '指标'} current={y} columns={choices} choose={setVertical} />
            </>
          )}
        </div>
      )}
      {mode === 'share' ? <Distribution data={data} y={y} /> : mode === 'bars' ? <Ranking data={data} y={y} /> :
        <CoordinatePlot key={`${x.index}-${y.index}`} data={data} mode={mode} time={scatter ? undefined : data.time} x={x} y={y} />}
    </>
  );
}

export function DataTable({ data, children, list = false }: { data: Chart; children: ReactNode; list?: boolean }) {
  const [selected, setMode] = useState<Mode>();
  const mode = selected && data.options.includes(selected) ? selected : data.options[0];
  return (
    <div className="visual-table">
      <div className="plot-tools view-tools" role="group" aria-label="展示方式">
        {data.options.map(m => (
          <button type="button" key={m} aria-pressed={m === mode} onClick={() => setMode(m)}>
            {list && m === 'table' ? '原列表' : modes[m]}
          </button>
        ))}
      </div>
      {mode === 'changes' && data.comparison && <ChangePlot comparison={data.comparison} />}
      {mode === 'diagram' && data.source && <Diagram key={data.source} raw={data.source} />}
      {(mode === 'steps' || mode === 'timeline' || mode === 'metrics') && <Narrative data={data} mode={mode} />}
      {(mode === 'line' || mode === 'scatter' || mode === 'bars' || mode === 'share') && <NumericView data={data} mode={mode} />}
      <div hidden={mode !== 'table'} className="plot-original">{children}</div>
    </div>
  );
}
