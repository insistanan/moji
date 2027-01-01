import { z } from 'zod';

// 材料是否适合转成图形：服务端用于选卡与选材提示，界面只展示标签。
export const visualClueSchema = z.enum(['data', 'timeline', 'compare', 'structure', 'steps', 'matrix']);
export type VisualClue = z.infer<typeof visualClueSchema>;

export const visualClueLabels: Record<VisualClue, string> = {
  data: '数据图表',
  timeline: '时间线',
  compare: '对比图',
  structure: '结构图',
  steps: '步骤流程',
  matrix: '比较矩阵',
};

const order: VisualClue[] = ['data', 'timeline', 'steps', 'matrix', 'compare', 'structure'];

const patterns: Record<VisualClue, RegExp> = {
  data: /(?:\d[\d.,]*\s*(?:%|％|元|亿|万|人|次|个|年|月|日|周|天|小时|分钟|秒|毫秒|ms|[KMGT]?B|km|kg|倍|分|点|条|台|层|步|版))|\|[^|\n]+\|[^|\n]*\||(?:占比|比例|增长|下降|提升|降低|平均|合计|总计|统计|数据|指标|成本|效率|耗时|转化率|评分|金额|收入|利润|容量|速度|延迟|吞吐|样本)/i,
  timeline: /(?:首先|其次|然后|接着|最后|第一步|第二步|阶段|先后|随后|之前|之后|演进|时间线|里程碑)|(?:\d{4}\s*年|\d{1,2}\s*月|\d{1,2}\s*日|\d{4}[-/]\d{1,2}|\bQ[1-4]\b|\d{1,2}:\d{2})|\b(?:timeline|milestones?|steps?|phases?)\b/i,
  steps: /(?:第一步|第二步|第三步|步骤|流程|环节|提交|检查|判断|如果.*则|否则|成功|失败|重试|回退)/i,
  matrix: /(?:方案|候选|选项).*(?:维度|指标|条件|价格|耗时)|(?:对比矩阵|比较矩阵|取舍矩阵)/i,
  compare: /(?:\bvs\.?\b|versus|对比|相比|比较|优于|不如|而不是|取舍|差异|区别|优缺点|利弊|前者|后者)/i,
  structure: /(?:结构|组成|分为|分类|层级|模块|组件|依赖|调用|接口|架构|节点|链路|流程|步骤|输入端|输出端|上下游|数据流|控制流|知识树|大纲)/i,
};

export function detectVisualClues(text: string): VisualClue[] {
  const clean = text.trim();
  if (!clean) return [];
  return order.filter((clue) => patterns[clue].test(clean));
}

export function mergeVisualClues(lists: (readonly VisualClue[] | undefined)[]): VisualClue[] {
  const found = new Set<VisualClue>();
  for (const list of lists) for (const clue of list ?? []) found.add(clue);
  return order.filter((clue) => found.has(clue));
}
