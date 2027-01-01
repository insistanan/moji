import type { ApprovedBrief } from './protocol.ts';
import { resourceFromMarkdown, type VisualResource } from '../visual/resource.ts';

export function resourcesOfMaterials(materials: { ref: string; text?: string }[]) {
  const resources = new Map<string, VisualResource>();
  for (const item of materials) {
    if (!item.text) continue;
    const resource = resourceFromMarkdown(item.text);
    if (resource) resources.set(item.ref, resource);
  }
  return resources;
}

export function resourcesOfBrief(brief: ApprovedBrief) {
  return resourcesOfMaterials(brief.points.flatMap((point) => point.materials));
}
