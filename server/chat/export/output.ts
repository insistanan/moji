import type { PageSpec } from '@shared/export/page.ts';
import type { ApprovedBrief } from '@shared/export/protocol.ts';
import type { BriefIndex } from '@shared/export/resources.ts';
import { prunePage, validatePageSpec, verifyQuotes, walkNodes, type ValidationIssue } from '@shared/export/validate.ts';
import { extractDesign } from './design.ts';

export function validateOutput(
  raw: unknown,
  index: BriefIndex,
  options: { relaxCoverage?: boolean; requiredPoints?: Set<string>; previous?: PageSpec } = {}
): { page?: PageSpec; issues: ValidationIssue[] } {
  const { page } = extractDesign(raw);
  const result = validatePageSpec(page, {
    ...index,
    requiredPoints: index.brief.points
      .filter((point) => !options.requiredPoints || options.requiredPoints.has(point.id))
      .map(({ id, title }) => ({ id, title })),
    relaxCoverage: options.relaxCoverage,
  });
  if (!result.page) return { issues: result.issues };
  const issues = [...result.issues, ...verifyQuotes(result.page, index.texts)];
  // 仅约束新写入的数据，避免修改其他场景时要求旧作品重建原表。
  const previous = new Map(options.previous?.content.map((item) => [item.id, item]));
  for (const item of result.page.content) {
    if (!item.ref || (item.kind !== 'table' && item.kind !== 'stat' && item.kind !== 'mermaid')) continue;
    const resource = index.resources.get(item.ref);
    if (!resource?.views.length || JSON.stringify(previous.get(item.id)) === JSON.stringify(item)) continue;
    issues.push({
      code: 'VISUAL_COPY',
      ref: item.ref,
      message: `材料 ${item.ref} 已有完整图表，请直接引用原图表，不要另写数据或关系。`,
    });
  }
  if (issues.length) return { issues };
  return { page: prunePage(result.page), issues: [] };
}

// 局部重做仅使用当前版本仍在使用的材料。删除场景或换图后不从初始提案补回旧引用。
export function revisionBrief(brief: ApprovedBrief, spec: PageSpec): ApprovedBrief {
  const covered = new Set(spec.coverage.map((entry) => entry.point));
  const refs = new Set(spec.sources ?? []);
  for (const item of spec.content) if (item.ref) refs.add(item.ref);
  for (const asset of spec.assets) refs.add(asset.source);
  for (const scene of spec.scenes) {
    walkNodes(scene.layout, ({ node }) => {
      if (node.type === 'text' && node.ref) refs.add(node.ref);
      if (node.type === 'visual') refs.add(node.ref);
      if (node.type === 'list') for (const item of node.items) if (item.ref) refs.add(item.ref);
      if (node.type === 'sources') for (const ref of node.items ?? []) refs.add(ref);
    });
  }
  const points = brief.points
    .map((point) => ({ ...point, materials: point.materials.filter((item) => refs.has(item.ref)) }))
    .filter((point) => covered.has(point.id) || point.materials.length);
  return {
    ...brief,
    points,
    publicSources: brief.publicSources.filter((link) => refs.has(link.ref)),
    cautions: brief.cautions?.filter((item) => item.refs?.length && item.refs.every((ref) => refs.has(ref))),
    totalChars: points.reduce(
      (n, point) => n + point.materials.reduce((m, item) => m + (item.text?.length ?? 0), 0),
      0
    ),
  };
}
