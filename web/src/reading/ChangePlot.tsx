import type { TableData } from './DataTable.tsx';

type Value = { text: string; value: number; unit: string };
type Pair = { before: Value; after: Value };
type Measure = { title: string; pairs: Pair[]; min: number; max: number };
export type Comparison = { common: Measure[]; measures: Measure[]; labels: string[] };

type Parse = (text: string) => Value | undefined;
const arrow = /\s*(?:→|⇒|⟶|->|=>)\s*/;
const periods = [
  ['过去', '现在'], ['之前', '之后'], ['原来', '现在'], ['初始', '当前'],
  ['期初', '期末'], ['上期', '本期'], ['去年', '今年'], ['调整前', '调整后'], ['变化前', '变化后'],
  ['原先', '当前'], ['此前', '当前'], ['before', 'after'], ['old', 'new'], ['前', '后'], ['原', '现'],
];

// 先配对相同指标的前后标记，列的顺序和间距不影响结果。多种配对都成立时保留原表。
function pairedTitle(first: string, second: string) {
  const normalize = (s: string) => s.replaceAll('（', '(').replaceAll('）', ')').toLowerCase();
  const a = normalize(first), b = normalize(second);
  for (const [before, after] of periods) {
    if (a === before && b === after) return `${first} → ${second}`;
    for (const [left, right] of [[before, after], [`(${before})`, `(${after})`]]) {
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

export function readComparison({ headers, rows }: TableData, parse: Parse): Comparison | undefined {
  const labels = rows.map(row => row[0]);
  if (headers.length > 13 || rows.length > 12 || new Set(labels).size !== rows.length || labels.some(label => label.length > 24)) return;
  if (headers.some(h => !h) || rows.some(row => row.length !== headers.length)) return;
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
    const pairs: Pair[] = [];
    for (const row of rows) {
      const parts = paired ? [row[i], row[paired.after]] : row[i].split(arrow);
      if (parts.length !== 2) return;
      const before = parse(parts[0].trim()), after = parse(parts[1].trim());
      if (!before || !after || before.unit !== after.unit) return;
      if (pairs.length && before.unit !== pairs[0].before.unit) return;
      pairs.push({ before, after });
    }
    const values = pairs.flatMap(p => [p.before.value, p.after.value]);
    const measure = { title, pairs, min: Math.min(0, ...values), max: Math.max(0, ...values) };
    const same = pairs.every(p => p.before.value === pairs[0].before.value && p.after.value === pairs[0].after.value);
    (same ? common : measures).push(measure);
  }
  if (!measures.length || measures.length > 3 || common.length > 3) return;
  if (!measures.some(m => m.pairs.some(p => p.before.value !== p.after.value))) return;
  return { common, measures, labels };
}

const format = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 8, signDisplay: 'exceptZero' });
function ChangeText({ pair, title }: { pair: Pair; title: string }) {
  const { before, after } = pair;
  const diff = after.value - before.value;
  const percent = before.unit === '%' || (!before.unit && /[%％]/.test(title));
  const currency = before.unit.match(/^[¥￥$]/)?.[0] ?? '';
  const suffix = percent ? ' 个百分点' : before.unit.slice(currency.length);
  const delta = format.format(diff).replace(/^([+-])/, (_, sign: string) => sign + currency);
  return (
    <span className="change-text">
      <span>{before.text}</span><span className="change-arrow">→</span><b>{after.text}</b>
      <span className={diff > 0 ? 'change-up' : diff < 0 ? 'change-down' : 'change-flat'}>
        {diff === 0 ? '持平' : `${delta}${suffix}`}
      </span>
    </span>
  );
}

function ChangeTrack({ measure, pair }: { measure: Measure; pair: Pair }) {
  const { min, max } = measure;
  const at = (n: number) => 5 + 190 * (n - min) / (max - min);
  const a = at(pair.before.value), b = at(pair.after.value);
  const color = b === a ? '#78817b' : b > a ? '#286f5c' : '#b65d39';
  return (
    <div className="plot-scroll change-track" aria-hidden="true">
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 14" aria-label={`${measure.title}：${pair.before.text} → ${pair.after.text}`}>
        <path d="M5 7H195" stroke="#dbe0da" strokeWidth="1.5" />
        {min < 0 && max > 0 && <path d={`M${at(0)} 1V13`} stroke="#a5aea7" />}
        <line x1={a} y1="7" x2={b} y2="7" stroke={color} strokeWidth="3" />
        <circle cx={a} cy="7" r="4" stroke={color} strokeWidth="1.5" fill="#fffefa" />
        <circle cx={b} cy="7" r={b === a ? 2 : 4} fill={color} />
      </svg>
    </div>
  );
}

export function ChangePlot({ comparison }: { comparison: Comparison }) {
  const { common, measures, labels } = comparison;
  return (
    <figure className="data-plot change-plot">
      {common.length > 0 && <figcaption>
        {common.map(m => <div key={m.title}>
          <b>{m.title}</b><ChangeText pair={m.pairs[0]} title={m.title} />
        </div>)}
      </figcaption>}
      <div className={`change-grid change-count-${measures.length}`}>
        <div className="change-head">
          <span />{measures.map(m => <b key={m.title}>{m.title}</b>)}
        </div>
        {labels.map((label, i) => (
          <div className="change-row" key={label}>
            <b>{label}</b>
            {measures.map(m => (
              <div key={m.title} className="change-cell">
                <small>{m.title}</small>
                <ChangeText pair={m.pairs[i]} title={m.title} />
                <ChangeTrack pair={m.pairs[i]} measure={m} />
              </div>
            ))}
          </div>
        ))}
      </div>
    </figure>
  );
}
