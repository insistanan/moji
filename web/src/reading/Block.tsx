import { useEffect, useState, type ReactNode } from 'react';
import type { Presentation } from '@shared/presentation.ts';
import { parseValue, formatNumber } from '@shared/visual/table.ts';
import { CopyButton } from './CopyButton.tsx';
import { VisualGraph } from './Visual.tsx';

const factLabels = { fact: '事实', exception: '例外', next: '下一步' } as const;

function MetricItemView({ item }: { item: Extract<Presentation, { type: 'metrics' }>['items'][number] }) {
  if (item.limit === undefined || !item.unit || !item.direction) {
    return (
      <div>
        <dt>{item.label}</dt>
        <dd>{item.value}</dd>
        {item.note && <p className="metric-note">{item.note}</p>}
      </div>
    );
  }
  const current = parseValue(item.value);
  const sign = item.direction === 'atLeast' ? '≥' : '≤';
  const met =
    current && current.unit === item.unit
      ? item.direction === 'atLeast'
        ? current.value >= item.limit
        : current.value <= item.limit
      : undefined;
  return (
    <div className="metric-threshold">
      <dt>{item.label}</dt>
      <dd>
        <span>{item.value}</span>
        <small>
          界限：{sign} {formatNumber(item.limit)} {item.unit}
        </small>
        {met !== undefined && <em data-met={met}>{met ? '达到界限' : '未达界限'}</em>}
      </dd>
      {item.note && <p className="metric-note">{item.note}</p>}
    </div>
  );
}

function readProgress(key?: string) {
  if (!key) return { changes: 0n, notice: '' };
  try {
    const saved = localStorage.getItem(key);
    if (saved === null) return { changes: 0n, notice: '' };
    if (/^\d+$/.test(saved)) return { changes: BigInt(saved), notice: '' };
    return { changes: 0n, notice: '保存的清单进度已损坏，请重新勾选。' };
  } catch {
    return { changes: 0n, notice: '浏览器无法读取已保存的清单进度。' };
  }
}

export function Checklist({
  title,
  items,
  initial,
  storageKey,
}: {
  title: string;
  items: ReactNode[];
  initial?: boolean[];
  storageKey?: string;
}) {
  // 只记录用户相对于原文的改动。
  const [{ changes, notice }, setProgress] = useState(() => readProgress(storageKey));
  useEffect(() => {
    if (!storageKey) return;
    function sync(e: Event) {
      setProgress((e as CustomEvent<ReturnType<typeof readProgress>>).detail);
    }
    window.addEventListener(storageKey, sync);
    return () => window.removeEventListener(storageKey, sync);
  }, [storageKey]);
  function toggle(i: number) {
    const next = changes ^ (1n << BigInt(i));
    let message = '';
    if (storageKey) {
      try {
        localStorage.setItem(storageKey, String(next));
      } catch {
        message = '浏览器无法保存进度，离开此对话后本次更改会丢失。';
      }
    }
    const progress = { changes: next, notice: message };
    setProgress(progress);
    if (storageKey) window.dispatchEvent(new CustomEvent(storageKey, { detail: progress }));
  }
  const checked = items.map((_, i) => Boolean(initial?.[i]) !== Boolean(changes & (1n << BigInt(i))));
  const count = checked.filter(Boolean).length;
  return (
    <section className="checklist">
      <div className="block-title">
        <strong>{title}</strong>
        <small>
          {count} / {items.length}
        </small>
      </div>
      <progress value={count} max={items.length} aria-label={title} />
      {items.map((v, i) => (
        <label key={i}>
          <input type="checkbox" checked={checked[i]} onChange={() => toggle(i)} />
          <span>{v}</span>
        </label>
      ))}
      {notice && <small role="status">{notice}</small>}
    </section>
  );
}

export function Block({ block, storageKey }: { block: Presentation; storageKey?: string }) {
  switch (block.type) {
    case 'checklist':
      return <Checklist key={storageKey} title={block.title} items={block.items} storageKey={storageKey} />;
    case 'comparison':
      return (
        <div className="comparison">
          {block.items.map((v, i) => (
            <section key={i}>
              <small>{String.fromCharCode(65 + i)}</small>
              <h3>{v.title}</h3>
              <p>{v.text}</p>
              <ul>
                {v.points.map((point, j) => (
                  <li key={j}>{point}</li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      );
    case 'bars': {
      const max = Math.max(...block.items.map((v) => v.value));
      return (
        <figure className="bars">
          <figcaption>{block.title}</figcaption>
          {block.items.map(({ label, value }, i) => (
            <div className="bar" key={i}>
              <span>{label}</span>
              <div aria-hidden="true">
                <i style={{ width: `${max ? (value / max) * 100 : 0}%` }} />
              </div>
              <b>
                {value.toLocaleString('zh-CN', { maximumSignificantDigits: 15 })} {block.unit}
              </b>
            </div>
          ))}
        </figure>
      );
    }
    case 'timeline':
      return (
        <ol className="timeline">
          {block.items.map((v, i) => (
            <li key={i}>
              <small>{v.label}</small>
              <strong>{v.title}</strong>
              <div>{v.text}</div>
            </li>
          ))}
        </ol>
      );
    case 'metrics':
      return (
        <dl className="metrics">
          {block.items.map((v, i) => (
            <MetricItemView key={i} item={v} />
          ))}
        </dl>
      );
    case 'facts':
      return (
        <figure className="facts">
          {block.title && <figcaption>{block.title}</figcaption>}
          <ul>
            {block.items.map((item, i) => (
              <li key={i} data-kind={item.kind}>
                <strong>{item.label ?? factLabels[item.kind]}</strong>
                <p>{item.text}</p>
              </li>
            ))}
          </ul>
        </figure>
      );
    case 'tree':
    case 'workflow':
      return <VisualGraph block={block} />;
    case 'palette':
      return (
        <div className="palette">
          {block.items.map((v, i) => (
            <div key={i} data-value={v.value}>
              <div className="color" style={{ background: v.value }} />
              <strong>{v.label}</strong>
              <CopyButton label={v.value} text={v.value} />
            </div>
          ))}
        </div>
      );
  }
}
