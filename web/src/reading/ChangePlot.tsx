import { changeDelta, type Comparison, type Measure, type Pair } from '@shared/visual/table.ts';

function ChangeText({ pair, title }: { pair: Pair; title: string }) {
  const diff = pair.after.value - pair.before.value;
  return (
    <span className="change-text">
      <span>{pair.before.text}</span><span className="change-arrow">→</span><b>{pair.after.text}</b>
      <span className={diff > 0 ? 'change-up' : diff < 0 ? 'change-down' : 'change-flat'}>
        {changeDelta(pair, title)}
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
