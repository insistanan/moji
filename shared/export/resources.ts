import { modeOf, type ApprovedBrief } from './protocol.ts';
import { resourceFromMarkdown, type VisualResource } from '../visual/resource.ts';

// 同一材料可关联多个要点。按已确认的 ref 建索引，选卡、设计、校验和编译使用相同的解析结果。
export function indexBrief(brief: ApprovedBrief) {
  const allowedRefs = new Set<string>();
  const allowedLinks = new Set(brief.publicSources.map((source) => source.ref));
  const texts = new Map<string, string>();
  const imageRefs = new Map<string, string>();
  const resources = new Map<string, VisualResource>();
  for (const point of brief.points) {
    for (const item of point.materials) {
      if (allowedRefs.has(item.ref)) continue;
      allowedRefs.add(item.ref);
      if (item.kind === 'image' && item.imageId) imageRefs.set(item.ref, item.imageId);
      if (item.kind !== 'text' || !item.text) continue;
      texts.set(item.ref, item.text);
      const resource = resourceFromMarkdown(item.text);
      if (resource) resources.set(item.ref, resource);
    }
  }
  return { brief, mode: modeOf(brief), allowedRefs, allowedLinks, texts, imageRefs, resources };
}

export type BriefIndex = ReturnType<typeof indexBrief>;
