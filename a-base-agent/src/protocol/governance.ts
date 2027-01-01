/**
 * 编目元数据、技能、模式、子代理公开定义与检索结果。
 */
import type { ModelSelection } from './model-config.ts';

/** 工具暴露分层（吸纳 Codex 设计）：direct 常驻直出；deferred 搜索翻牌后代理调用；hidden 仅宿主或内部/子代理可见。 */
export type ToolVisibility = 'direct' | 'deferred' | 'hidden';

/** 工具或技能在统一编目引擎中的通用元数据（领域无关，不硬编码具体业务）。 */
export interface CatalogMetadata {
  /** 一级领域分类，例如 file-ops / data / workflow。 */
  category?: string;
  /** 多维检索标签。 */
  tags?: string[];
  /** 互斥槽位 ID：同槽位内多选一，检索时确定性收敛最优项。 */
  mutexGroup?: string;
  /** 显式声明与当前项冲突的其他项名称。 */
  conflictsWith?: string[];
  /** 适用前提条件说明。 */
  conditions?: string;
  /** 正向触发词/别名，提升精确召回权重。 */
  triggers?: string[];
  /** 负向排除词：命中当前上下文时大幅扣分，防误召回。 */
  antiTriggers?: string[];
  /** 组内优先级（数值越大越优先）。 */
  priority?: number;
  /** 是否为所属互斥组内的默认首选项。 */
  isDefault?: boolean;
  /** 与同组其他方案的差异一句话摘要。 */
  diffSummary?: string;
}

/** Skill 来源分类，用于权限隔离与审计追踪。 */
export type SkillSource = 'host' | 'local' | 'imported';

/** 技能规程定义：声明式 Markdown 指令 + 通用编目/互斥/关联工具元数据。 */
export interface SkillDefinition extends CatalogMetadata {
  name: string;
  description: string;
  /** 完整规程正文（Markdown），仅在 catalog_load 按需翻牌时注入末尾上下文。 */
  instructions: string;
  /** 激活该技能时顺带推荐/自动加载的延迟工具名称。 */
  recommendedTools?: string[];
  /** 允许使用该技能的模式 ID 列表；省略表示不限制。 */
  allowedModes?: string[];
  /** 技能来源，默认 host。 */
  source?: SkillSource;
}

/** 静态安全审计发现的单个风险项。 */
export interface SkillSecurityFinding {
  code: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  message: string;
  snippet?: string;
}

/** skill_import 的确定性静态安全审计报告。 */
export interface SkillSecurityReport {
  riskLevel: 'safe' | 'low' | 'medium' | 'high' | 'blocked';
  findings: SkillSecurityFinding[];
  summary: string;
}

/** skill_import 的冲突/相似检测项。 */
export interface SkillConflictCandidate {
  kind: 'tool' | 'skill';
  name: string;
  category: string;
  similarity: number;
  relation: 'duplicate_candidate' | 'mutex_candidate' | 'similar' | 'explicit_conflict';
  reason: string;
}

/** skill_import 的完整入库分析报告。 */
export interface SkillImportAnalysis {
  suggestedCategory: string;
  suggestedTags: string[];
  suggestedMutexGroup?: string;
  conflicts: SkillConflictCandidate[];
  security: SkillSecurityReport;
}

/** 持久化在仓库中的已导入 Skill 记录。 */
export interface ImportedSkillRecord {
  library?: {
    enabled: boolean;
    incomplete?: boolean;
    version: string;
    sources: string[];
    files: Record<string, string>;
    manual?: Partial<Pick<SkillDefinition, 'tags' | 'category' | 'description'>>;
    conflicts?: Array<{ source: string; definition: SkillDefinition; files: Record<string, string> }>;
    status?: 'pending' | 'declined' | 'running' | 'failed' | 'done';
    error?: string;
    suggestions?: Array<{ name: string; relation: string; reason: string }>;
  };
  definition: SkillDefinition;
  analysis?: SkillImportAnalysis;
  createdAt: number;
  updatedAt: number;
}

/** 模式工具权限策略：定义该模式下允许或禁止的工具范围。 */
export interface ModeToolPolicy {
  /** 若为 true，仅允许 readOnly === true 的业务工具（与元工具），与是否可并发无关。 */
  readOnlyOnly?: boolean;
  allowTools?: string[];
  denyTools?: string[];
  allowCategories?: string[];
  denyCategories?: string[];
  allowTags?: string[];
  denyTags?: string[];
}

/** 模式级审批覆写策略。 */
export type ModeApprovalPolicy =
  | { mode: 'inherit' }
  | { mode: 'always_ask'; exemptTools?: string[] }
  | { mode: 'auto_allow'; denyTools?: string[]; stillAskTools?: string[] }
  | { mode: 'custom'; resolve: (toolName: string, input: unknown) => boolean | undefined };

/** 模式定义：声明一套独立的行为规约、工具边界、审批策略与可选模型覆盖。 */
export interface ModeDefinition extends CatalogMetadata {
  id: string;
  name: string;
  description: string;
  /** 模式行为规范提示词。 */
  rolePrompt: string;
  toolPolicy?: ModeToolPolicy;
  approvalPolicy?: ModeApprovalPolicy;
  /** 该模式下偏好或限定的 Skill 分类/标签提示。 */
  skillBias?: { categories?: string[]; tags?: string[] };
  /** 切换到该模式时可选覆盖的模型选择。 */
  modelOverride?: ModelSelection;
  /** 切换进入本模式时是否需要人工询问确认；默认 true（总是先询问）。 */
  confirmBeforeSwitch?: boolean;
}

export type ModeSource = 'builtin' | 'custom' | 'host';
export type PublicModeModelSelection = Pick<
  ModelSelection,
  | 'modelKey'
  | 'protocol'
  | 'model'
  | 'reasoningEffort'
  | 'contextWindow'
  | 'maxOutputTokens'
  | 'imageInput'
  | 'autoCompactThreshold'
>;

/** 公开模式视图：审批函数和模型凭证只留在进程内。 */
export interface PublicModeDefinition extends CatalogMetadata {
  id: string;
  name: string;
  description: string;
  rolePrompt: string;
  category?: string;
  tags?: string[];
  toolPolicy?: ModeToolPolicy;
  approvalPolicy?: Exclude<ModeApprovalPolicy, { mode: 'custom' }> | { mode: 'custom' };
  skillBias?: { categories?: string[]; tags?: string[] };
  modelOverride?: PublicModeModelSelection;
  confirmBeforeSwitch?: boolean;
  source: ModeSource;
  editable: boolean;
}

export interface CreateModeRequest extends Omit<ModeDefinition, 'approvalPolicy' | 'modelOverride'> {
  approvalPolicy?: Exclude<ModeApprovalPolicy, { mode: 'custom' }>;
  modelOverride?: PublicModeModelSelection;
}
export type UpdateModeRequest = Partial<
  Omit<CreateModeRequest, 'id' | 'toolPolicy' | 'approvalPolicy' | 'skillBias' | 'modelOverride'>
> & {
  toolPolicy?: ModeToolPolicy | null;
  approvalPolicy?: CreateModeRequest['approvalPolicy'] | null;
  skillBias?: CreateModeRequest['skillBias'] | null;
  modelOverride?: PublicModeModelSelection | null;
};

export interface PublicSubagentDefinition {
  id: string;
  modeId: string;
  toolNames: string[];
  readOnly: true;
  allowDelegation: boolean;
  maxDepth: number;
  maxConcurrentPerParent: number;
  maxConcurrentPerRoot: number;
  timeoutMs: number;
  /** 单独配置或固定模式指定的模型；缺省时沿用主会话选模。 */
  model?: PublicModeModelSelection;
  fallbackModel?: PublicModeModelSelection;
}

/** 统一编目检索条目的轻量元数据卡片。 */
export interface CatalogSearchResultItem {
  kind: 'tool' | 'skill' | 'mode';
  name: string;
  description: string;
  category: string;
  tags: string[];
  score: number;
  mutexGroup?: string;
  conflictsWith?: string[];
  diffSummary?: string;
  conditions?: string;
  loaded?: boolean;
  allowedInCurrentMode: boolean;
  restrictedReason?: string;
  recommendedTools?: string[];
  foldedAlternatives?: Array<{ name: string; diffSummary?: string; conditions?: string }>;
}

/** catalog_search 的返回结构。 */
export interface CatalogSearchResponse {
  query: string;
  activeModeId: string | null;
  totalMatched: number;
  items: CatalogSearchResultItem[];
  autoLoaded?: string[];
  hint?: string;
}
