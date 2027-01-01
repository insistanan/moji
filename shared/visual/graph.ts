import type { Presentation, StepTarget, WorkflowEdge, WorkflowStep } from './content.ts';

export type LaidOutNode = { id: string; x: number; y: number; w: number; h: number; lines: string[] };
export type LaidOutEdge = { from: string; to: string; label?: string; d: string; lx: number; ly: number; back?: boolean };
export type VisualLayout = { width: number; height: number; nodes: LaidOutNode[]; edges: LaidOutEdge[] };

export type TreeBlock = Extract<Presentation, { type: 'tree' }>;
export type WorkflowBlock = Extract<Presentation, { type: 'workflow' }>;

export function textUnits(char: string) {
  return /[\u2e80-\uffff]/.test(char) ? 2 : 1;
}

// 按显示宽度折行，保持完整标签可读，不在几何层截断文字。
export function wrapLabel(text: string, maxUnits = 22) {
  const lines: string[] = [];
  let line = '';
  let units = 0;
  for (const char of text.trim()) {
    const width = textUnits(char);
    if (units + width > maxUnits) {
      if (line.trim()) lines.push(line.trimEnd());
      line = '';
      units = 0;
    }
    if (!line && /\s/.test(char)) continue;
    line += char;
    units += width;
  }
  if (line.trim()) lines.push(line.trimEnd());
  return lines.length ? lines : [''];
}

export function nodeBoxHeight(lines: string[]) {
  return 26 + lines.length * 18;
}

const boxWidth = 164;
const margin = 28;
const gapX = 34;
const gapY = 64;

export function layoutTree(block: TreeBlock): VisualLayout {
  const children = new Map<string, string[]>();
  for (const item of block.nodes) {
    if (!item.parent) continue;
    const list = children.get(item.parent) ?? [];
    list.push(item.id);
    children.set(item.parent, list);
  }
  const root = block.nodes.find((item) => !item.parent);
  const depths = new Map<string, number>();
  const positions = new Map<string, number>();
  let nextSlot = 0;
  let maxDepth = 0;
  const place = (id: string, depth: number): number => {
    depths.set(id, depth);
    maxDepth = Math.max(maxDepth, depth);
    const kids = children.get(id) ?? [];
    let slot: number;
    if (!kids.length) slot = nextSlot++;
    else {
      const slots = kids.map((child) => place(child, depth + 1));
      slot = (Math.min(...slots) + Math.max(...slots)) / 2;
    }
    positions.set(id, slot);
    return slot;
  };
  if (root) place(root.id, 0);
  const laid: LaidOutNode[] = [];
  const rowHeight = new Map<number, number>();
  for (const item of block.nodes) {
    const lines = wrapLabel(item.label);
    const h = nodeBoxHeight(lines);
    const depth = depths.get(item.id) ?? 0;
    rowHeight.set(depth, Math.max(rowHeight.get(depth) ?? 0, h));
  }
  const rowTop = new Map<number, number>();
  let top = margin;
  for (let depth = 0; depth <= maxDepth; depth++) {
    rowTop.set(depth, top);
    top += (rowHeight.get(depth) ?? 0) + gapY;
  }
  const maxSlots = nextSlot;
  const width = margin * 2 + maxSlots * boxWidth + Math.max(0, maxSlots - 1) * gapX;
  for (const item of block.nodes) {
    const depth = depths.get(item.id) ?? 0;
    const slot = positions.get(item.id)!;
    const lines = wrapLabel(item.label);
    const h = nodeBoxHeight(lines);
    laid.push({
      id: item.id,
      x: margin + slot * (boxWidth + gapX),
      y: (rowTop.get(depth) ?? margin) + ((rowHeight.get(depth) ?? h) - h) / 2,
      w: boxWidth,
      h,
      lines,
    });
  }
  const box = new Map(laid.map((item) => [item.id, item]));
  const edges: LaidOutEdge[] = [];
  for (const item of block.nodes) {
    if (!item.parent) continue;
    const from = box.get(item.parent);
    const to = box.get(item.id);
    if (!from || !to) continue;
    const x1 = from.x + from.w / 2,
      y1 = from.y + from.h,
      x2 = to.x + to.w / 2,
      y2 = to.y;
    const mid = (y1 + y2) / 2;
    edges.push({
      from: item.parent,
      to: item.id,
      d: `M${x1} ${y1} C${x1} ${mid} ${x2} ${mid} ${x2} ${y2}`,
      lx: (x1 + x2) / 2,
      ly: mid,
    });
  }
  const height = Math.max(top - gapY + margin, margin * 2 + 60);
  return { width, height, nodes: laid, edges };
}

function findBackEdges(block: WorkflowBlock) {
  const adjacency = new Map<string, WorkflowEdge[]>();
  for (const edge of block.edges) {
    const list = adjacency.get(edge.from) ?? [];
    list.push(edge);
    adjacency.set(edge.from, list);
  }
  const state = new Map<string, 0 | 1 | 2>();
  const back = new Set<WorkflowEdge>();
  const visit = (id: string) => {
    state.set(id, 1);
    for (const edge of adjacency.get(id) ?? []) {
      const next = state.get(edge.to) ?? 0;
      if (next === 1) back.add(edge);
      else if (next === 0) visit(edge.to);
    }
    state.set(id, 2);
  };
  for (const item of block.nodes) if ((state.get(item.id) ?? 0) === 0) visit(item.id);
  return back;
}

export function layoutWorkflow(block: WorkflowBlock): VisualLayout {
  const byId = new Map(block.nodes.map((item) => [item.id, item]));
  const backEdges = findBackEdges(block);
  const forward = block.edges.filter((edge) => !backEdges.has(edge));
  const layers = new Map<string, number>(block.nodes.map((item) => [item.id, 0]));
  // 去掉回边后按拓扑推进层号；遍历有 visited 上限，异常输入也不会死循环。
  for (let pass = 0; pass < block.nodes.length; pass++) {
    let changed = false;
    for (const edge of forward) {
      if (!byId.has(edge.from) || !byId.has(edge.to)) continue;
      const next = (layers.get(edge.from) ?? 0) + 1;
      if (next > (layers.get(edge.to) ?? 0)) {
        layers.set(edge.to, next);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const grouped = new Map<number, string[]>();
  for (const item of block.nodes) {
    const layer = layers.get(item.id) ?? 0;
    const list = grouped.get(layer) ?? [];
    list.push(item.id);
    grouped.set(layer, list);
  }
  const layerKeys = [...grouped.keys()].sort((a, b) => a - b);
  const layerOf = new Map(layerKeys.map((layer, index) => [layer, index]));
  const nodeSize = new Map(
    block.nodes.map((item) => {
      const lines = wrapLabel(item.label);
      return [item.id, { lines, h: nodeBoxHeight(lines) }] as const;
    })
  );
  const rowTop = new Map<number, number>();
  let top = margin;
  for (const layer of layerKeys) {
    rowTop.set(layer, top);
    const ids = grouped.get(layer) ?? [];
    let span = 0;
    ids.forEach((id, i) => {
      span += (nodeSize.get(id)?.h ?? 44) + (i ? 22 : 0);
    });
    top += span + gapY;
  }
  const width = margin * 2 + layerKeys.length * boxWidth + (layerKeys.length - 1) * gapX;
  const laid: LaidOutNode[] = [];
  for (const item of block.nodes) {
    const layer = layers.get(item.id) ?? 0;
    const column = layerOf.get(layer) ?? 0;
    const group = grouped.get(layer) ?? [];
    let y = rowTop.get(layer) ?? margin;
    const indexInGroup = group.indexOf(item.id);
    for (let i = 0; i < indexInGroup; i++) y += (nodeSize.get(group[i])?.h ?? 44) + 22;
    const size = nodeSize.get(item.id) ?? { lines: [item.label], h: 44 };
    laid.push({
      id: item.id,
      x: margin + column * (boxWidth + gapX),
      y,
      w: boxWidth,
      h: size.h,
      lines: size.lines,
    });
  }
  const box = new Map(laid.map((item) => [item.id, item]));
  const edges: LaidOutEdge[] = [];
  for (const edge of block.edges) {
    const from = box.get(edge.from);
    const to = box.get(edge.to);
    if (!from || !to) continue;
    const back = backEdges.has(edge);
    if (!back) {
      const x1 = from.x + from.w,
        y1 = from.y + from.h / 2,
        x2 = to.x,
        y2 = to.y + to.h / 2;
      const bend = x2 - x1 > 120 ? 0 : 36;
      const midX = x1 + (x2 - x1) / 2;
      const d =
        x2 >= x1
          ? `M${x1} ${y1} C${midX} ${y1} ${midX + bend} ${y2} ${x2} ${y2}`
          : `M${x1} ${y1} C${x1 + 70} ${y1} ${x2 - 70} ${y2} ${x2} ${y2}`;
      edges.push({
        from: edge.from,
        to: edge.to,
        ...(edge.label ? { label: edge.label } : {}),
        d,
        lx: x2 >= x1 ? midX : (x1 + x2) / 2,
        ly: (y1 + y2) / 2 - 8,
      });
    } else {
      const x1 = from.x + from.w / 2,
        y1 = from.y + from.h,
        x2 = to.x + to.w / 2,
        y2 = to.y + to.h;
      const dip = Math.max(46, Math.abs(y2 - y1) * 0.15 + 28);
      const midY = Math.max(y1, y2) + dip;
      edges.push({
        from: edge.from,
        to: edge.to,
        ...(edge.label ? { label: edge.label } : {}),
        d: `M${x1} ${y1} C${x1} ${midY} ${x2} ${midY} ${x2} ${y2}`,
        lx: (x1 + x2) / 2,
        ly: midY,
        back: true,
      });
    }
  }
  const height = Math.max(
    top - gapY + margin,
    margin * 2 + 80,
    ...edges.map((edge) => (edge.back ? edge.ly + 48 : edge.ly + 24))
  );
  return { width, height, nodes: laid, edges };
}

export function treeRelations(block: TreeBlock, id: string) {
  const current = block.nodes.find((item) => item.id === id);
  if (!current) return { parent: undefined, children: [] as { id: string; label: string }[] };
  const parent = current.parent ? block.nodes.find((item) => item.id === current.parent) : undefined;
  const children = block.nodes.filter((item) => item.parent === id).map(({ id: childId, label }) => ({ id: childId, label }));
  return { parent: parent ? { id: parent.id, label: parent.label } : undefined, children };
}

export function directRelations(block: WorkflowBlock, id: string) {
  const label = (nodeId: string) => block.nodes.find((item) => item.id === nodeId)?.label ?? nodeId;
  const incoming = block.edges.filter((edge) => edge.to === id).map((edge) => ({ id: edge.from, label: label(edge.from), edge: edge.label }));
  const outgoing = block.edges.filter((edge) => edge.from === id).map((edge) => ({ id: edge.to, label: label(edge.to), edge: edge.label }));
  return { incoming, outgoing };
}

// 按声明顺序返回一条确定的有向路径；遍历使用 visited 集合，允许重试环但不会无限展开。
export function findDirectedPath(block: WorkflowBlock, from: string, to: string) {
  if (from === to) return undefined;
  const adjacency = new Map<string, WorkflowEdge[]>();
  for (const edge of block.edges) {
    const list = adjacency.get(edge.from) ?? [];
    list.push(edge);
    adjacency.set(edge.from, list);
  }
  const previous = new Map<string, string>();
  const queue = [from];
  const visited = new Set([from]);
  while (queue.length) {
    const current = queue.shift()!;
    for (const edge of adjacency.get(current) ?? []) {
      if (visited.has(edge.to)) continue;
      visited.add(edge.to);
      previous.set(edge.to, current);
      if (edge.to === to) {
        const path = [to];
        let cursor = to;
        while (cursor !== from) {
          const parent = previous.get(cursor);
          if (!parent) return undefined;
          path.unshift(parent);
          cursor = parent;
        }
        return { path, multiple: moreThanOnePath(block, from, to) };
      }
      queue.push(edge.to);
    }
  }
}

function moreThanOnePath(block: WorkflowBlock, from: string, to: string) {
  const adjacency = new Map<string, string[]>();
  for (const edge of block.edges) {
    const list = adjacency.get(edge.from) ?? [];
    list.push(edge.to);
    adjacency.set(edge.from, list);
  }
  let count = 0;
  const visited = new Set<string>([from]);
  const walk = (id: string) => {
    if (count > 1) return;
    if (id === to) {
      count++;
      return;
    }
    for (const next of adjacency.get(id) ?? []) {
      if (visited.has(next)) continue;
      visited.add(next);
      walk(next);
      visited.delete(next);
    }
  };
  walk(from);
  return count > 1;
}

export function stepLabel(block: WorkflowBlock, step: WorkflowStep) {
  const label = (id: string) => block.nodes.find((item) => item.id === id)?.label ?? id;
  return step.target.type === 'node'
    ? label(step.target.id)
    : step.target.nodes.map(label).join(' → ');
}

export function targetNodeIds(target: StepTarget) {
  return target.type === 'node' ? [target.id] : target.nodes;
}
