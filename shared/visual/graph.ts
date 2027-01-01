import type { Presentation, WorkflowEdge, WorkflowStep } from './content.ts';

export type TreeBlock = Extract<Presentation, { type: 'tree' }>;
export type WorkflowBlock = Extract<Presentation, { type: 'workflow' }>;
export type GraphBlock = TreeBlock | WorkflowBlock;
export type LaidOutNode = { id: string; x: number; y: number; w: number; h: number; lines: string[] };
export type LaidOutEdge = WorkflowEdge & { d: string; lx: number; ly: number; back?: boolean };
export type VisualLayout = { width: number; height: number; nodes: LaidOutNode[]; edges: LaidOutEdge[] };

const margin = 28;
const gap = 32;

function units(char: string) {
  return /[\x20-\x7e]/.test(char) ? 1 : 2;
}

function textWidth(text: string) {
  return Array.from(text).reduce((width, char) => width + units(char), 0);
}

function wrapLabel(text: string) {
  const lines: string[] = [];
  let line = '';
  let width = 0;
  for (const char of text) {
    if (width + units(char) > 20 || char === '\n') {
      if (line) lines.push(line.trimEnd());
      line = '';
      width = 0;
    }
    if (!line && /\s/.test(char)) continue;
    line += char;
    width += units(char);
  }
  if (line) lines.push(line.trimEnd());
  return lines;
}

// 只接收通过 presentation 校验的图；三种渲染出口共用节点尺寸、换行与连线位置。
function boxes(block: GraphBlock) {
  const result = new Map<string, LaidOutNode>();
  for (const item of block.nodes) {
    const lines = wrapLabel(item.label);
    const w = Math.max(168, 24 + 6 * textWidth(item.role ?? ''));
    const h = (item.role ? 32 : 20) + lines.length * 18;
    result.set(item.id, { id: item.id, w, h, lines, x: 0, y: 0 });
  }
  return result;
}

export function treeChildren(block: TreeBlock) {
  const children = new Map<string, string[]>();
  for (const { id, parent } of block.nodes) {
    if (!parent) continue;
    const list = children.get(parent) ?? [];
    list.push(id);
    children.set(parent, list);
  }
  return children;
}

function layoutTree(block: TreeBlock): VisualLayout {
  const children = treeChildren(block);
  const nodes = boxes(block);
  const rows: LaidOutNode[][] = [];
  // 父节点可能比叶节点宽。按整棵树的最大节点宽度留出列距，避免边缘裁切。
  const columnWidth = Math.max(...Array.from(nodes.values(), (node) => node.w));
  let left = margin;
  function place(id: string, depth: number): number {
    const node = nodes.get(id)!;
    (rows[depth] ??= []).push(node);
    const kids = children.get(id);
    let center: number;
    if (kids) {
      const centers = kids.map((child) => place(child, depth + 1));
      center = (centers[0] + centers[centers.length - 1]) / 2;
    } else {
      center = left + columnWidth / 2;
      left += columnWidth + gap;
    }
    node.x = center - node.w / 2;
    return center;
  }
  place(block.nodes.find((item) => !item.parent)!.id, 0);
  let top = margin;
  for (const row of rows) {
    const height = Math.max(...row.map((node) => node.h));
    for (const node of row) node.y = top + (height - node.h) / 2;
    top += height + 2 * gap;
  }
  const edges: LaidOutEdge[] = [];
  for (const { id, parent } of block.nodes) {
    if (!parent) continue;
    const from = nodes.get(parent)!;
    const to = nodes.get(id)!;
    const x1 = from.x + from.w / 2;
    const x2 = to.x + to.w / 2;
    const y1 = from.y + from.h;
    const mid = (y1 + to.y) / 2;
    edges.push({
      from: parent,
      to: id,
      d: `M${x1} ${y1} C${x1} ${mid} ${x2} ${mid} ${x2} ${to.y}`,
      lx: (x1 + x2) / 2,
      ly: mid,
    });
  }
  return { width: left - gap + margin, height: top - 2 * gap + margin, nodes: [...nodes.values()], edges };
}

function outgoingEdges(block: WorkflowBlock) {
  const outgoing = new Map<string, WorkflowEdge[]>();
  for (const edge of block.edges) {
    const list = outgoing.get(edge.from) ?? [];
    list.push(edge);
    outgoing.set(edge.from, list);
  }
  return outgoing;
}

// 忽略指向当前递归栈的回边，按逆后序一次推进层号。优先从入口出发，不依赖节点的书写顺序。
function workflowLayers(block: WorkflowBlock) {
  const outgoing = outgoingEdges(block);
  const targets = new Set(block.edges.map((edge) => edge.to));
  const active = new Set<string>();
  const back = new Set<WorkflowEdge>();
  const order: string[] = [];
  const layer = new Map<string, number>();
  function visit(id: string) {
    if (layer.has(id)) return;
    layer.set(id, 0);
    active.add(id);
    for (const edge of outgoing.get(id) ?? []) {
      if (active.has(edge.to)) back.add(edge);
      else visit(edge.to);
    }
    active.delete(id);
    order.push(id);
  }
  for (const { id } of block.nodes) if (!targets.has(id)) visit(id);
  for (const { id } of block.nodes) visit(id);
  for (const id of order.reverse()) {
    for (const edge of outgoing.get(id) ?? []) {
      if (!back.has(edge)) layer.set(edge.to, Math.max(layer.get(edge.to)!, layer.get(id)! + 1));
    }
  }
  return layer;
}

function layoutWorkflow(block: WorkflowBlock): VisualLayout {
  const nodes = boxes(block);
  const layers = workflowLayers(block);
  const columns: LaidOutNode[][] = [];
  for (const node of nodes.values()) (columns[layers.get(node.id)!] ??= []).push(node);
  const heights = columns.map((column) => column.reduce((sum, node) => sum + gap + node.h, -gap));
  const height = Math.max(...heights);
  const spacing = columns.map(() => 64);
  // 同向并行边共用一根箭头，按原顺序保留全部条件。
  const links = new Map<string, WorkflowEdge>();
  for (const edge of block.edges) {
    const key = `${edge.from}:${edge.to}`;
    const previous = links.get(key);
    const label = [previous?.label, edge.label].filter(Boolean).join(' / ');
    links.set(key, { ...edge, label });
  }
  let tracks = 0;
  for (const { from, to, label } of links.values()) {
    const column = layers.get(from)!;
    if (layers.get(to) === column + 1) {
      spacing[column] = Math.max(spacing[column], 40 + 7 * textWidth(label ?? ''));
    } else tracks++;
  }
  const top = margin + tracks * gap;
  let left = margin;
  columns.forEach((column, i) => {
    const width = Math.max(...column.map((node) => node.w));
    let y = top + (height - heights[i]) / 2;
    for (const node of column) {
      node.x = left;
      node.w = width;
      node.y = y;
      y += node.h + gap;
    }
    left += width + spacing[i];
  });
  let width = left - spacing[spacing.length - 1] + margin;
  let rail = top;
  const edges: LaidOutEdge[] = [];
  for (const { from, to, label = '' } of links.values()) {
    const a = nodes.get(from)!;
    const b = nodes.get(to)!;
    const x1 = a.x + a.w;
    const y1 = a.y + a.h / 2;
    const y2 = b.y + b.h / 2;
    if (layers.get(to) === layers.get(from)! + 1) {
      const mid = (x1 + b.x) / 2;
      edges.push({
        from, to, label, lx: mid, ly: (y1 + y2) / 2 - 7,
        d: `M${x1} ${y1} C${mid} ${y1} ${mid} ${y2} ${b.x} ${y2}`,
      });
    } else {
      // 跨层、回边和自环走节点框外的独立通道，避免穿过中间节点。
      rail -= gap;
      const half = textWidth(label) * 3.5;
      const lx = Math.max(margin + half, (x1 + b.x) / 2);
      width = Math.max(width, lx + half + margin);
      edges.push({
        from, to, label, back: b.x <= a.x, lx, ly: rail - 6,
        d: `M${x1} ${y1} h16 V${rail} H${b.x - 16} V${y2} H${b.x}`,
      });
    }
  }
  return { width, height: top + height + margin, nodes: [...nodes.values()], edges };
}

export function layoutGraph(block: GraphBlock) {
  return block.type === 'tree' ? layoutTree(block) : layoutWorkflow(block);
}

export function relatedStep(steps: WorkflowStep[], id: string) {
  const direct = steps.findIndex(({ target }) => target.type === 'node' && target.id === id);
  return direct >= 0 ? direct : steps.findIndex(({ target }) => target.type === 'path' && target.nodes.includes(id));
}

export function stepLabel(block: WorkflowBlock, step: WorkflowStep) {
  const label = (id: string) => block.nodes.find((item) => item.id === id)!.label;
  return step.target.type === 'node' ? label(step.target.id) : step.target.nodes.map(label).join(' → ');
}

export type Route = { path: string[]; multiple: boolean };

// 按声明顺序选最短路径。移除路径上任意一段后仍可到达终点，才存在另一条节点路径。
export function workflowRoutes(block: WorkflowBlock) {
  const outgoing = outgoingEdges(block);
  function search(start: string, skipFrom?: string, skipTo?: string) {
    const paths = new Map([[start, [start]]]);
    for (const [from, path] of paths) {
      for (const { to } of outgoing.get(from) ?? []) {
        if (paths.has(to) || (from === skipFrom && to === skipTo)) continue;
        paths.set(to, [...path, to]);
      }
    }
    paths.delete(start);
    return paths;
  }
  return (start: string) => {
    const routes = new Map<string, Route>();
    const alternatives = new Map<string, Map<string, string[]>>();
    for (const [end, path] of search(start)) {
      const multiple = path.some((to, i) => {
        if (i === 0) return false;
        if (!alternatives.has(to)) alternatives.set(to, search(start, path[i - 1], to));
        return alternatives.get(to)!.has(end);
      });
      routes.set(end, { path, multiple });
    }
    return routes;
  };
}
