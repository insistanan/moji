import type { ApprovalKind, Settings } from '../settings/channels.ts';

export type ToolKind = ApprovalKind | 'export';
export type ToolAccess = Partial<Record<ApprovalKind, boolean>>;

export function toolKind(name: string): ToolKind {
  if (name === 'web_search' || name === 'web_read') return 'search';
  if (name === 'image_generate' || name === 'image_edit') return 'image';
  if (name === 'export_html') return 'export';
  throw new Error(`未知工具：${name}`);
}
export function isApprovalKind(kind: ToolKind): kind is ApprovalKind {
  return kind === 'search' || kind === 'image';
}

export function needsSetup(tool: string, settings: Settings): ApprovalKind | undefined {
  if (tool === 'web_search' && !settings.searchId) return 'search';
  if (tool === 'web_read' && !settings.readId) return 'search';
  if (tool.startsWith('image_') && !settings.image) return 'image';
}
