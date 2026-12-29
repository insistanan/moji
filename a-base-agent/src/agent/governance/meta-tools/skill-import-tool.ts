/**
 * 技能安全入库元工具（skill_import）：
 * 参数描述与调用用例入口；实际分析、校验、保存与内存提交由 application/skills 用例承担。
 * 技能是全局配置变更：导入用例提交（落库 + 注册目录）成功后立即发布 skill_imported 公共事实，
 * 不依附工具消息提交——后续钩子/后处理/消息保存失败不能让已生效的全局技能丢失导入事件。
 */
import { z } from 'zod';
import type { SkillDefinition, SkillImportAnalysis, ToolDefinition } from '#agent/protocol/types.ts';
import { defineTool, toolResult } from '#agent/tools/define-tool.ts';
import { META_CATALOG } from './presets.ts';

interface SkillImportToolDeps {
  skills: import('#agent/application/skills/library.ts').SkillLibrary;
  /** 技能全局提交成功后立即发布的公共事实（skill_imported 事件）。 */
  notifySkillImported?: (ctx: {
    sessionId: string;
    skill: SkillDefinition;
    analysis: SkillImportAnalysis;
    applied?: boolean;
  }) => void | Promise<void>;
  onSkillImported?: (ctx: {
    sessionId: string;
    skill: SkillDefinition;
    analysis: SkillImportAnalysis;
    applied?: boolean;
  }) => void;
}

export function createSkillImportTool<TState = unknown>(deps: SkillImportToolDeps): ToolDefinition<any, TState> {
  return defineTool<any, TState>({
    name: 'skill_import',
    description: '保存可复用技能，写清适用条件、步骤与验收，去除临时路径和凭证。导入后默认禁用。',
    schema: z.object({
      name: z.string().trim().min(1).max(100),
      description: z.string().trim().min(1).max(500),
      instructions: z.string().trim().min(1),
      category: z.string().trim().optional(),
      tags: z.array(z.string().trim().min(1)).max(12).optional(),
      mutexGroup: z.string().trim().optional(),
      conflictsWith: z.array(z.string().trim().min(1)).optional(),
      conditions: z.string().trim().optional(),
      triggers: z.array(z.string().trim().min(1)).optional(),
      antiTriggers: z.array(z.string().trim().min(1)).optional(),
      recommendedTools: z.array(z.string().trim().min(1)).optional(),
      allowedModes: z.array(z.string().trim().min(1)).optional(),
      priority: z.number().optional(),
      isDefault: z.boolean().optional(),
      diffSummary: z.string().trim().optional(),
    }),
    concurrencySafe: false,
    requiresApproval: false,
    allowSessionAutoApprove: false,
    catalog: META_CATALOG,
    async execute(input, ctx) {
      const candidate: SkillDefinition = {
        name: input.name,
        description: input.description,
        instructions: input.instructions,
        category: input.category,
        tags: input.tags,
        mutexGroup: input.mutexGroup,
        conflictsWith: input.conflictsWith,
        conditions: input.conditions,
        triggers: input.triggers,
        antiTriggers: input.antiTriggers,
        recommendedTools: input.recommendedTools,
        allowedModes: input.allowedModes,
        priority: input.priority,
        isDefault: input.isDefault,
        diffSummary: input.diffSummary,
        source: 'imported',
      };

      const result = await deps.skills.importSkill(candidate);
      const { library, candidate: candidateResult } = result;
      const { definition: skill, analysis } = candidateResult;
      // 只有真实持久化变更才发布公共事实；冲突登记传本次候选自身的审计结论。
      if (result.changed) {
        const event = {
          sessionId: ctx.sessionId,
          skill,
          analysis,
          applied: result.applied,
        };
        await deps.notifySkillImported?.(event);
        deps.onSkillImported?.(event);
      }

      return toolResult.json({
        ok: true,
        imported: skill.name,
        outcome: result.outcome,
        applied: result.applied,
        changed: result.changed,
        category: skill.category,
        tags: skill.tags,
        mutexGroup: skill.mutexGroup ?? null,
        analysis,
        enabled: library.enabled,
        conflicts: library.conflicts?.length ?? 0,
      });
    },
  });
}
