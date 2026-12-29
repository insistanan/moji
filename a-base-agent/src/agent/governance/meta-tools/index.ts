/**
 * 内核常驻元工具集聚合入口（Direct Meta-Tools）。
 */
import type { QuestionPolicy, SkillDefinition, SkillImportAnalysis, ToolDefinition } from '#agent/protocol/types.ts';
import type { BranchGovernanceState } from '#agent/governance/branch-state.ts';
import type { CatalogRegistry } from '#agent/governance/catalog/registry.ts';
import type { ModeRegistry } from '#agent/governance/modes/mode-registry.ts';
import type { ToolRouter } from '#agent/governance/tool-router.ts';
import { createCatalogMetaTools } from './catalog-tools.ts';
import { createSwitchModeTool } from './mode-tools.ts';
import { createQuestionTool } from './question-tool.ts';
import { createSkillImportTool } from './skill-import-tool.ts';
import { createBackgroundTaskMetaTools } from './task-tools.ts';

export const CORE_META_TOOL_NAMES = new Set([
  'catalog_search',
  'catalog_load',
  'call_loaded_tool',
  'skill_import',
  'switch_mode',
  'task_list',
  'task_output',
  'task_cancel',
  'spawn_subagent',
]);

/** 未启用内置提问时，宿主仍可注册自己的同名工具。 */
export function getMetaToolNames(enableQuestions = false): Set<string> {
  return enableQuestions ? new Set([...CORE_META_TOOL_NAMES, 'question']) : CORE_META_TOOL_NAMES;
}

export interface MetaToolsOptions<TState = unknown> {
  registry: CatalogRegistry<TState>;
  modeRegistry: ModeRegistry;
  router: ToolRouter<TState>;
  /** 获取会话当前激活分支上的治理状态。 */
  getBranchState: (sessionId: string, runId?: string) => BranchGovernanceState | Promise<BranchGovernanceState>;
  /** 可选 Skill 持久化仓库。 */
  skills: import('#agent/application/skills/library.ts').SkillLibrary;

  /** 是否注册编目检索、加载、调用与技能导入工具（默认 true）。 */
  enableCatalogTools?: boolean;
  /** 是否注册 skill_import 工具（默认 true）。 */
  enableSkillImport?: boolean;
  /** 是否注册 switch_mode 工具（当存在至少 1 个 mode 时默认 true）。 */
  enableModeSwitch?: boolean;
  /** 是否注册后台任务元工具 task_list / task_output / task_cancel（默认 true）。 */
  enableBackgroundTasks?: boolean;
  enableQuestions?: boolean;
  questionPolicy?: QuestionPolicy;
  /** 模式切换是否默认询问用户确认（默认 true）。 */
  confirmBeforeModeSwitch?: boolean;
  /** 单次 run 内允许连续切换模式的最大次数（默认 2，防乒乓死循环）。 */
  maxModeSwitchesPerRun?: number;
  /** 技能记录发生真实变更并发布 skill_imported 公共事实后的通知。 */
  onSkillImported?: (ctx: {
    sessionId: string;
    skill: SkillDefinition;
    analysis: SkillImportAnalysis;
    applied?: boolean;
  }) => void;
  /** 技能全局提交成功后立即发布 skill_imported 公共事实的回调。 */
  notifySkillImported?: (ctx: {
    sessionId: string;
    skill: SkillDefinition;
    analysis: SkillImportAnalysis;
    applied?: boolean;
  }) => void | Promise<void>;
}

/** 构造一套静态稳定的内核元工具数组，挂在 ModelRequest.tools 顶部锁死缓存前缀。 */
export function createGovernanceMetaTools<TState = unknown>(
  options: MetaToolsOptions<TState>
): ToolDefinition<any, TState>[] {
  const catalogEnabled = options.enableCatalogTools !== false;
  const tools = catalogEnabled
    ? createCatalogMetaTools<TState>({
        registry: options.registry,
        modeRegistry: options.modeRegistry,
        router: options.router,
        metaToolNames: getMetaToolNames(options.enableQuestions),
        getBranchState: options.getBranchState,
      })
    : [];

  if (catalogEnabled && options.enableSkillImport !== false) {
    tools.push(
      createSkillImportTool<TState>({
        skills: options.skills,
        notifySkillImported: options.notifySkillImported,
        onSkillImported: options.onSkillImported,
      })
    );
  }

  const shouldEnableMode = options.enableModeSwitch ?? options.modeRegistry.list().length > 0;
  if (shouldEnableMode) {
    tools.push(
      createSwitchModeTool<TState>({
        modeRegistry: options.modeRegistry,
        getBranchState: options.getBranchState,
        confirmBeforeModeSwitch: options.confirmBeforeModeSwitch,
        maxModeSwitchesPerRun: options.maxModeSwitchesPerRun,
      })
    );
  }

  if (options.enableQuestions) {
    tools.push(createQuestionTool<TState>(options.questionPolicy));
  }

  if (options.enableBackgroundTasks !== false) {
    tools.push(...createBackgroundTaskMetaTools<TState>());
  }

  return tools;
}
