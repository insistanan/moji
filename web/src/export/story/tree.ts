import type { StoryNode } from '@shared/export/page.ts';

// 把树形 StoryNode 展平为带完整路径 id 的节点表：每个节点有稳定的 nodeId 与作用域内定位键。
// 渲染器与运行时都只操作 id、样式和属性，不拼接任何 HTML 字符串。

export type FlatNode = {
  node: StoryNode;
  /** 全局唯一 id：优先使用节点自带 id，否则由路径生成。 */
  id: string;
  /** 节点自身或最近祖先的显式 id（交互绑定目标由此匹配）。 */
  anchor: string;
  path: string;
  sceneId: string;
  parent?: string;
  depth: number;
  index: number;
  count: number;
  role?: string;
};

export function nodeIdOf(node: StoryNode): string | undefined {
  return (node as { id?: string }).id;
}

export function flattenScene(sceneId: string, root: StoryNode) {
  const nodes = new Map<string, FlatNode>();
  const order: FlatNode[] = [];
  let auto = 0;
  function visit(node: StoryNode, path: string, anchor: string, parent: string | undefined, depth: number, index: number, count: number) {
    const explicit = nodeIdOf(node);
    const id = explicit ?? `n${++auto}`;
    const nextAnchor = explicit ?? anchor;
    const entry: FlatNode = { node, id, anchor: nextAnchor, path, sceneId, parent, depth, index, count, role: (node as { variant?: string }).variant };
    if (nodes.has(id)) throw new Error(`节点 id 重复：${id}`);
    nodes.set(id, entry);
    order.push(entry);
    const children: { node: StoryNode; key: string }[] = [];
    switch (node.type) {
      case 'grid':
      case 'stack':
      case 'rail':
        node.items.forEach((child, i) => children.push({ node: child, key: String(i) }));
        break;
      case 'split':
        children.push({ node: node.first, key: 'first' }, { node: node.second, key: 'second' });
        break;
      case 'layers':
        node.items.forEach((item, i) => children.push({ node: item.node, key: String(i) }));
        break;
      case 'sticky':
        children.push({ node: node.visual, key: 'visual' });
        node.steps.forEach((step, i) => children.push({ node: step, key: `step${i}` }));
        break;
      case 'details':
        children.push({ node: node.content, key: 'content' });
        break;
      default:
        break;
    }
    children.forEach((child, i) => visit(child.node, `${path}.${child.key}`, nextAnchor, id, depth + 1, i, children.length));
    if (automaticIdUsed(node) && nodeIdOf(node)) {
      throw new Error(`节点 id 不能是自动编号 ${id}`);
    }
  }
  visit(root, sceneId, '', undefined, 0, 0, 1);
  return { nodes, order };
}

function automaticIdUsed(node: StoryNode) {
  return !!nodeIdOf(node) && /^n\d+$/.test(nodeIdOf(node)!);
}

export function allTextOf(node: StoryNode): string {
  const out: string[] = [];
  const visit = (item: StoryNode) => {
    switch (item.type) {
      case 'text':
        if (item.text) out.push(item.text);
        break;
      case 'badge':
        out.push(item.text);
        break;
      case 'list':
        out.push(...item.items.map((entry) => entry.text));
        break;
      case 'details':
        out.push(item.summary);
        visit(item.content);
        break;
      case 'grid':
      case 'stack':
      case 'rail':
        item.items.forEach(visit);
        break;
      case 'split':
        visit(item.first);
        visit(item.second);
        break;
      case 'layers':
        item.items.forEach((entry) => visit(entry.node));
        break;
      case 'sticky':
        visit(item.visual);
        item.steps.forEach(visit);
        break;
      default:
        break;
    }
  };
  visit(node);
  return out.join(' ');
}
