import { useState } from 'react';
import { barScale, columnCaption, coordinateSeries, type Column, type TableData } from '@shared/visual/table.ts';

type Series = { data: TableData; y: Column };
const ink = '#266a59';
const clay = '#b45a39';
const colors = [ink, '#d38352', '#7896b1', '#b4b36b', '#92677c', '#78ac9e', '#d9af63', '#596774'];
const text = { fill: '#596a62', fontFamily: 'system-ui, sans-serif', fontSize: 13 };

export function CoordinatePlot({ data, mode, time, x, y }: Series & {
  mode: 'line' | 'scatter'; time?: number[]; x: Column;
}) {
  const [active, setActive] = useState<number>();
  const [focus, setFocus] = useState(0);
  const line = mode === 'line';
  const { axis, points, labels, ticks } = coordinateSeries(data, x, y, time, line);
  const current = active === undefined ? undefined : points[active];
  return (
    <figure className="data-plot" onMouseLeave={() => setActive(undefined)}>
      <figcaption>{columnCaption(y)} <span>／ {axis}</span></figcaption>
      <div className="plot-scroll">
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 710 275" role="img" {...text}
          aria-label={`${line ? '折线图' : '散点图'}：${columnCaption(y)}与${axis}`}>
          {ticks.map(({ value, label, y }, i) => (
            <g key={i} transform={`translate(0 ${y})`}>
              <line x1="88" x2="656" stroke={value === 0 ? '#9baea2' : '#d8dfd7'} strokeDasharray={value === 0 ? undefined : '3 5'} />
              <text x="78" y="5" textAnchor="end">{label}</text>
            </g>
          ))}
          {labels.map(({ x, label }, i) => <text key={i} x={x} y="257" textAnchor="middle">{label}</text>)}
          {line && <polyline points={points.map(p => `${p.x},${p.y}`).join(' ')} fill="none" stroke={ink} strokeWidth="2.5" strokeLinejoin="round" />}
          {points.map((p, i) => {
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
  const { min, at } = barScale(y.values);
  return (
    <figure className="data-plot ranking">
      <figcaption>{columnCaption(y)} <span>／ {data.headers[0]}</span></figcaption>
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
