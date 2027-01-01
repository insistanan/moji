import type { SkillDefinition, SkillImportAnalysis, SkillSecurityReport } from '#agent/protocol/types.ts';
import { auditSkillSecurity } from '#agent/governance/security-audit.ts';
import type { CatalogEntry } from './entries.ts';
import { computeJaccard, computeTextSimilarity, tokenizeHybrid } from '#agent/core/text-similarity.ts';

function normalizeTags(tags: string[]): string[] {
  return Array.from(new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean))).slice(0, 12);
}

function extractCandidateTags(skill: SkillDefinition): string[] {
  return tokenizeHybrid(`${skill.name} ${skill.description}`).slice(0, 6);
}

function inferBestCategory(candidate: SkillDefinition, existing: CatalogEntry[]): string {
  const byCategory = new Map<string, string[]>();
  for (const entry of existing) {
    let corpus = byCategory.get(entry.category);
    if (!corpus) {
      corpus = [entry.category];
      byCategory.set(entry.category, corpus);
    }
    corpus.push(entry.name, ...entry.tags, entry.description);
  }
  const candText = `${candidate.name} ${candidate.description} ${(candidate.tags ?? []).join(' ')}`;
  let bestCat = 'general';
  let bestScore = 0;
  for (const [cat, corpus] of byCategory) {
    const sim = computeTextSimilarity(candText, corpus.join(' '));
    if (sim > bestScore) {
      bestScore = sim;
      bestCat = cat;
    }
  }
  return bestScore >= 0.18 ? bestCat : 'general';
}

function assessConflict(
  candidate: SkillDefinition,
  other: CatalogEntry,
  normalizedCat: string,
  tagSim: number,
  combinedSim: number
): SkillImportAnalysis['conflicts'][number] | undefined {
  const explicitConflict =
    candidate.conflictsWith?.includes(other.name) ||
    other.conflictsWith.includes(candidate.name) ||
    (Boolean(candidate.mutexGroup) && candidate.mutexGroup === other.mutexGroup);
  const common = {
    kind: other.kind === 'tool' ? ('tool' as const) : ('skill' as const),
    name: other.name,
    category: other.category,
    similarity: combinedSim,
  };
  if (explicitConflict) {
    return { ...common, relation: 'explicit_conflict', reason: `显式声明了互斥组或 conflictsWith 冲突。` };
  }
  if (combinedSim >= 0.72) {
    return {
      ...common,
      relation: 'duplicate_candidate',
      reason: `名称/描述/标签高度重叠（相似度 ${(combinedSim * 100).toFixed(0)}%），疑似重复或升级替代版本。`,
    };
  }
  if (combinedSim >= 0.42 || (other.category === normalizedCat && tagSim >= 0.4)) {
    return {
      ...common,
      relation: 'mutex_candidate',
      reason: `同领域功能相近（相似度 ${(combinedSim * 100).toFixed(0)}%），建议归入同一 mutexGroup 避免检索时随机摇摆。`,
    };
  }
  if (combinedSim >= 0.25) {
    return {
      ...common,
      relation: 'similar',
      reason: `存在一定语义/标签交叠（相似度 ${(combinedSim * 100).toFixed(0)}%）。`,
    };
  }
}

/**
 * skill_import 入库分析流水线（纯函数，无副作用）：
 * 1) 运行确定性静态安全审计；
 * 2) 按同分类/同标签局部切片拉取现有项（避免全库扫描爆炸），计算相似度、重复与互斥候选。
 */
export function analyzeSkillImport(candidate: SkillDefinition, entries: CatalogEntry[]): SkillImportAnalysis {
  const security: SkillSecurityReport = auditSkillSecurity(candidate);
  const existingEntries = entries.filter((e) => (e.kind === 'skill' || e.kind === 'tool') && e.name !== candidate.name);

  const normalizedCat = candidate.category?.trim() || inferBestCategory(candidate, existingEntries);
  const candidateTags = normalizeTags(candidate.tags ?? extractCandidateTags(candidate));

  // 局部切片：优先只对比同分类或至少有 1 个重合标签的既有项（无交集时兜底对比前 20 条）
  const candidateTagSet = new Set(candidateTags);
  const categoryLower = normalizedCat.toLowerCase();
  const localSlice = existingEntries.filter(
    (e) => e.category.toLowerCase() === categoryLower || e.tags.some((t) => candidateTagSet.has(t.toLowerCase()))
  );
  const comparePool = localSlice.length > 0 ? localSlice : existingEntries.slice(0, 20);

  const candText = `${candidate.name} ${candidate.description} ${candidate.conditions ?? ''}`;
  const conflicts: SkillImportAnalysis['conflicts'] = [];
  let suggestedMutexGroup = candidate.mutexGroup;

  for (const other of comparePool) {
    const textSim = computeTextSimilarity(candText, `${other.name} ${other.description}`);
    const tagSim = computeJaccard(candidateTags, other.tags);
    const toolSim = computeJaccard(candidate.recommendedTools ?? [], other.recommendedTools);
    const combinedSim = Number((0.55 * textSim + 0.3 * tagSim + 0.15 * toolSim).toFixed(3));
    const conflict = assessConflict(candidate, other, normalizedCat, tagSim, combinedSim);
    if (!conflict) {
      continue;
    }
    conflicts.push(conflict);
    if (!suggestedMutexGroup) {
      suggestedMutexGroup = suggestMutexGroup(conflict, other, normalizedCat);
    }
  }

  conflicts.sort((a, b) => b.similarity - a.similarity);
  return {
    suggestedCategory: normalizedCat,
    suggestedTags: candidateTags,
    ...(suggestedMutexGroup ? { suggestedMutexGroup } : {}),
    conflicts: conflicts.slice(0, 8),
    security,
  };
}

function suggestMutexGroup(conflict: SkillImportAnalysis['conflicts'][number], other: CatalogEntry, category: string) {
  if (conflict.relation === 'explicit_conflict' && other.mutexGroup) {
    return other.mutexGroup;
  }
  if (conflict.relation === 'mutex_candidate') {
    return other.mutexGroup ?? `slot:${category}`;
  }
}
