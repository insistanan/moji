/**
 * 元工具的编目与权限预设。
 *
 * 常驻元工具（catalog_* / task_* / switch_mode / skill_import）在编目里的位置和只读属性是统一约定：
 * 直出（direct）、治理分类、只读工具可并发且免审批。集中在这里，避免九处定义各写一遍后逐渐漂移。
 */
import type { ToolCatalogMeta } from '#agent/protocol/types.ts';

/** 常驻元工具的编目位置：直出给模型，归入治理分类。 */
export const META_CATALOG: ToolCatalogMeta = { visibility: 'direct', category: 'governance' };

/** 只读元工具预设：无副作用、可同批并发、无需审批。 */
export const READ_ONLY_META = { readOnly: true, concurrencySafe: true, requiresApproval: false } as const;
