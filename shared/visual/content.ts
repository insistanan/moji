import { z } from 'zod';
import { formatNumber, parseValue } from './table.ts';

// 对话阅读与作品共用的有类型可视化表达。这里只描述内容；视图、实例焦点和来源编号另由调用方管理。
export const visualLimits = {
  nodes: 24,
  edges: 40,
  steps: 12,
  facts: 12,
  treeDepth: 8,
  label: 60,
  note: 240,
} as const;

const label = z.string().trim().min(1).max(80);
const value = z.string().trim().min(1).max(240);
const detail = z.string().trim().min(1).max(400);
const nodeId = z.string().regex(/^[a-z][a-z0-9_-]{0,23}$/, '节点 ID 需以小写字母开头，只含小写字母、数字、短横线或下划线');
const stepSchema = z.object({ label, title: value, text: z.string().max(800) });
const color = z.object({ label, value: z.string().regex(/^#[a-f0-9]{6}$/i) });
const bar = z.object({ label, value: z.number().nonnegative() });
const choice = z.object({ title: label, text: value, points: z.array(value).min(1).max(6) });
const node = z.strictObject({
  id: nodeId,
  label: z.string().trim().min(1).max(visualLimits.label),
  note: z.string().trim().min(1).max(visualLimits.note).optional(),
  role: z.string().trim().min(1).max(24).optional(),
});
const treeNode = node.extend({ parent: nodeId.optional() });
const edge = z.strictObject({ from: nodeId, to: nodeId, label: z.string().trim().min(1).max(40).optional() });
const target = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('node'), id: nodeId }),
  z.strictObject({ type: z.literal('path'), nodes: z.array(nodeId).min(2).max(visualLimits.steps) }),
]);
const stepTarget = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,15}$/).optional(),
  title: z.string().trim().min(1).max(80),
  text: z.string().trim().max(400),
  target,
});
const metric = z.object({
  label,
  value,
  limit: z.number().finite().optional(),
  unit: z.string().trim().min(1).max(15).optional(),
  direction: z.enum(['atLeast', 'atMost']).optional(),
  note: z.string().trim().min(1).max(160).optional(),
});
const fact = z.strictObject({
  kind: z.enum(['fact', 'exception', 'next']),
  label: z.string().trim().min(1).max(40).optional(),
  text: detail,
});

export const presentation = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('timeline'), items: z.array(stepSchema).min(1).max(8) }),
    z.object({ type: z.literal('palette'), items: z.array(color).min(1).max(8) }),
    z.object({ type: z.literal('metrics'), items: z.array(metric).min(1).max(8) }),
    z.object({ type: z.literal('bars'), title: label, unit: z.string().max(15), items: z.array(bar).min(1).max(10) }),
    z.object({ type: z.literal('comparison'), items: z.array(choice).min(2).max(3) }),
    z.object({ type: z.literal('checklist'), title: label, items: z.array(value).min(1).max(16) }),
    z.strictObject({
      type: z.literal('tree'),
      title: label.optional(),
      nodes: z.array(treeNode).min(1).max(visualLimits.nodes),
    }),
    z.strictObject({
      type: z.literal('workflow'),
      title: label.optional(),
      nodes: z.array(node).min(1).max(visualLimits.nodes),
      edges: z.array(edge).min(1).max(visualLimits.edges),
      steps: z.array(stepTarget).max(visualLimits.steps).optional(),
    }),
    z.strictObject({
      type: z.literal('facts'),
      title: label.optional(),
      items: z.array(fact).min(1).max(visualLimits.facts),
    }),
  ])
  .superRefine((block, ctx) => {
    const issue = (message: string, path: (string | number)[] = []) =>
      ctx.addIssue({ code: 'custom', message, path });
    if (block.type === 'tree') {
      const byId = new Map(block.nodes.map((item) => [item.id, item]));
      if (byId.size !== block.nodes.length) issue('知识树的节点 ID 不能重复');
      const roots = block.nodes.filter((item) => !item.parent);
      if (roots.length !== 1) issue('知识树需要且只能有一个根节点');
      for (const item of block.nodes) {
        if (item.parent && (!byId.has(item.parent) || item.parent === item.id)) issue(`节点「${item.label}」的父节点不存在或指向自身`);
      }
      const visiting = new Set<string>();
      const depths = new Map<string, number>();
      const depth = (id: string): number => {
        const cached = depths.get(id);
        if (cached !== undefined) return cached;
        if (visiting.has(id)) {
          issue('知识树不能有环');
          return 1;
        }
        visiting.add(id);
        const parent = byId.get(id)?.parent;
        const next = parent && byId.has(parent) ? depth(parent) + 1 : 1;
        visiting.delete(id);
        depths.set(id, next);
        return next;
      };
      const deepest = Math.max(0, ...block.nodes.map((item) => depth(item.id)));
      if (deepest > visualLimits.treeDepth) issue(`知识树最多 ${visualLimits.treeDepth} 层`);
      const reached = new Set<string>();
      const children = new Map<string, string[]>();
      for (const item of block.nodes) {
        if (item.parent && byId.has(item.parent) && item.parent !== item.id) {
          const list = children.get(item.parent) ?? [];
          list.push(item.id);
          children.set(item.parent, list);
        }
      }
      const walk = (id: string) => {
        if (reached.has(id)) return;
        reached.add(id);
        for (const child of children.get(id) ?? []) walk(child);
      };
      if (roots[0]) walk(roots[0].id);
      if (block.nodes.some((item) => !depths.has(item.id)) || reached.size !== block.nodes.length) {
        issue('知识树需要连成一个整体');
      }
    }
    if (block.type === 'workflow') {
      const ids = new Set(block.nodes.map((item) => item.id));
      if (ids.size !== block.nodes.length) issue('流程节点 ID 不能重复');
      const pairs = new Set<string>();
      for (const item of block.edges) {
        if (!ids.has(item.from) || !ids.has(item.to)) issue(`连线 ${item.from} → ${item.to} 指向不存在的节点`);
        const key = `${item.from}\u0001${item.to}\u0001${item.label ?? ''}`;
        if (pairs.has(key)) issue(`连线 ${item.from} → ${item.to} 重复`);
        pairs.add(key);
      }
      const directed = new Set(block.edges.map((item) => `${item.from}\u0001${item.to}`));
      const stepIds = new Set<string>();
      for (const step of block.steps ?? []) {
        if (step.id) {
          if (stepIds.has(step.id)) issue(`步骤 ID ${step.id} 重复`);
          stepIds.add(step.id);
        }
        if (step.target.type === 'node') {
          if (!ids.has(step.target.id)) issue(`步骤「${step.title}」指向不存在的节点 ${step.target.id}`);
        } else {
          const path = step.target.nodes;
          if (new Set(path).size !== path.length) issue(`步骤「${step.title}」的路径重复经过同一节点`);
          for (let i = 1; i < path.length; i++) {
            if (!ids.has(path[i - 1]) || !ids.has(path[i]) || !directed.has(`${path[i - 1]}\u0001${path[i]}`)) {
              issue(`步骤「${step.title}」的路径不连续：${path[i - 1]} → ${path[i]}`);
            }
          }
        }
      }
    }
    if (block.type === 'metrics') {
      for (const item of block.items) {
        const threshold = item.limit !== undefined || item.unit !== undefined || item.direction !== undefined;
        if (!threshold) continue;
        if (item.limit === undefined || item.unit === undefined || item.direction === undefined) {
          issue(`指标「${item.label}」需要同时写明当前值、界限、单位和方向`);
          continue;
        }
        const parsed = parseValue(item.value);
        if (!parsed) {
          issue(`指标「${item.label}」的当前值无法识别`);
          continue;
        }
        if (parsed.unit !== item.unit) issue(`指标「${item.label}」的单位与当前值不一致`);
      }
    }
  });

export type Presentation = z.infer<typeof presentation>;
export type TreeNode = z.infer<typeof treeNode>;
export type WorkflowNode = z.infer<typeof node>;
export type WorkflowEdge = z.infer<typeof edge>;
export type WorkflowStep = z.infer<typeof stepTarget>;
export type StepTarget = z.infer<typeof target>;
export type MetricItem = z.infer<typeof metric>;
export type FactItem = z.infer<typeof fact>;

export const factLabels: Record<FactItem['kind'], string> = { fact: '事实', exception: '例外', next: '下一步' };

// 带界限的指标已经过单位和方向校验。两端按原始数值比较，格式化只用于展示。
export function metricThreshold(item: MetricItem) {
  if (item.limit === undefined) return;
  const current = parseValue(item.value)!.value;
  const lowerBound = item.direction === 'atLeast';
  const met = lowerBound ? current >= item.limit : current <= item.limit;
  return {
    label: `界限：${lowerBound ? '≥' : '≤'} ${formatNumber(item.limit)} ${item.unit}`,
    met,
    status: met ? '达到界限' : '未达界限',
  };
}

export function barRows(block: Extract<Presentation, { type: 'bars' }>) {
  const max = Math.max(...block.items.map((item) => item.value));
  return block.items.map(({ label, value }) => ({
    label,
    text: `${formatNumber(value)} ${block.unit}`.trimEnd(),
    width: `${max ? (value / max) * 100 : 0}%`,
  }));
}
