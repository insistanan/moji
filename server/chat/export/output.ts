import type { PageSpec } from '@shared/export/page.ts';
import type { ApprovedBrief } from '@shared/export/protocol.ts';
import { prunePage, validatePageSpec, verifyQuotes, walkNodes, type ValidationIssue } from '@shared/export/validate.ts';
import { extractDesign } from './design.ts';

export function validateOutput(
  raw: unknown,
  brief: ApprovedBrief,
  context: {
    allowedLinks: Set<string>;
    texts: Map<string, string>;
    images: Map<string, string>;
    relaxCoverage?: boolean;
    requiredPoints?: Set<string>;
  }
): { page?: PageSpec; issues: ValidationIssue[] } {
  const { page: rawPage } = extractDesign(raw);
  const allowedRefs = new Set(brief.points.flatMap((point) => point.materials.map((item) => item.ref)));
  const result = validatePageSpec(rawPage, {
    allowedRefs,
    allowedLinks: context.allowedLinks,
    requiredPoints: brief.points
      .filter((point) => !context.requiredPoints || context.requiredPoints.has(point.id))
      .map((point) => ({ id: point.id, title: point.title })),
    imageRefs: context.images,
    ...(context.relaxCoverage ? { relaxCoverage: true } : {}),
  });
  if (!result.page) return { issues: result.issues };
  const issues = [...result.issues, ...verifyQuotes(result.page, context.texts)];
  if (issues.length) return { issues };
  return { page: prunePage(result.page), issues: [] };
}

export function setOfBrief(brief: ApprovedBrief) {
  const allowedLinks = new Set(brief.publicSources.map((source) => source.ref));
  const texts = new Map<string, string>();
  const images = new Map<string, string>();
  for (const point of brief.points) {
    for (const material of point.materials) {
      if (material.kind === 'text' && material.text) texts.set(material.ref, material.text);
      if (material.kind === 'image' && material.imageId) images.set(material.ref, material.imageId);
    }
  }
  return { allowedLinks, texts, images };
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
