import { useState } from 'react';
import type { Column, TableData } from './DataTable.tsx';

type Series = { data: TableData; y: Column };
const ink = '#266a59';
const clay = '#b45a39';
const colors = [ink, '#d38352', '#7896b1', '#b4b36b', '#92677c', '#78ac9e', '#d9af63', '#596774'];
const text = { fill: '#596a62', fontFamily: 'system-ui, sans-serif', fontSize: 13 };

function caption(c: Column) {
  return c.unit && !c.name.includes(c.unit) ? `${c.name}（${c.unit}）` : c.name;
}

// 数据决定可见范围，刻度取易读的整步长，不把边距生成的小数当成观测值。
function scale(values: number[]) {
  const low = Math.min(...values), high = Math.max(...values);
  const pad = low === high ? Math.max(1, Math.abs(low) * .05) : (high - low) * .045;
  const start = low - pad, end = high + pad;
  const raw = (end - start) / 5;
  const base = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5, 10].find(n => n * base >= raw) ?? 10) * base;
  const first = Math.ceil(start / step);
  const ticks = Array.from({ length: Math.max(0, Math.floor(end / step) - first + 1) }, (_, i) => {
    const n = Number(((first + i) * step).toPrecision(12));
    const label = String(n);
    return { value: n, label: label.length > 10 ? n.toExponential(3) : label };
  });
  return { ticks, at: (n: number) => (n - start) / (end - start) };
}

export function CoordinatePlot({ data, mode, time, x, y }: Series & {
  mode: 'line' | 'scatter'; time?: number[]; x: Column;
}) {
  const [active, setActive] = useState<number>();
  const [focus, setFocus] = useState(0);
  const line = mode === 'line';
  const axis = time ? data.headers[0] : caption(x);
  const xs = time ?? x.values;
  const xScale = scale(xs), yScale = scale(y.values);
  const px = (n: number) => 88 + xScale.at(n) * 568;
  const py = (n: number) => 232 - yScale.at(n) * 210;
  const xi = time ? 0 : x.index;
  const points = data.rows.map((row, i) => ({
    x: px(xs[i]), y: py(y.values[i]), label: row[xi],
    detail: [xi && y.index ? row[0] : '', `${data.headers[xi]}：${row[xi]}`, `${y.name}：${row[y.index]}`].filter(Boolean).join(' · '),
  }));
  if (line) points.sort((a, b) => a.x - b.x);
  const current = active === undefined ? undefined : points[active];
  const last = points[points.length - 1];
  let previous = -Infinity;
  return (
    <figure className="data-plot" onMouseLeave={() => setActive(undefined)}>
      <figcaption>{caption(y)} <span>／ {axis}</span></figcaption>
      <div className="plot-scroll">
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 710 275" role="img" {...text}
          aria-label={`${line ? '折线图' : '散点图'}：${caption(y)}与${axis}`}>
          {yScale.ticks.map(({ value, label }, i) => (
            <g key={i} transform={`translate(0 ${py(value)})`}>
              <line x1="88" x2="656" stroke={value === 0 ? '#9baea2' : '#d8dfd7'} strokeDasharray={value === 0 ? undefined : '3 5'} />
              <text x="78" y="5" textAnchor="end">{label}</text>
            </g>
          ))}
          {!time && xScale.ticks.map(({ value, label }, i) => <text key={i} x={px(value)} y="257" textAnchor="middle">{label}</text>)}
          {line && <polyline points={points.map(p => `${p.x},${p.y}`).join(' ')} fill="none" stroke={ink} strokeWidth="2.5" strokeLinejoin="round" />}
          {points.map((p, i) => {
            const show = time && (p === last || (p.x - previous > 104 && last.x - p.x > 104));
            if (show) previous = p.x;
            return (
              <g key={i} tabIndex={focus === i ? 0 : -1} aria-label={p.detail}
                onKeyDown={e => {
                  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                  e.preventDefault();
                  const next = e.key === 'ArrowLeft' ? e.currentTarget.previousElementSibling : e.currentTarget.nextElementSibling;
                  if (next instanceof SVGGElement && next.hasAttribute('tabindex')) next.focus();
                }} onPointerEnter={() => setActive(i)} onPointerDown={() => setActive(i)}
                onFocus={() => { setFocus(i); setActive(i); }} onBlur={() => setActive(undefined)}>
                <title>{p.detail}</title>
                <circle cx={p.x} cy={p.y} r={!line ? 5.5 : points.length > 60 ? 2 : 4.3}
                  fill={line ? ink : clay} fillOpacity={line ? 1 : .78} stroke="#fffefa" strokeWidth="1.4" />
                <circle cx={p.x} cy={p.y} r="11" fill="transparent" />
                {show && <text x={p.x} y="257" textAnchor="middle">{p.label}</text>}
              </g>
            );
          })}
          {current && <g className="plot-cursor" pointerEvents="none">
            <line x1={current.x} x2={current.x} y1={current.y + 9} y2="234" stroke="#9aab9f" strokeDasharray="3 4" />
            <circle cx={current.x} cy={current.y} r="9" fill="none" stroke={clay} strokeWidth="1.5" />
          </g>}
        </svg>
      </div>
      <output>{current?.detail ?? `${points.length} 个数据点`}</output>
    </figure>
  );
}

export function Ranking({ data, y }: Series) {
  const min = Math.min(0, ...y.values), max = Math.max(0, ...y.values);
  const at = (n: number) => 100 * (n - min) / (max - min || 1);
  return (
    <figure className="data-plot ranking">
      <figcaption>{caption(y)} <span>／ {data.headers[0]}</span></figcaption>
      {data.rows.map((row, i) => {
        const value = y.values[i];
        return (
          <div className="rank-row" key={i}>
            <span>{row[0]}</span>
            <div className="plot-scroll" aria-hidden="true">
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 12" preserveAspectRatio="none">
                <rect x="0" y="5" height="2" width="100" fill="#e6ebe5" />
                <rect x={Math.min(at(value), at(0))} y="2" width={Math.abs(at(value) - at(0))} height="8" rx="0.5" fill={value < 0 ? clay : ink} />
                {min < 0 && <path d={`M${at(0)} 0v12`} stroke="#5f7467" strokeWidth=".35" />}
              </svg>
            </div>
            <b>{row[y.index]}</b>
          </div>
        );
      })}
    </figure>
  );
}

export function Distribution({ data, y }: Series) {
  const total = y.values.reduce((sum, n) => sum + n, 0);
  let offset = 0;
  return (
    <figure className="data-plot distribution">
      <figcaption>{y.name} <span>／ {data.headers[0]}</span></figcaption>
      <div className="share-layout">
        <div className="plot-scroll">
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" role="img" aria-label={y.name} {...text}>
            {y.values.map((value, i) => {
              const length = value / total * 100;
              const start = offset;
              offset += length;
              return <circle key={i} cx="100" cy="100" r="78" fill="none" pathLength="100" transform="rotate(-90 100 100)"
                stroke={colors[i]} strokeWidth="29" strokeDasharray={`${length} ${100 - length}`} strokeDashoffset={-start}>
                <title>{data.rows[i][0]} · {data.rows[i][y.index]}</title>
              </circle>;
            })}
            <text x="100" y="108" fontSize="24" textAnchor="middle" fill={ink}>{data.rows.length} 项</text>
          </svg>
        </div>
        <dl className="share-key">
          {data.rows.map((row, i) => (
            <div key={i}><dt>{row[0]}</dt><dd>{row[y.index]}</dd></div>
          ))}
        </dl>
      </div>
    </figure>
  );
}
