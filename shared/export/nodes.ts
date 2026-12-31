import type { StoryNode } from './page.ts';

export type WalkedNode = { node: StoryNode; depth: number; parent?: StoryNode };

export function walkNodes(root: StoryNode, visit: (entry: WalkedNode) => void, depth = 1, parent?: StoryNode) {
  visit({ node: root, depth, parent });
  const children: StoryNode[] = [];
  switch (root.type) {
    case 'grid':
    case 'stack':
    case 'rail':
      children.push(...root.items);
      break;
    case 'split':
      children.push(root.first, root.second);
      break;
    case 'layers':
      children.push(...root.items.map((item) => item.node));
      break;
    case 'sticky':
      children.push(root.visual, ...root.steps);
      break;
    case 'details':
      children.push(root.content);
      break;
    default:
      break;
  }
  for (const child of children) walkNodes(child, visit, depth + 1, root);
}
