/**
 * 混合检索引擎 + 互斥槽位确定性裁决 + 会话偏好惯性（CatalogSearch）：
 * - 精确/别名直通 + 分类/标签过滤 + 双语加权 BM25（含 Schema 字段）+ 名称/触发词字符 N-gram 拼写容错 - 负向惩罚；
 * - 对同 mutexGroup 与双向 conflictsWith 候选做确定性收敛并折叠替代项。
 */
import type { CatalogSearchResponse, CatalogSearchResultItem, ModeDefinition } from '#agent/protocol/types.ts';
import { evaluateModeToolAccess, type ModeRegistry } from '#agent/governance/modes/mode-registry.ts';
import type { CatalogEntry } from './entries.ts';
import type { BranchGovernanceState } from '#agent/governance/branch-state.ts';
import type { CatalogRegistry } from './registry.ts';
import { buildCharBigrams, computeDice, tokenizeHybrid, type WeightedBm25Index } from '#agent/core/text-similarity.ts';

const entryBigramCache = new WeakMap<CatalogEntry, Set<string>[]>();

function nameBoost(entry: CatalogEntry, query: string) {
  const name = entry.name.toLowerCase();
  if (query === name) {
    return 10;
  }
  if (query.length < 2) {
    return 0;
  }
  if (name.startsWith(query) || entry.triggers.some((trigger) => trigger.toLowerCase() === query)) {
    return 5;
  }
  return name.includes(query) ? 2.5 : 0;
}

/** 缓存条目的名称与各触发词字符 2-gram 集合，避免每次检索重复构造且避免多触发词拼接稀释拼写容错 Dice。 */
function getEntryTitleBigrams(entry: CatalogEntry): Set<string>[] {
  let cached = entryBigramCache.get(entry);
  if (!cached) {
    cached = [buildCharBigrams(entry.name), ...entry.triggers.map((trigger) => buildCharBigrams(trigger))];
    entryBigramCache.set(entry, cached);
  }
  return cached;
}

export class CatalogSearch<TState = unknown> {
  private readonly registry: CatalogRegistry<TState>;
  private readonly modeRegistry: ModeRegistry;
  private readonly metaToolNames: Set<string>;

  constructor(registry: CatalogRegistry<TState>, modeRegistry: ModeRegistry, metaToolNames: Set<string> = new Set()) {
    this.registry = registry;
    this.modeRegistry = modeRegistry;
    this.metaToolNames = metaToolNames;
  }

  search(params: {
    query: string;
    kind?: 'all' | 'skill' | 'tool' | 'mode';
    category?: string;
    tags?: string[];
    limit?: number;
    state: BranchGovernanceState;
  }): CatalogSearchResponse {
    const query = params.query.trim();
    const queryLower = query.toLowerCase();
    const queryTokens = new Set(tokenizeHybrid(query));
    const queryBigrams = buildCharBigrams(query);
    const kindFilter = params.kind ?? 'all';
    const limit = Math.max(1, Math.min(20, params.limit ?? 6));
    const activeMode = params.state.activeModeId ? this.modeRegistry.require(params.state.activeModeId) : undefined;
    const modeBucket = params.state.activeModeId ?? '__default__';
    const affinityMap = params.state.affinityByMode.get(modeBucket);
    const mutexWinners = params.state.mutexWinnerByMode.get(modeBucket);
    const bm25 = this.registry.ensureBm25Index();

    const candidates = this.registry
      .listEntries()
      .filter((entry) =>
        passesFilters(
          entry,
          { kindFilter, queryLower, category: params.category, tags: params.tags },
          this.metaToolNames
        )
      );

    const scored = candidates
      .map((entry) =>
        scoreEntry(entry, {
          query,
          queryLower,
          queryTokens,
          queryBigrams,
          bm25,
          activeMode,
          affinity: affinityMap?.get(entry.name) ?? 0,
          pinnedWinner: entry.mutexGroup ? mutexWinners?.get(entry.mutexGroup) : undefined,
        })
      )
      .filter((item): item is ScoredEntry => item !== null);

    scored.sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.entry.isDefault) - Number(a.entry.isDefault) ||
        b.entry.priority - a.entry.priority ||
        a.entry.name.localeCompare(b.entry.name)
    );

    const scoredWithAccess = scored.map((item) => ({
      ...item,
      ...modeAccess(item.entry, activeMode, params.state, this.registry),
    }));
    const winners = foldConflicts(scoredWithAccess);

    const finalItems = winners.slice(0, limit);
    const categories = this.registry.listCategories();
    return {
      query,
      activeModeId: params.state.activeModeId,
      totalMatched: winners.length,
      items: finalItems,
      ...(finalItems.length === 0 && categories.length > 0
        ? { hint: `未匹配到直接候选，可尝试指定 category: ${categories.join(', ')}` }
        : {}),
    };
  }
}

interface ScoredEntry {
  entry: CatalogEntry;
  score: number;
}

interface ScoredWithAccess extends ScoredEntry {
  allowedInMode: boolean;
  restrictedReason?: string;
  loaded: boolean;
}

interface SearchFilters {
  kindFilter: 'all' | 'skill' | 'tool' | 'mode';
  queryLower: string;
  category?: string;
  tags?: string[];
}

/** 种类、隐藏项、元工具、分类和标签过滤。元工具只在精确点名时出现。 */
function passesFilters(entry: CatalogEntry, filters: SearchFilters, metaToolNames: Set<string>): boolean {
  if (filters.kindFilter !== 'all' && entry.kind !== filters.kindFilter) {
    return false;
  }
  if (entry.kind === 'tool' && entry.visibility === 'hidden') {
    return false;
  }
  if (entry.kind === 'tool' && metaToolNames.has(entry.name) && filters.queryLower !== entry.name) {
    return false;
  }
  if (filters.category && entry.category.toLowerCase() !== filters.category.toLowerCase()) {
    return false;
  }
  if (filters.tags?.length) {
    const entryTagSet = new Set(entry.tags.map((tag) => tag.toLowerCase()));
    if (!filters.tags.some((tag) => entryTagSet.has(tag.toLowerCase()))) {
      return false;
    }
  }
  return true;
}

interface ScoreContext {
  query: string;
  queryLower: string;
  queryTokens: ReadonlySet<string>;
  queryBigrams: Set<string>;
  bm25: WeightedBm25Index;
  activeMode: ModeDefinition | undefined;
  affinity: number;
  pinnedWinner: string | undefined;
}

function titleSimilarity(entry: CatalogEntry, ctx: ScoreContext) {
  // 名称与各触发词独立取最高 Dice 承担拼写容错；描述与 Schema 字段已由加权 BM25 覆盖。
  let ngramScore = 0;
  if (ctx.queryBigrams.size > 0) {
    for (const targetBigrams of getEntryTitleBigrams(entry)) {
      const dice = computeDice(ctx.queryBigrams, targetBigrams);
      if (dice > ngramScore) {
        ngramScore = dice;
      }
    }
  }
  return ngramScore;
}

function modeBoost(entry: CatalogEntry, ctx: ScoreContext) {
  let modeSkillBoost = 0;
  if (entry.kind === 'skill' && ctx.activeMode?.skillBias) {
    if (ctx.activeMode.skillBias.categories?.includes(entry.category)) {
      modeSkillBoost += 0.8;
    }
    if (ctx.activeMode.skillBias.tags?.some((tag) => entry.tags.includes(tag))) {
      modeSkillBoost += 0.6;
    }
  }
  return modeSkillBoost;
}

/**
 * 计算一个条目的相关性。非空查询既没有精确/前缀命中，BM25 与名称/触发词 N-gram 相似度也都不够时返回 null。
 */
function scoreEntry(entry: CatalogEntry, ctx: ScoreContext): ScoredEntry | null {
  const exactBoost = nameBoost(entry, ctx.queryLower);

  const bm25Score = ctx.bm25.score(`${entry.kind}:${entry.name}`, ctx.queryTokens);
  const ngramScore = titleSimilarity(entry, ctx);
  const modeSkillBoost = modeBoost(entry, ctx);

  let antiPenalty = 0;
  for (const anti of entry.antiTriggers) {
    const antiLower = anti.toLowerCase();
    if (antiLower && ctx.queryLower.includes(antiLower)) {
      antiPenalty += 4.0;
    }
  }
  const affinityBoost = Math.min(2.0, ctx.affinity * 0.6);
  const mutexStickiness = ctx.pinnedWinner === entry.name ? 2.5 : ctx.pinnedWinner ? -1.0 : 0;
  // 有界优先级与默认项微调：不压倒精确命中或强会话惯性，但在相近相关性候选间让 priority / isDefault 真正起到裁决作用。
  const priorityBoost = (entry.isDefault ? 0.5 : 0) + Math.max(-0.5, Math.min(1.0, entry.priority * 0.05));
  const totalScore =
    exactBoost +
    // 长查询累加多个词频分，取对数让互斥偏好仍能区分相关候选。
    Math.log1p(bm25Score) * 1.2 +
    ngramScore * 2.0 +
    modeSkillBoost +
    affinityBoost +
    mutexStickiness +
    priorityBoost -
    antiPenalty;

  // 空 query 时允许按分类/标签列出条目；非空 query 若无精确或 BM25 命中，需较高名称/触发词 N-gram 相似度才入围，防止噪音误召回。
  if (ctx.query && exactBoost === 0 && bm25Score <= 0.05 && ngramScore < 0.25) {
    return null;
  }
  return { entry, score: Number(totalScore.toFixed(3)) };
}

/** 当前模式是否允许使用该条目，以及它在当前分支是否已加载。 */
function modeAccess<TState>(
  entry: CatalogEntry,
  activeMode: ModeDefinition | undefined,
  state: BranchGovernanceState,
  registry: CatalogRegistry<TState>
): Pick<ScoredWithAccess, 'allowedInMode' | 'restrictedReason' | 'loaded'> {
  let allowedInMode = true;
  let restrictedReason: string | undefined;
  if (entry.kind === 'tool') {
    const toolDef = registry.getTool(entry.name);
    if (toolDef) {
      const access = evaluateModeToolAccess(activeMode, toolDef);
      allowedInMode = access.allowed;
      restrictedReason = access.reason;
    }
  } else if (entry.kind === 'skill' && entry.allowedModes?.length && state.activeModeId) {
    if (!entry.allowedModes.includes(state.activeModeId)) {
      allowedInMode = false;
      restrictedReason = `技能 "${entry.name}" 仅限在模式 [${entry.allowedModes.join(', ')}] 下使用。`;
    }
  }
  const loaded =
    entry.kind === 'tool'
      ? entry.visibility === 'direct' || state.loadedTools.has(entry.name)
      : entry.kind === 'skill'
        ? state.loadedSkills.has(entry.name)
        : state.activeModeId === entry.name;
  return { allowedInMode, restrictedReason, loaded };
}

/** 同一互斥组或双向 conflictsWith 只保留分数最高的胜出者，其余折叠为替代项。 */
function foldConflicts(scored: ScoredWithAccess[]): CatalogSearchResultItem[] {
  const winners: CatalogSearchResultItem[] = [];
  const seenMutexGroups = new Map<string, CatalogSearchResultItem>();
  const winnerByName = new Map<string, CatalogSearchResultItem>();
  const blockedByWinner = new Map<string, CatalogSearchResultItem>();

  for (const item of scored) {
    const { entry } = item;
    // 被先选出的胜出者显式冲突屏蔽，或反向声明与已选胜出者冲突（对称冲突）。
    const conflictOwner =
      blockedByWinner.get(entry.name) ?? entry.conflictsWith.map((name) => winnerByName.get(name)).find(Boolean);
    if (conflictOwner) {
      appendAlternative(conflictOwner, entry);
      continue;
    }
    if (entry.mutexGroup && seenMutexGroups.has(entry.mutexGroup)) {
      appendAlternative(seenMutexGroups.get(entry.mutexGroup)!, entry);
      continue;
    }

    const resultItem = toSearchResult(item);
    winners.push(resultItem);
    winnerByName.set(entry.name, resultItem);
    if (entry.mutexGroup) {
      seenMutexGroups.set(entry.mutexGroup, resultItem);
    }
    for (const name of entry.conflictsWith) {
      if (!blockedByWinner.has(name)) {
        blockedByWinner.set(name, resultItem);
      }
    }
  }
  return winners;
}

function toSearchResult(item: ScoredWithAccess): CatalogSearchResultItem {
  const { entry } = item;
  return {
    kind: entry.kind,
    name: entry.name,
    description: entry.description,
    category: entry.category,
    tags: entry.tags,
    score: item.score,
    ...(entry.mutexGroup ? { mutexGroup: entry.mutexGroup } : {}),
    ...(entry.conflictsWith.length ? { conflictsWith: entry.conflictsWith } : {}),
    ...(entry.diffSummary ? { diffSummary: entry.diffSummary } : {}),
    ...(entry.conditions ? { conditions: entry.conditions } : {}),
    loaded: item.loaded,
    allowedInCurrentMode: item.allowedInMode,
    ...(item.restrictedReason ? { restrictedReason: item.restrictedReason } : {}),
    ...(entry.recommendedTools.length ? { recommendedTools: entry.recommendedTools } : {}),
  };
}

function appendAlternative(winner: CatalogSearchResultItem, entry: CatalogEntry): void {
  winner.foldedAlternatives = winner.foldedAlternatives ?? [];
  winner.foldedAlternatives.push({
    name: entry.name,
    ...(entry.diffSummary ? { diffSummary: entry.diffSummary } : {}),
    ...(entry.conditions ? { conditions: entry.conditions } : {}),
  });
}
