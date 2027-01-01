import type { PageSpec, StoryNode } from './page.ts';
import { walkNodes } from './nodes.ts';
import type { ValidationIssue } from './validate.ts';

function isConclusion(page: PageSpec, node: StoryNode) {
  if (node.type !== 'text' || node.variant !== 'lead') return false;
  const item = page.content.find((entry) => entry.id === node.content);
  const source = item?.kind === 'text' ? item : node;
  const text = source.text?.trim();
  if (!text || text === page.title.trim() || text === page.scenes[0].name.trim()) return false;
  return source.role === 'claim' || source.role === 'inference' || source.role === 'paraphrase';
}

// 讲解模式的结构约束：首屏先给能独立阅读的结论；有完整资源时至少引用一处受控资源展示。
// 这里只检查结构，不替代事实核对或视觉验收。
export function explainerIssues(
  page: PageSpec,
  options: { hasVisualMaterials: boolean }
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const first = page.scenes[0];
  if (!first) return issues;
  let conclusion = false;
  let hasVisual = false;
  for (const scene of page.scenes) {
    const hidden = new Set<StoryNode>();
    walkNodes(scene.layout, ({ node, parent }) => {
      if (node.type === 'visual') hasVisual = true;
      if (scene !== first || conclusion) return;
      if (parent && (hidden.has(parent) || (parent.type === 'details' && !parent.open))) {
        hidden.add(node);
        return;
      }
      conclusion = isConclusion(page, node);
    });
  }
  if (!conclusion) {
    issues.push({
      code: 'EXPLAINER_OPENING',
      message: `场景「${first.name}」需要在标题之外用可见导语给出结论与适用条件`,
      sceneId: first.id,
    });
  }
  if (options.hasVisualMaterials && !hasVisual) {
    issues.push({
      code: 'EXPLAINER_VISUAL',
      message: '材料里有完整可用的图表或表格，讲解页至少需要展示其中一项',
      sceneId: first.id,
    });
  }
  return issues;
}
