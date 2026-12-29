import {
  buildLoadedSkill,
  buildLoadedTool,
  buildToolSchema,
  buildActivatedTools,
} from '#agent/prompts/governance/catalog.ts';
import { buildModeDetails } from '#agent/prompts/governance/modes.ts';
/**
 * 编目发现与代理执行元工具：
 * - catalog_search：统一检索 Skill / Deferred Tool / 大规模 Mode，支持 autoLoad 防三连跳；
 * - catalog_load：按需翻牌激活 Skill 与 Deferred Tool；
 * - call_loaded_tool：极致保缓存代理执行入口。
 */
import { z } from 'zod';
import { recordGovernanceDelta } from '#agent/core/governance-output.ts';
import { wrapTool } from '#agent/core/tool-identity.ts';
import type { GovernanceDeltaPayload, ModeDefinition, ToolDefinition } from '#agent/protocol/types.ts';
import { defineTool } from '#agent/tools/define-tool.ts';
import type { BranchGovernanceState } from '#agent/governance/branch-state.ts';
import type { CatalogRegistry } from '#agent/governance/catalog/registry.ts';
import { CatalogSearch } from '#agent/governance/catalog/search.ts';
import { evaluateModeToolAccess, type ModeRegistry } from '#agent/governance/modes/mode-registry.ts';
import type { ToolRouter } from '#agent/governance/tool-router.ts';
import { META_CATALOG, READ_ONLY_META } from './presets.ts';

export interface CatalogMetaToolsDeps<TState = unknown> {
  registry: CatalogRegistry<TState>;
  modeRegistry: ModeRegistry;
  router: ToolRouter<TState>;
  metaToolNames: Set<string>;
  getBranchState: (sessionId: string, runId?: string) => BranchGovernanceState | Promise<BranchGovernanceState>;
}

export function createCatalogMetaTools<TState = unknown>(
  deps: CatalogMetaToolsDeps<TState>
): ToolDefinition<any, TState>[] {
  const searcher = new CatalogSearch(deps.registry, deps.modeRegistry, deps.metaToolNames);

  const loadItemsForSession = (
    names: string[],
    state: BranchGovernanceState,
    activeModeId: string | null,
    runId: string
  ) => {
    const activeMode = activeModeId ? deps.modeRegistry.require(activeModeId) : undefined;
    const outcome: LoadOutcome = { sections: [], warnings: [], loadedSkills: [], loadedTools: [] };

    for (const rawName of names) {
      const name = rawName.trim();
      if (!name) {
        continue;
      }
      if (loadSkill(deps, name, activeModeId, activeMode, outcome, runId)) {
        continue;
      }
      if (loadTool(deps, name, activeMode, outcome)) {
        continue;
      }
      if (loadMode(deps, name, outcome)) {
        continue;
      }
      outcome.warnings.push(`未在编目库中找到名为 "${name}" 的工具、技能或模式。`);
    }

    const { sections, warnings, loadedSkills: loadedSkillsPayload } = outcome;
    const dedupTools = Array.from(new Set(outcome.loadedTools));
    const delta: GovernanceDeltaPayload | undefined =
      dedupTools.length > 0 || loadedSkillsPayload.length > 0
        ? {
            ...(dedupTools.length ? { loadedTools: dedupTools } : {}),
            ...(loadedSkillsPayload.length ? { loadedSkills: loadedSkillsPayload } : {}),
            seenCatalogVersion: deps.registry.summaryCache.getVersion(),
          }
        : undefined;

    return {
      sections,
      warnings,
      loadedNames: [...dedupTools, ...loadedSkillsPayload.map((s) => s.name)],
      delta,
      alreadyLoaded:
        loadedSkillsPayload.every((s) => state.loadedSkills.has(s.name)) &&
        dedupTools.every((t) => state.loadedTools.has(t)),
    };
  };

  const catalogSearchTool = defineTool<any, TState>({
    name: 'catalog_search',
    description: '按关键词、分类或标签查找技能、模式和延迟工具。',
    schema: z.object({
      query: z.string().describe('Search keywords or capability description'),
      kind: z.enum(['all', 'skill', 'tool', 'mode']).optional(),
      category: z.string().optional(),
      tags: z.array(z.string()).optional(),
      autoLoad: z.boolean().optional().describe('Automatically load top match when available'),
      limit: z.number().int().min(1).max(20).optional(),
    }),
    ...READ_ONLY_META,
    catalog: META_CATALOG,
    async execute(input, ctx) {
      const state = await deps.getBranchState(ctx.sessionId, ctx.runId);
      const res = searcher.search({
        query: input.query,
        kind: input.kind,
        category: input.category,
        tags: input.tags,
        limit: input.limit,
        state,
      });

      let extraText = '';
      let delta: GovernanceDeltaPayload | undefined;
      if (input.autoLoad && res.items.length > 0) {
        const top = res.items[0]!;
        if (top.kind !== 'mode' && top.allowedInCurrentMode) {
          const loaded = loadItemsForSession([top.name], state, state.activeModeId, ctx.runId);
          if (loaded.loadedNames.length > 0) {
            res.autoLoaded = loaded.loadedNames;
            extraText = `\n\n${loaded.sections.join('\n\n')}`;
            delta = loaded.delta;
          }
        }
      }

      const header = JSON.stringify(res, null, 2);
      return recordGovernanceDelta(ctx.result.text(`${header}${extraText}`), delta);
    },
  });

  const catalogLoadTool = defineTool<any, TState>({
    name: 'catalog_load',
    description: '按精确名称加载技能正文或工具参数。',
    schema: z.object({
      names: z.array(z.string().min(1)).min(1).max(10),
    }),
    ...READ_ONLY_META,
    catalog: META_CATALOG,
    async execute(input, ctx) {
      const state = await deps.getBranchState(ctx.sessionId, ctx.runId);
      const loaded = loadItemsForSession(input.names, state, state.activeModeId, ctx.runId);
      if (loaded.sections.length === 0 && loaded.warnings.length > 0) {
        return ctx.result.error(loaded.warnings.join('\n'));
      }
      const outputParts = [
        ...loaded.sections,
        ...(loaded.warnings.length ? [`Warnings:\n- ${loaded.warnings.join('\n- ')}`] : []),
      ];
      return recordGovernanceDelta(ctx.result.text(outputParts.join('\n\n')), loaded.delta);
    },
  });

  const callLoadedTool = defineTool<any, TState>({
    name: 'call_loaded_tool',
    description: '按名称和参数调用已加载的工具。',
    schema: z.object({
      name: z.string().min(1).describe('Exact name of the loaded tool'),
      arguments: z.record(z.string(), z.unknown()).default({}).describe('Tool arguments matching the loaded schema'),
    }),
    concurrencySafe: false,
    requiresApproval: false,
    catalog: META_CATALOG,
    async resolveExecution(input, ctx) {
      // 常驻控制工具需走直出入口，避免绕开安全预检或委派限制。
      if (deps.metaToolNames.has(input.name)) {
        return { earlyError: `Use the direct ${input.name} tool instead of call_loaded_tool.` };
      }
      const state = await deps.getBranchState(ctx.sessionId, ctx.runId);
      const resolved = deps.router.resolveTarget(input.name, state);
      if (!resolved.ok) {
        return { earlyError: resolved.error };
      }
      const parsed = resolved.tool.inputSchema.safeParse(input.arguments ?? {});
      if (!parsed.success) {
        const expected = JSON.stringify(z.toJSONSchema(resolved.tool.inputSchema));
        return {
          earlyError: `Invalid arguments for tool "${input.name}": ${parsed.error.message}\nExpected Schema: ${expected}`,
        };
      }
      const target = resolved.tool;
      return {
        effectiveInput: parsed.data,
        effectiveTool: wrapTool(target, {
          ...target,
          async execute(innerInput, innerCtx) {
            const out = await target.execute(innerInput, innerCtx);
            return recordGovernanceDelta(out, { loadedTools: [target.name] });
          },
        }),
      };
    },
    async execute() {
      throw new Error('call_loaded_tool requires ToolExecutor to resolve and execute its target.');
    },
  });

  return [catalogSearchTool, catalogLoadTool, callLoadedTool];
}

interface LoadOutcome {
  sections: string[];
  warnings: string[];
  loadedSkills: Array<{ name: string; category: string; mutexGroup?: string }>;
  loadedTools: string[];
}

/** 名字是技能时加载它及推荐的延迟工具，返回 true。不是技能时返回 false，交给后续查找。 */
function loadSkill<TState>(
  deps: CatalogMetaToolsDeps<TState>,
  name: string,
  activeModeId: string | null,
  activeMode: ModeDefinition | undefined,
  outcome: LoadOutcome,
  runId: string
): boolean {
  const skill = deps.registry.getSkill(name, runId);
  if (!skill) {
    return false;
  }
  if (skill.allowedModes?.length && activeModeId && !skill.allowedModes.includes(activeModeId)) {
    outcome.warnings.push(`Skill "${name}" 仅允许在模式 [${skill.allowedModes.join(', ')}] 下加载。`);
    return true;
  }
  outcome.loadedSkills.push({
    name: skill.name,
    category: skill.category ?? 'general',
    ...(skill.mutexGroup ? { mutexGroup: skill.mutexGroup } : {}),
  });
  const skillLines = buildLoadedSkill(skill);
  const autoActivated: string[] = [];
  for (const recToolName of skill.recommendedTools ?? []) {
    const recTool = deps.registry.getTool(recToolName);
    if (!recTool || recTool.catalog?.visibility === 'hidden') {
      continue;
    }
    const access = evaluateModeToolAccess(activeMode, recTool);
    if (!access.allowed) {
      outcome.warnings.push(`关联工具 "${recToolName}" 受当前模式限制未激活：${access.reason}`);
      continue;
    }
    if (recTool.catalog?.visibility === 'deferred') {
      outcome.loadedTools.push(recTool.name);
      autoActivated.push(recTool.name);
      skillLines.push(buildToolSchema(recTool.name, recTool.description, z.toJSONSchema(recTool.inputSchema)));
    }
  }
  if (autoActivated.length > 0) {
    skillLines.push(buildActivatedTools(autoActivated));
  }
  outcome.sections.push(skillLines.join('\n\n'));
  return true;
}

/** 名字是工具时按当前模式权限加载。隐藏或被模式禁止时记警告并视为已处理。 */
function loadTool<TState>(
  deps: CatalogMetaToolsDeps<TState>,
  name: string,
  activeMode: ModeDefinition | undefined,
  outcome: LoadOutcome
): boolean {
  const tool = deps.registry.getTool(name);
  if (!tool) {
    return false;
  }
  if (tool.catalog?.visibility === 'hidden') {
    outcome.warnings.push(`Tool "${name}" 为隐藏工具，不允许外部加载。`);
    return true;
  }
  const access = evaluateModeToolAccess(activeMode, tool, { isMetaTool: deps.metaToolNames.has(tool.name) });
  if (!access.allowed) {
    outcome.warnings.push(`Tool "${name}" 受当前模式限制不可加载：${access.reason}`);
    return true;
  }
  if (tool.catalog?.visibility === 'deferred') {
    outcome.loadedTools.push(tool.name);
  }
  outcome.sections.push(buildLoadedTool(tool, z.toJSONSchema(tool.inputSchema)));
  return true;
}

/** 名字是模式时输出模式详情。 */
function loadMode<TState>(deps: CatalogMetaToolsDeps<TState>, name: string, outcome: LoadOutcome): boolean {
  const mode = deps.modeRegistry.get(name);
  if (!mode) {
    return false;
  }
  outcome.sections.push(buildModeDetails(mode));
  return true;
}
