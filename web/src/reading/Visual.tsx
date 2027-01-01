import { useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  directRelations,
  findDirectedPath,
  layoutTree,
  layoutWorkflow,
  stepLabel,
  targetNodeIds,
  treeRelations,
  type TreeBlock,
  type WorkflowBlock,
} from '@shared/visual/graph.ts';
import { graphSvg } from '@shared/visual/export.ts';
import { SaveViewContext, ViewPreferenceContext, VisualFollowup } from './Clip.tsx';
import { downloadText } from './download.ts';

type Block = TreeBlock | WorkflowBlock;
type TreeNodeItem = TreeBlock['nodes'][number];
type BlockNode = TreeNodeItem | WorkflowBlock['nodes'][number];

function OutlineNode({
  id,
  depth,
  byId,
  childMap,
  focus,
  onPick,
}: {
  id: string;
  depth: number;
  byId: Map<string, BlockNode>;
  childMap: Map<string, string[]>;
  focus?: string;
  onPick: (id: string) => void;
}) {
  const [open, setOpen] = useState(depth < 1);
  const item = byId.get(id);
  if (!item) return null;
  const kids = childMap.get(id) ?? [];
  const label = (
    <>
      <span>{item.label}</span>
      {item.role && <small>{item.role}</small>}
    </>
  );
  if (!kids.length) {
    return (
      <li>
        <button type="button" className={focus === id ? 'is-focus' : undefined} aria-pressed={focus === id} onClick={() => onPick(id)}>
          {label}
        </button>
        {item.note && <p>{item.note}</p>}
      </li>
    );
  }
  return (
    <li>
      <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary className={focus === id ? 'is-focus' : undefined} onClick={() => onPick(id)}>
          {label}
        </summary>
        {item.note && <p>{item.note}</p>}
        <ul>
          {kids.map((child) => (
            <OutlineNode
              key={child}
              id={child}
              depth={depth + 1}
              byId={byId}
              childMap={childMap}
              focus={focus}
              onPick={onPick}
            />
          ))}
        </ul>
      </details>
    </li>
  );
}

function relationText(block: Block, id: string) {
  if (block.type === 'tree') {
    const { parent, children } = treeRelations(block, id);
    return {
      incoming: parent ? [{ id: parent.id, label: parent.label }] : [],
      outgoing: children.map((child) => ({ id: child.id, label: child.label })),
    };
  }
  const { incoming, outgoing } = directRelations(block, id);
  return {
    incoming: incoming.map((item) => ({ id: item.id, label: `${item.label}${item.edge ? `（${item.edge}）` : ''}` })),
    outgoing: outgoing.map((item) => ({ id: item.id, label: `${item.label}${item.edge ? `（${item.edge}）` : ''}` })),
  };
}

export function VisualGraph({ block }: { block: Block }) {
  const preference = useContext(ViewPreferenceContext);
  const saveView = useContext(SaveViewContext);
  const followup = useContext(VisualFollowup);
  const marker = 'v-arrow-' + useId().replace(/[^\w-]/g, '') + '-';
  const layout = useMemo(() => (block.type === 'tree' ? layoutTree(block) : layoutWorkflow(block)), [block]);
  const [view, setView] = useState<'tree' | 'outline'>(preference === 'outline' ? 'outline' : 'tree');
  useEffect(() => {
    if (block.type === 'tree') setView(preference === 'outline' ? 'outline' : 'tree');
  }, [preference, block.type]);
  const [focus, setFocus] = useState<string>();
  const [pathMode, setPathMode] = useState(false);
  const [start, setStart] = useState<string>();
  const [end, setEnd] = useState<string>();
  const [stepIndex, setStepIndex] = useState<number>();
  const figure = useRef<HTMLElement>(null);
  const steps = block.type === 'workflow' ? (block.steps ?? []) : [];
  const activeStep = stepIndex !== undefined ? steps[stepIndex] : undefined;
  const stepPath = activeStep?.target.type === 'path' ? activeStep.target.nodes : undefined;
  const queryPath = block.type === 'workflow' && start && end && !stepPath ? findDirectedPath(block, start, end) : undefined;
  const highlightedPath = stepPath ?? queryPath?.path;
  const pathNodes = new Set(highlightedPath ?? []);
  const pathEdges = new Set<string>();
  if (highlightedPath) {
    for (let i = 1; i < highlightedPath.length; i++) pathEdges.add(`${highlightedPath[i - 1]}\u0001${highlightedPath[i]}`);
  }
  const relations = focus ? relationText(block, focus) : undefined;
  const focusedNode = focus ? block.nodes.find((item) => item.id === focus) : undefined;

  useEffect(() => {
    if (!focus && !start && !end && stepIndex === undefined && !pathMode) return;
    const node = figure.current;
    if (!node) return;
    function clearKey(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setFocus(undefined);
      setStart(undefined);
      setEnd(undefined);
      setStepIndex(undefined);
      setPathMode(false);
    }
    node.addEventListener('keydown', clearKey);
    return () => node.removeEventListener('keydown', clearKey);
  }, [focus, start, end, stepIndex, pathMode]);

  function clearAll() {
    setFocus(undefined);
    setStart(undefined);
    setEnd(undefined);
    setStepIndex(undefined);
    setPathMode(false);
  }

  function pickNode(id: string) {
    if (block.type === 'workflow' && pathMode) {
      setStepIndex(undefined);
      if (!start) setStart(id);
      else if (!end && id !== start) setEnd(id);
      else {
        setStart(id);
        setEnd(undefined);
      }
      setFocus(undefined);
      return;
    }
    if (focus === id) return clearAll();
    setFocus(id);
    setStart(undefined);
    setEnd(undefined);
    if (block.type === 'workflow') {
      const direct = steps.findIndex((step) => step.target.type === 'node' && step.target.id === id);
      const related = direct >= 0 ? direct : steps.findIndex((step) => targetNodeIds(step.target).includes(id));
      setStepIndex(related >= 0 ? related : undefined);
    }
  }

  function selectStep(index: number) {
    const step = steps[index];
    if (!step) return;
    setStepIndex(index);
    setPathMode(false);
    if (step.target.type === 'node') {
      setFocus(step.target.id);
      setStart(undefined);
      setEnd(undefined);
    } else {
      setFocus(undefined);
      setStart(step.target.nodes[0]);
      setEnd(step.target.nodes[step.target.nodes.length - 1]);
    }
  }

  function chooseView(next: 'tree' | 'outline') {
    setView(next);
    saveView?.(next);
  }

  function saveSvg() {
    downloadText(graphSvg(block), `${block.title || (block.type === 'tree' ? '知识树' : '流程图')}.svg`, 'image/svg+xml;charset=utf-8');
  }

  function askFollowup() {
    if (!followup) return;
    const lines: string[] = [];
    if (focusedNode) {
      lines.push(`节点：${focusedNode.label}`);
      if (focusedNode.role) lines.push(`职责：${focusedNode.role}`);
      if (focusedNode.note) lines.push(`说明：${focusedNode.note}`);
      if (relations?.incoming.length) lines.push(`直接上游：${relations.incoming.map((item) => item.label).join('、')}`);
      if (relations?.outgoing.length) lines.push(`直接下游：${relations.outgoing.map((item) => item.label).join('、')}`);
    }
    if (highlightedPath?.length) {
      const labels = highlightedPath.map((id) => block.nodes.find((item) => item.id === id)?.label ?? id);
      lines.push(`有向路径：${labels.join(' → ')}`);
      if (queryPath?.multiple) lines.push('（材料里还有别的路径，这里只引用当前显示的一条）');
    }
    if (activeStep) {
      lines.push(`相关步骤：${activeStep.title}${activeStep.text ? ` · ${activeStep.text}` : ''}`);
    }
    if (!lines.length) return;
    followup({
      title: focusedNode?.label ?? '图示路径',
      body: lines.join('\n'),
      category: '图示',
    });
  }

  function nodeClass(id: string) {
    const classes = ['visual-node'];
    if (focus === id) classes.push('is-focus');
    if (pathNodes.has(id) || start === id || end === id) classes.push('is-path');
    const neighbor = !!relations && (relations.incoming.some((item) => item.id === id) || relations.outgoing.some((item) => item.id === id));
    if (neighbor) classes.push('is-neighbor');
    const active = focus || pathNodes.size || relations || start || end;
    if (active && focus !== id && !pathNodes.has(id) && start !== id && end !== id && !neighbor) classes.push('is-dim');
    return classes.join(' ');
  }

  function edgeClass(from: string, to: string, back?: boolean) {
    const classes = ['visual-edge'];
    if (back) classes.push('is-back');
    if (pathEdges.has(`${from}\u0001${to}`)) classes.push('is-path');
    else if (relations && (from === focus || to === focus)) classes.push('is-neighbor');
    const active = focus || pathEdges.size || relations;
    if (active && !pathEdges.has(`${from}\u0001${to}`) && !(relations && (from === focus || to === focus))) classes.push('is-dim');
    return classes.join(' ');
  }

  const childMap = new Map<string, string[]>();
  if (block.type === 'tree') {
    for (const item of block.nodes) {
      if (!item.parent) continue;
      const list = childMap.get(item.parent) ?? [];
      list.push(item.id);
      childMap.set(item.parent, list);
    }
  }
  const byId: Map<string, BlockNode> = new Map(block.nodes.map((item) => [item.id, item] as const));
  const treeRoot = block.type === 'tree' ? block.nodes.find((item) => !item.parent) : undefined;
  const labelOf = (id: string) => block.nodes.find((item) => item.id === id)?.label ?? id;
  const route = pathMode
    ? !start
      ? '请选择起点'
      : !end
        ? '请选择终点'
        : `从「${labelOf(start)}」到「${labelOf(end)}」`
    : undefined;

  return (
    <figure
      ref={figure}
      className="visual-block"
      data-visual-kind={block.type}
      tabIndex={-1}
    >
      {block.title && <figcaption>{block.title}</figcaption>}
      <div className="visual-tools" role="group" aria-label="图操作">
        {block.type === 'tree' && (
          <>
            <button type="button" aria-pressed={view === 'tree'} onClick={() => chooseView('tree')}>树形图</button>
            <button type="button" aria-pressed={view === 'outline'} onClick={() => chooseView('outline')}>大纲</button>
          </>
        )}
        {block.type === 'workflow' && (
          <button
            type="button"
            aria-pressed={pathMode}
            onClick={() => {
              setPathMode(!pathMode);
              setStart(undefined);
              setEnd(undefined);
              setStepIndex(undefined);
              setFocus(undefined);
            }}
          >
            追踪路径
          </button>
        )}
        {(focus || start || end || stepIndex !== undefined || pathMode) && (
          <button type="button" onClick={clearAll}>恢复全图</button>
        )}
        <button type="button" onClick={saveSvg}>保存 SVG</button>
        {followup && (focus || highlightedPath?.length) && (
          <button type="button" onClick={askFollowup}>追问所选</button>
        )}
      </div>
      {route && <p className="visual-hint" role="status">{route}</p>}
      {block.type === 'tree' && view === 'outline' ? (
        <nav className="visual-outline" aria-label={block.title ?? '知识树大纲'}>
          <ul className="tree-outline">
            {treeRoot && (
              <OutlineNode
                id={treeRoot.id}
                depth={0}
                byId={byId}
                childMap={childMap}
                focus={focus}
                onPick={pickNode}
              />
            )}
          </ul>
        </nav>
      ) : (
        <div className="visual-scroll" tabIndex={0} aria-label={`${block.type === 'tree' ? '知识树' : '流程图'}，可横向滚动`}>
          <svg
            xmlns="http://www.w3.org/2000/svg"
            className="visual-svg"
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            width={layout.width}
            height={layout.height}
            role="group"
            aria-label={block.title ?? (block.type === 'tree' ? '知识树' : '流程图')}
          >
            <defs>
              <marker id={marker} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0 0 L10 5 L0 10 z" fill="#596a62" className="visual-arrow" />
              </marker>
            </defs>
            {layout.edges.map((edge, index) => (
              <g key={index}>
                <path
                  d={edge.d}
                  className={edgeClass(edge.from, edge.to, edge.back)}
                  markerEnd={`url(#${marker})`}
                  fill="none"
                  stroke="#718e81"
                  strokeWidth={1.4}
                  strokeDasharray={edge.back ? '5 4' : undefined}
                />
                {edge.label && (
                  <text
                    x={edge.lx}
                    y={edge.ly}
                    textAnchor="middle"
                    fill="#50645c"
                    fontSize={12}
                    fontFamily="system-ui, sans-serif"
                    className="visual-edge-label"
                  >
                    {edge.label}
                  </text>
                )}
              </g>
            ))}
            {layout.nodes.map((item) => {
              const source = byId.get(item.id);
              const classes = nodeClass(item.id);
              return (
                <g
                  key={item.id}
                  className={classes}
                  tabIndex={0}
                  role="button"
                  aria-label={`${source?.label ?? item.id}${source?.role ? `，${source.role}` : ''}`}
                  aria-pressed={focus === item.id || pathNodes.has(item.id) || start === item.id || end === item.id}
                  onClick={() => pickNode(item.id)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return;
                    event.preventDefault();
                    pickNode(item.id);
                  }}
                >
                  <rect x={item.x} y={item.y} width={item.w} height={item.h} rx="8" fill="#f3f6f0" stroke="#92ab9c" strokeWidth={1.2} />
                  {source?.role && (
                    <text
                      x={item.x + item.w / 2}
                      y={item.y + 16}
                      textAnchor="middle"
                      fill="#596a62"
                      fontSize={10}
                      fontFamily="system-ui, sans-serif"
                      className="visual-role"
                    >
                      {source.role}
                    </text>
                  )}
                  {item.lines.map((line, lineIndex) => (
                    <text
                      key={lineIndex}
                      x={item.x + item.w / 2}
                      y={item.y + (source?.role ? 34 : 22) + lineIndex * 18}
                      textAnchor="middle"
                      fill="#203e36"
                      fontSize={13}
                      fontFamily="system-ui, sans-serif"
                      className="visual-label"
                    >
                      {line}
                    </text>
                  ))}
                </g>
              );
            })}
          </svg>
        </div>
      )}
      {steps.length > 0 && (
        <section className="visual-steps" aria-label="讲解步骤">
          <div className="visual-step-nav">
            <button type="button" onClick={() => selectStep(stepIndex === undefined ? 0 : Math.max(0, stepIndex - 1))} disabled={stepIndex === 0}>上一步</button>
            <small>{stepIndex === undefined ? `共 ${steps.length} 步` : `第 ${stepIndex + 1} / ${steps.length} 步`}</small>
            <button
              type="button"
              onClick={() => selectStep(stepIndex === undefined ? 0 : Math.min(steps.length - 1, stepIndex + 1))}
              disabled={stepIndex === steps.length - 1}
            >
              下一步
            </button>
          </div>
          <ol>
            {steps.map((step, index) => (
              <li key={step.id ?? index} data-active={index === stepIndex}>
                <button type="button" aria-pressed={index === stepIndex} onClick={() => selectStep(index)}>
                  <strong>{step.title}</strong>
                  {step.text && <span>{step.text}</span>}
                </button>
              </li>
            ))}
          </ol>
        </section>
      )}
      <output className="visual-detail" aria-live="polite">
        {focusedNode ? (
          <>
            <strong>{focusedNode.label}</strong>
            {focusedNode.role && <em>{focusedNode.role}</em>}
            {focusedNode.note && <p>{focusedNode.note}</p>}
            <p>
              直接上游：{relations?.incoming.length ? relations.incoming.map((item) => item.label).join('、') : '无'}
              <br />
              直接下游：{relations?.outgoing.length ? relations.outgoing.map((item) => item.label).join('、') : '无'}
            </p>
          </>
        ) : null}
        {activeStep && (
          <p className="visual-step-detail">
            步骤「{activeStep.title}」{activeStep.text ? `：${activeStep.text}` : ''}
            {block.type === 'workflow' && ` · 目标：${stepLabel(block, activeStep)}`}
          </p>
        )}
        {highlightedPath?.length ? (
          <p className="visual-path">
            有向路径：{highlightedPath.map((id) => block.nodes.find((item) => item.id === id)?.label ?? id).join(' → ')}
            {queryPath?.multiple ? '（材料里有多条路径，这里显示其中一条，不是全部）' : ''}
          </p>
        ) : null}
        {block.type === 'workflow' && start && end && !highlightedPath ? <p role="status">没有已记录的有向路径</p> : null}
        {!focusedNode && !activeStep && !highlightedPath && !(block.type === 'workflow' && start && end) ? (
          <p>{block.type === 'workflow' ? '选择节点查看说明与直接上下游；选中两个节点可追踪已声明的有向路径。' : '选择节点查看说明与上下级。'}</p>
        ) : null}
      </output>
      <details className="visual-text">
        <summary>文字说明</summary>
        {block.type === 'tree' ? (
          <ul>
            {block.nodes.map((item) => (
              <li key={item.id}>
                <strong>{item.label}</strong>
                {item.role && <small>（{item.role}）</small>}
                {item.parent && ` · 上级：${byId.get(item.parent)?.label ?? item.parent}`}
                {item.note && <p>{item.note}</p>}
              </li>
            ))}
          </ul>
        ) : (
          <>
            <ul>
              {block.nodes.map((item) => (
                <li key={item.id}>
                  <strong>{item.label}</strong>
                  {item.role && <small>（{item.role}）</small>}
                  {item.note && <p>{item.note}</p>}
                </li>
              ))}
            </ul>
            <ul>
              {block.edges.map((edge, index) => (
                <li key={index}>
                  {byId.get(edge.from)?.label ?? edge.from} → {byId.get(edge.to)?.label ?? edge.to}
                  {edge.label ? `（${edge.label}）` : ''}
                </li>
              ))}
            </ul>
            {steps.length > 0 && (
              <ol>
                {steps.map((step, index) => (
                  <li key={step.id ?? index}>
                    <strong>{step.title}</strong>：{step.text}
                  </li>
                ))}
              </ol>
            )}
          </>
        )}
      </details>
    </figure>
  );
}
