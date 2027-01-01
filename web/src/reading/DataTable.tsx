import { useState, type ReactNode } from 'react';
import type { Element, Root } from 'hast';
import { ArrowLeftRight } from 'lucide-react';
import {
  chartSeries,
  listChart,
  parseValue,
  tableModeLabels,
  type Chart,
  type NumericMode,
  type TableData,
} from '@shared/visual/table.ts';
import { Diagram } from './CodeBlock.tsx';
import { CoordinatePlot, Distribution, Ranking } from './Plots.tsx';
import { ChangePlot } from './ChangePlot.tsx';
import { useClipView } from './Clip.tsx';
import { downloadText } from './download.ts';
import { tableJson } from '@shared/visual/export.ts';

export type { Chart, TableData, TableMode } from '@shared/visual/table.ts';

function elements(node: Element) {
  return node.children.filter((child) => child.type === 'element');
}

export function cellText(cell: Element): string {
  if (cell.children.length !== 1) return '';
  const child = cell.children[0];
  if (child.type === 'text') return child.value.trim();
  if (child.type === 'element' && ['code', 'strong', 'em'].includes(child.tagName) && !child.properties.dataFormula) {
    return cellText(child);
  }
  return '';
}

export function readTable(node: Element): TableData | undefined {
  const [head, body] = elements(node);
  if (head?.tagName !== 'thead' || body?.tagName !== 'tbody') return;
  const headers = elements(head).flatMap(elements).map(cellText);
  const rows = elements(body).map((row) => elements(row).map(cellText));
  return { headers, rows };
}

function alignTable(node: Element) {
  const [head, body] = elements(node);
  if (!head || !body) return;
  const rows = elements(body).map(elements);
  const headers = elements(head).flatMap(elements);
  const compact =
    headers.length === 2 &&
    rows.every((row) =>
      row.every((cell) => {
        const value = cellText(cell);
        return value && value.length <= 22;
      })
    );
  if (compact) node.properties.className = ['compact-pairs'];
  headers.forEach((cell, i) => {
    if (!rows.length || !rows.every((row) => row[i] && parseValue(cellText(row[i])))) return;
    const align = cell.properties.align || (i === 0 ? 'left' : 'right');
    cell.properties.align = align;
    for (const row of rows) {
      row[i].properties.align = align;
      row[i].properties.className = ['numeric-value'];
    }
  });
}
// 首列作为阅读起点，不让两列短数字都挤在表格右侧。
export function alignNumbers({ prefix, live }: { prefix: string; live: boolean }) {
  return (root: Root) => {
    function visit(node: Element) {
      if (node.properties.id === 'footnote-label') node.properties.id = prefix + 'footnote-label';
      if (node.properties.dataFootnoteRef) node.properties.ariaDescribedBy = [prefix + 'footnote-label'];
      if (node.tagName === 'table' && !live) alignTable(node);
      if (!live && node.tagName === 'ol' && !node.properties.start) {
        const items = elements(node);
        if (
          items.length >= 3 &&
          items.length <= 8 &&
          items.every((item) => {
            const first = item.children[0];
            return first?.type === 'element' && first.tagName === 'strong' && item.children.length > 1;
          })
        )
          node.properties.className = ['prose-steps'];
      }
      for (const child of elements(node)) visit(child);
    }
    for (const child of root.children) if (child.type === 'element') visit(child);
  };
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
  return listChart(rows);
}

function Narrative({ data, mode }: { data: Chart; mode: 'metrics' | 'timeline' | 'steps' }) {
  if (mode === 'metrics')
    return (
      <dl className="metrics">
        {data.rows.map(([label, value], i) => (
          <div key={i}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    );
  return (
    <ol className="timeline">
      {data.rows.map(([label, title, detail], i) => (
        <li key={i}>
          <small>{label}</small>
          <strong>{title}</strong>
          {detail && <div>{detail}</div>}
        </li>
      ))}
    </ol>
  );
}

function Axis({
  label,
  columns,
  current,
  choose,
}: {
  label: string;
  columns: Chart['columns'];
  current: Chart['columns'][number];
  choose: (index: number) => void;
}) {
  if (columns.length < 2) return null;
  return (
    <div className="axis-choices" role="group" aria-label={label}>
      <span>{label}</span>
      {columns.map((c) => (
        <button type="button" key={c.index} aria-pressed={current === c} onClick={() => choose(c.index)}>
          {c.name}
        </button>
      ))}
    </div>
  );
}

function NumericView({ data, mode }: { data: Chart; mode: NumericMode }) {
  const [horizontal, setHorizontal] = useState<number>();
  const [vertical, setVertical] = useState<number>();
  const scatter = mode === 'scatter';
  const { columns, choices, x, y, time } = chartSeries(data, mode, horizontal, vertical);
  const swap = scatter && columns.length === 2;
  return (
    <>
      {(swap || choices.length > 1) && (
        <div className="plot-tools axis-tools">
          {swap ? (
            <button type="button" className="swap-axes" onClick={() => setHorizontal(y.index)}>
              <ArrowLeftRight />
              交换坐标轴
            </button>
          ) : (
            <>
              {scatter && <Axis label="横轴" current={x} columns={columns} choose={setHorizontal} />}
              <Axis label={scatter ? '纵轴' : '指标'} current={y} columns={choices} choose={setVertical} />
            </>
          )}
        </div>
      )}
      {mode === 'share' ? (
        <Distribution data={data} y={y} />
      ) : mode === 'bars' ? (
        <Ranking data={data} y={y} />
      ) : (
        <CoordinatePlot key={`${x.index}-${y.index}`} data={data} mode={mode} time={time} x={x} y={y} />
      )}
    </>
  );
}

// 比较矩阵只调整阅读焦点，不改单元格原值；列标签与突出状态用文字和轮廓同时表达。
function MatrixView({ data }: { data: Chart }) {
  const [column, setColumn] = useState<string>();
  const columns = data.headers.slice(1);
  return (
    <div className="matrix-view">
      <div className="axis-choices" role="group" aria-label="突出维度">
        <span>维度</span>
        <button type="button" aria-pressed={!column} onClick={() => setColumn(undefined)}>
          全部
        </button>
        {columns.map((name) => (
          <button
            type="button"
            key={name}
            aria-pressed={column === name}
            onClick={() => setColumn(column === name ? undefined : name)}
          >
            {name}
          </button>
        ))}
      </div>
      <output className="matrix-status">{column ? `正在突出：${column}` : '显示全部维度'}</output>
      <div className="grid-wrap">
        <table className="matrix-table">
          <thead>
            <tr>
              {data.headers.map((header, index) => (
                <th
                  key={index}
                  scope="col"
                  aria-pressed={index > 0 ? column === header : undefined}
                  className={column && index > 0 ? (column === header ? 'is-focus' : 'is-dim') : undefined}
                >
                  {header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {row.map((cell, index) =>
                  index === 0 ? (
                    <th key={index} scope="row">
                      {cell}
                    </th>
                  ) : (
                    <td
                      key={index}
                      className={column ? (column === data.headers[index] ? 'is-focus' : 'is-dim') : undefined}
                    >
                      {cell}
                    </td>
                  )
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function DataTable({ data, children, list = false }: { data: Chart; children: ReactNode; list?: boolean }) {
  const [mode, choose] = useClipView(data.options);
  function saveData() {
    downloadText(tableJson(data), '表格数据.json', 'application/json;charset=utf-8');
  }
  return (
    <div className="visual-table">
      <div className="plot-tools view-tools" role="group" aria-label="展示方式">
        {data.options.map((m) => (
          <button type="button" key={m} aria-pressed={m === mode} onClick={() => choose(m)}>
            {list && m === 'table' ? '原列表' : tableModeLabels[m]}
          </button>
        ))}
        <button type="button" onClick={saveData}>
          保存数据
        </button>
      </div>
      {mode === 'changes' && data.comparison && <ChangePlot comparison={data.comparison} />}
      {mode === 'diagram' && data.source && <Diagram key={data.source} raw={data.source} />}
      {mode === 'matrix' && <MatrixView data={data} />}
      {(mode === 'steps' || mode === 'timeline' || mode === 'metrics') && <Narrative data={data} mode={mode} />}
      {(mode === 'line' || mode === 'scatter' || mode === 'bars' || mode === 'share') && (
        <NumericView data={data} mode={mode} />
      )}
      <div hidden={mode !== 'table'} className="plot-original">
        {children}
      </div>
    </div>
  );
}
