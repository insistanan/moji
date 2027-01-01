/**
 * 统一编目注册表（CatalogRegistry）：
 * 管理 Tool、Skill 与 Mode 的统一目录索引，维护加权 BM25 索引、DomainSummaryCache，
 * 并提供 skill_import 入库期的局部切片冲突与相似分析流水线。
 */
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import type {
  CatalogMetadata,
  SkillDefinition,
  SkillImportAnalysis,
  ToolDefinition,
  ToolVisibility,
  ToolSourceDelta,
  ToolSourceSummary,
  UpsertToolSourceOptions,
} from '#agent/protocol/types.ts';
import { ModeRegistry } from '#agent/governance/modes/mode-registry.ts';
import type { CatalogEntry } from './entries.ts';
import { DomainSummaryCache } from './domain-summary-cache.ts';
import { analyzeSkillImport } from './skill-analysis.ts';
import { WeightedBm25Index, type WeightedFieldDoc } from '#agent/core/text-similarity.ts';

/** 使用公开 JSON Schema 表示提取顶层字段，支持组合 schema，转换失败显式抛错。 */
function extractSchemaPropertyKeys(tool: ToolDefinition<any, any>): string[] {
  const keys = new Set<string>();
  const collect = (schema: Record<string, unknown>) => {
    if (schema.properties && typeof schema.properties === 'object') {
      for (const key of Object.keys(schema.properties)) {
        keys.add(key);
      }
    }
    for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
      const branches = schema[keyword];
      if (Array.isArray(branches)) {
        for (const branch of branches) {
          if (branch && typeof branch === 'object') {
            collect(branch as Record<string, unknown>);
          }
        }
      }
    }
  };
  collect(z.toJSONSchema(tool.inputSchema));
  return [...keys];
}

export class CatalogRegistry<TState = unknown> {
  private tools = new Map<string, ToolDefinition<any, TState>>();
  private readonly toolSources = new Map<string, ToolSourceSummary>();
  private readonly reservedToolNames: ReadonlySet<string>;
  private skills = new Map<string, SkillDefinition>();
  private entries = new Map<string, CatalogEntry>();
  private bm25 = new WeightedBm25Index();
  private dirtyIndex = false;
  private revision = 0;

  /** 治理依赖工具与技能正文，不能用可能延迟或省略正文的摘要版本作缓存键。 */
  get governanceRevision(): number {
    return this.revision;
  }

  readonly summaryCache = new DomainSummaryCache();

  private readonly modeRegistry: ModeRegistry;

  constructor(modeRegistry: ModeRegistry = new ModeRegistry(), reservedToolNames: Iterable<string> = []) {
    this.modeRegistry = modeRegistry;
    this.reservedToolNames = new Set(reservedToolNames);
  }

  private entryKey(kind: CatalogEntry['kind'], name: string): string {
    return `${kind}:${name}`;
  }

  registerTool(tool: ToolDefinition<any, TState>): void {
    this.registerTools([tool]);
  }

  /** 启动装配使用；与热更新共享同一校验和原子提交路径。 */
  registerTools(tools: ToolDefinition<any, TState>[]): void {
    if (!tools.length) {
      return;
    }
    const incoming = new Set(tools.map((tool) => tool.name));
    const existing = this.toolSources.get('static')?.toolNames ?? [];
    this.upsertToolSource('static', [
      ...existing.filter((name) => !incoming.has(name)).map((name) => this.tools.get(name)!),
      ...tools,
    ]);
  }

  registerKernelTools(tools: ToolDefinition<any, TState>[]): void {
    if (tools.length) {
      this.replaceToolSource('kernel-meta', tools);
    }
  }

  upsertToolSource(
    sourceId: string,
    tools: ToolDefinition<any, TState>[],
    options?: UpsertToolSourceOptions
  ): ToolSourceDelta {
    this.assertMutableSource(sourceId);
    return this.replaceToolSource(sourceId, tools, options);
  }

  removeToolSource(sourceId: string): ToolSourceDelta | null {
    this.assertMutableSource(sourceId);
    if (!this.toolSources.has(sourceId)) {
      return null;
    }
    const delta = this.replaceToolSource(sourceId, []);
    this.toolSources.delete(sourceId);
    return delta;
  }

  listToolSources(): ToolSourceSummary[] {
    return structuredClone([...this.toolSources.values()]);
  }

  private assertMutableSource(sourceId: string): void {
    if (!/^[A-Za-z0-9:._-]{1,128}$/.test(sourceId) || sourceId === 'kernel-meta') {
      throw new Error(`Invalid or reserved tool source: ${sourceId}`);
    }
  }

  private replaceToolSource(
    sourceId: string,
    tools: ToolDefinition<any, TState>[],
    options?: UpsertToolSourceOptions
  ): ToolSourceDelta {
    const previous = new Set(this.toolSources.get(sourceId)?.toolNames);
    const added: string[] = [];
    const updated: string[] = [];
    const names = new Set<string>();
    const nextTools = new Map(this.tools);
    const nextEntries = new Map(this.entries);
    const metadata = options?.metadata === undefined ? undefined : structuredClone(options.metadata);
    for (const definition of tools) {
      const { name } = definition;
      this.validateSourceToolName(sourceId, name, names, previous);
      names.add(name);
      const current = this.tools.get(name);
      // 存储的是防变更副本，按定义比较才能保留未改工具的运行身份；原对象就地修改仍会被识别。
      if (current === definition || (current && isDeepStrictEqual(current, definition))) {
        continue;
      }
      const tool = Object.freeze({
        ...definition,
        ...(definition.catalog && { catalog: structuredClone(definition.catalog) }),
      });
      nextEntries.set(this.entryKey('tool', name), this.buildToolEntry(tool));
      nextTools.set(name, tool);
      (previous.has(name) ? updated : added).push(name);
    }
    const removed = [...previous].filter((name) => !names.has(name));
    for (const name of removed) {
      nextTools.delete(name);
      nextEntries.delete(this.entryKey('tool', name));
    }
    const snapshot = this.summaryCache.recomputeNow(
      [...nextEntries.values()],
      Boolean(added.length || updated.length || removed.length)
    );
    this.revision++;
    this.tools = nextTools;
    this.entries = nextEntries;
    this.toolSources.set(sourceId, {
      sourceId,
      toolNames: [...names],
      updatedAt: Date.now(),
      ...(metadata && { metadata }),
    });
    this.dirtyIndex = true;
    return { sourceId, added, updated, removed, catalogVersion: snapshot.version };
  }

  private validateSourceToolName(
    sourceId: string,
    name: string,
    names: ReadonlySet<string>,
    previous: ReadonlySet<string>
  ) {
    if (names.has(name)) {
      throw new Error(`批量注册包含重复工具 "${name}"`);
    }
    if (this.skills.has(name)) {
      throw new Error(`工具 "${name}" 与已有技能重名`);
    }
    if (this.tools.has(name) && !previous.has(name)) {
      throw new Error(`工具 "${name}" 已归属其他来源`);
    }
    if (sourceId !== 'kernel-meta' && this.reservedToolNames.has(name)) {
      throw new Error(`工具 "${name}" 为保留名称`);
    }
  }

  private buildToolEntry(tool: ToolDefinition<any, TState>): CatalogEntry {
    const meta: CatalogMetadata & { visibility?: ToolVisibility } = tool.catalog ?? {};
    const visibility = meta.visibility ?? 'direct';
    return {
      kind: 'tool',
      name: tool.name,
      description: tool.description,
      category: meta.category ?? 'general',
      tags: meta.tags ?? [],
      triggers: meta.triggers ?? [],
      antiTriggers: meta.antiTriggers ?? [],
      mutexGroup: meta.mutexGroup,
      conflictsWith: meta.conflictsWith ?? [],
      conditions: meta.conditions,
      priority: meta.priority ?? 0,
      isDefault: Boolean(meta.isDefault),
      diffSummary: meta.diffSummary,
      // 隐藏工具仅供进程内调用，不向模型公开 Schema，也不参与参数名检索。
      schemaKeys: visibility === 'hidden' ? [] : extractSchemaPropertyKeys(tool),
      recommendedTools: [],
      visibility,
    };
  }

  removeSkill(name: string) {
    if (!this.skills.delete(name)) {
      return;
    }
    this.revision++;
    this.entries.delete(this.entryKey('skill', name));
    this.dirtyIndex = true;
    this.summaryCache.scheduleRecompute(() => this.listEntries());
  }
  registerSkill(skill: SkillDefinition, options: { deferSummary?: boolean; skipSummary?: boolean } = {}): void {
    if (this.tools.has(skill.name)) {
      throw new Error(`技能 "${skill.name}" 与已有工具重名`);
    }
    this.skills.set(skill.name, structuredClone(skill));
    this.revision++;
    const entry: CatalogEntry = {
      kind: 'skill',
      name: skill.name,
      description: skill.description,
      category: skill.category ?? 'general',
      tags: skill.tags ?? [],
      triggers: skill.triggers ?? [],
      antiTriggers: skill.antiTriggers ?? [],
      mutexGroup: skill.mutexGroup,
      conflictsWith: skill.conflictsWith ?? [],
      conditions: skill.conditions,
      priority: skill.priority ?? 0,
      isDefault: Boolean(skill.isDefault),
      diffSummary: skill.diffSummary,
      schemaKeys: [],
      recommendedTools: skill.recommendedTools ?? [],
      allowedModes: skill.allowedModes,
      instructions: skill.instructions,
      source: skill.source ?? 'host',
    };
    const prior = this.entries.get(this.entryKey('skill', skill.name));
    this.entries.set(this.entryKey('skill', skill.name), entry);
    if (
      prior &&
      JSON.stringify({ ...prior, instructions: undefined }) === JSON.stringify({ ...entry, instructions: undefined })
    ) {
      return;
    }
    this.dirtyIndex = true;
    if (options.skipSummary) {
      return;
    }
    if (options.deferSummary) {
      this.summaryCache.scheduleRecompute(() => this.listEntries());
    } else {
      this.summaryCache.recomputeNow(this.listEntries());
    }
  }

  syncModesFromRegistry(): void {
    this.revision++;
    for (const key of Array.from(this.entries.keys())) {
      if (key.startsWith('mode:')) {
        this.entries.delete(key);
      }
    }
    for (const mode of this.modeRegistry.list()) {
      this.entries.set(this.entryKey('mode', mode.id), {
        kind: 'mode',
        name: mode.id,
        description: `${mode.name}: ${mode.description}`,
        category: mode.category ?? 'mode',
        tags: mode.tags ?? [],
        triggers: mode.triggers ?? [mode.name],
        antiTriggers: mode.antiTriggers ?? [],
        mutexGroup: mode.mutexGroup,
        conflictsWith: mode.conflictsWith ?? [],
        conditions: mode.conditions,
        priority: mode.priority ?? 0,
        isDefault: Boolean(mode.isDefault),
        diffSummary: mode.diffSummary,
        schemaKeys: [],
        recommendedTools: [],
      });
    }
    this.dirtyIndex = true;
  }

  isReservedToolName(name: string): boolean {
    return this.reservedToolNames.has(name);
  }

  getTool(name: string): ToolDefinition<any, TState> | undefined {
    return this.tools.get(name);
  }

  private readonly loadedByRun = new Map<string, Map<string, SkillDefinition>>();
  releaseRun(runId: string) {
    this.loadedByRun.delete(runId);
  }
  getSkill(name: string, runId?: string): SkillDefinition | undefined {
    const current = this.skills.get(name);
    if (!current || !runId) {
      return current;
    }
    let loaded = this.loadedByRun.get(runId);
    if (!loaded) {
      loaded = new Map();
      this.loadedByRun.set(runId, loaded);
    }
    if (!loaded.has(name)) {
      loaded.set(name, current);
    }
    return { ...current, instructions: loaded.get(name)!.instructions };
  }

  listTools(): ToolDefinition<any, TState>[] {
    return Array.from(this.tools.values());
  }

  listSkills(): SkillDefinition[] {
    return Array.from(this.skills.values());
  }

  listEntries(): CatalogEntry[] {
    return Array.from(this.entries.values());
  }

  listCategories(): string[] {
    return Array.from(new Set(this.listEntries().map((e) => e.category))).sort();
  }

  ensureBm25Index(): WeightedBm25Index {
    if (!this.dirtyIndex) {
      return this.bm25;
    }
    const docs: WeightedFieldDoc[] = this.listEntries().map((entry) => ({
      id: this.entryKey(entry.kind, entry.name),
      fields: [
        { text: entry.name, weight: 3.5 },
        { text: [...entry.triggers, ...entry.tags, entry.category].join(' '), weight: 2.5 },
        { text: entry.description, weight: 1.5 },
        { text: [...entry.schemaKeys, entry.conditions ?? ''].join(' '), weight: 1.0 },
      ],
    }));
    this.bm25.rebuild(docs);
    this.dirtyIndex = false;
    return this.bm25;
  }

  /**
   * skill_import 入库分析流水线（纯分析委托给 governance/catalog/skill-analysis.ts）。
   */
  analyzeSkillImport(candidate: SkillDefinition): SkillImportAnalysis {
    return analyzeSkillImport(candidate, this.listEntries());
  }
}
