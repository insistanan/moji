import type { ToolVisibility } from '#agent/protocol/types.ts';

/** 内部统一索引条目：Skill / Tool / Mode 三种能力在编目中的统一表示。 */
export interface CatalogEntry {
  kind: 'tool' | 'skill' | 'mode';
  name: string;
  description: string;
  category: string;
  tags: string[];
  triggers: string[];
  antiTriggers: string[];
  mutexGroup?: string;
  conflictsWith: string[];
  conditions?: string;
  priority: number;
  isDefault: boolean;
  diffSummary?: string;
  schemaKeys: string[];
  recommendedTools: string[];
  allowedModes?: string[];
  instructions?: string;
  visibility?: ToolVisibility;
  source?: string;
}
