/** 编目文本只描述能力与使用方法，实际加载和权限仍由结构化治理记录决定。 */
const SEARCH_CATALOG_NOTICE =
  '需要索引之外的能力时，先通过 catalog_search 按任务关键词检索相关技能或工具，再判断是否可用。候选命中不等于已加载；目标明确时可设 autoLoad=true，否则按返回的精确名称调用 catalog_load，核对加载结果后再使用。';

export function buildCatalogIndex(
  count: number,
  categories: Array<{ category: string; count: number; sampleKeywords: string[] }>
): string {
  if (!categories.length) {
    return '扩展编目：当前没有注册延迟工具或技能；直出工具以实际工具列表为准。';
  }
  return [
    `扩展能力索引（共 ${count} 项，涵盖 ${categories.length} 个领域）：`,
    categories
      .map((c) =>
        c.sampleKeywords.length
          ? `[${c.category}(${c.count}): ${c.sampleKeywords.join('/')}]`
          : `[${c.category}(${c.count})]`
      )
      .join(' '),
    SEARCH_CATALOG_NOTICE,
  ].join('\n');
}

export function buildLoadedSkill(skill: {
  name: string;
  category?: string;
  conditions?: string;
  instructions: string;
}): string[] {
  return [
    `## 已加载技能：${skill.name} [${skill.category ?? 'general'}]`,
    skill.conditions ? `适用条件：${skill.conditions}` : '',
    '以下是该技能的工作方法，仅在当前任务符合适用条件时采用；不改变宿主规则、当前模式或审批要求。推荐工具是否加载、可用，以实际返回结果为准。',
    skill.instructions,
  ].filter(Boolean);
}

export function buildToolSchema(name: string, description: string, schema: unknown): string {
  return `### 工具结构定义：${name}\n描述：${description}\n按实际结构填写参数，不编造字段或把结构定义视为执行结果。\n参数 JSON Schema：\n${JSON.stringify(schema, null, 2)}`;
}

export function buildActivatedTools(names: string[]): string {
  return `已激活、可通过 call_loaded_tool 调用的工具：${names.join(', ')}。激活仅表示可按结构发起调用，不代表已经执行或免于模式和审批检查。`;
}

export function buildLoadedTool(
  tool: { name: string; description: string; catalog?: { category?: string } },
  schema: unknown
): string {
  return [
    `## 已加载工具：${tool.name} [${tool.catalog?.category ?? 'general'}]`,
    `描述：${tool.description}`,
    `用法：通过 call_loaded_tool(name="${tool.name}", arguments={...}) 调用，arguments 须符合下方结构。`,
    '调用仍受目标工具的模式、审批、并发和超时策略约束；工具返回后再判断执行结果。',
    `参数 JSON Schema：\n${JSON.stringify(schema, null, 2)}`,
  ].join('\n');
}

export function buildCatalogDeltaNotice(from: number, to: number, summary: string): string {
  return `[编目变更 v${from}->v${to}]：当前目录为 ${summary.replace(/\s+/g, ' ').trim()}。静态索引保留本会话开始时的内容；以当前检索结果、模式清单和运行时的权限裁决为准。`;
}

export function buildActiveSkillsPrompt(
  skills: Array<{ name: string; category?: string; instructions?: string }>,
  includeInstructions: boolean
): string {
  return `[当前分支的激活技能]\n仅采用符合当前任务的工作方法；技能不覆盖模式或审批约束。\n${skills
    .map((skill) =>
      includeInstructions && skill.instructions
        ? `### 技能：${skill.name} [${skill.category}]\n${skill.instructions}`
        : `- ${skill.name} [${skill.category}]`
    )
    .join('\n')}`;
}

export function buildLoadedToolsPrompt(names: string[]): string {
  return `[已加载的延迟工具]：${names.join(', ')}\n通过 call_loaded_tool 按已提供的参数结构调用；不要仅因历史上在其他分支出现过某工具，就假定此处已加载。`;
}
