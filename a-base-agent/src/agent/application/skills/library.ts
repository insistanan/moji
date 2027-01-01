import { createHash } from 'node:crypto';
import { analyze, SkillAnalysisError } from './analysis.ts';
import type { ResolvedModelTarget } from '#agent/model/adapter.ts';
import type { ModelSelection } from '#agent/protocol/types.ts';
import { readdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import type { CatalogRegistry } from '#agent/governance/catalog/registry.ts';
import type { ImportedSkillRecord, SkillDefinition, SkillImportAnalysis } from '#agent/protocol/types.ts';
import { AgentServiceError } from '#agent/application/service/service-error.ts';
import { digest, packages, readPackage, type Files } from './packages.ts';

/** Skill 持久存储抽象（可由 SqliteSessionRepository 或内存适配器实现）。 */
export interface SkillStore {
  saveImportedSkills?(records: ImportedSkillRecord[]): Promise<void>;
  saveImportedSkill(record: ImportedSkillRecord): Promise<void>;
  listImportedSkills(): Promise<ImportedSkillRecord[]>;
  deleteImportedSkill?(name: string): Promise<void>;
}
type Entry = ImportedSkillRecord & { library: NonNullable<ImportedSkillRecord['library']> };
type Patch = NonNullable<Entry['library']['manual']>;
type Package = { definition: SkillDefinition; files: Files; source: string };

/** 技能导入结果分类：候选是否成为当前生效内容与是否产生持久化变更分开表达。 */
type SkillImportOutcome = 'created' | 'updated' | 'duplicate' | 'source_added' | 'conflict';

type AuditedSkill = { definition: SkillDefinition; analysis: SkillImportAnalysis };

interface SkillImportResult extends Entry {
  /** 冲突时条目仍为原版本，候选单独携带自身的定义和审计。 */
  candidate: AuditedSkill;
  outcome: SkillImportOutcome;
  /** 候选内容是否成为当前生效内容。 */
  applied: boolean;
  /** 本次操作是否改变持久化数据或目录注册。 */
  changed: boolean;
}

function importResult(
  current: Entry,
  candidate: AuditedSkill,
  outcome: SkillImportOutcome,
  changed: boolean
): SkillImportResult {
  return {
    ...current,
    candidate: { definition: candidate.definition, analysis: candidate.analysis },
    outcome,
    applied: outcome !== 'conflict',
    changed,
  };
}

function effective(entry: Entry) {
  return { ...entry.definition, ...entry.library.manual };
}

async function collectPackages(root: string, prefix: string): Promise<Package[]> {
  const collected: Package[] = [];
  for (const dir of await readdir(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name.startsWith('.')) {
      continue;
    }
    const path = join(root, dir.name);
    if (!(await readdir(path)).includes('SKILL.md')) {
      continue;
    }
    for (const pack of await packages(await readPackage(path))) {
      collected.push({ ...pack, source: prefix + dir.name + '/' + pack.prefix });
    }
  }
  return collected;
}

export function createSkillLibrary(
  registry: CatalogRegistry<any>,
  store: SkillStore | undefined,
  roots: string[],
  resolveModel: (s: ModelSelection) => ResolvedModelTarget = () => {
    throw Error('未配置分析模型');
  }
) {
  const items = new Map<string, Entry>();
  const errors = new Map<string, string>();
  let timer: NodeJS.Timeout | undefined;
  let pending: Promise<void> | undefined;
  let again = false;
  let stopped = false;
  let queue = Promise.resolve();
  function serialize<T>(fn: () => Promise<T>) {
    const job = queue.then(fn);
    // 调用方从 job 收到原始错误，队列仍须允许下一次操作执行。
    queue = job.then(
      () => {},
      () => {}
    );
    return job;
  }
  async function save(...rows: Entry[]) {
    for (const row of rows) {
      row.updatedAt = Date.now();
    }
    if (store && rows.length > 1) {
      if (!store.saveImportedSkills) {
        throw Error('仓储不支持批量修改技能');
      }
      await store.saveImportedSkills(rows);
    } else if (rows.length) {
      await store?.saveImportedSkill(rows[0]);
    }
    for (const row of rows) {
      // 导入回执包含可修改的候选定义和来源，不能与已提交的技能共用对象。
      const saved = structuredClone(row);
      items.set(saved.definition.name, saved);
      if (saved.library.enabled) {
        registry.registerSkill(effective(saved), { deferSummary: true });
      } else {
        registry.removeSkill(saved.definition.name);
      }
    }
  }
  function get(name: string) {
    const row = items.get(name);
    if (!row) {
      throw new AgentServiceError('SKILL_NOT_FOUND', '没有此技能：' + name, 404);
    }
    return structuredClone(row);
  }
  function build(input: Package, previous?: Entry): Entry & AuditedSkill {
    const { definition, files, source } = input;
    const { name } = definition;
    // 最后一个原来源消失时，目录中仍注册着旧版。冲突候选按新技能建档，默认停用。
    if (registry.getTool(name) || (!items.has(name) && registry.getSkill(name))) {
      throw Error('与宿主能力重名：' + name);
    }
    const analysis = registry.analyzeSkillImport(definition);
    if (analysis.security.riskLevel === 'blocked') {
      throw Error('Skill import blocked by static security audit: ' + analysis.security.summary);
    }
    const now = Date.now();
    const local = {
      ...definition,
      category: definition.category || analysis.suggestedCategory,
      tags: definition.tags?.length ? definition.tags : analysis.suggestedTags,
    };

    const enabled = previous?.library.enabled ?? false;
    return {
      definition: local,
      analysis,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
      library: {
        enabled,
        incomplete: !definition.category || !definition.tags?.length,
        manual: previous?.library.manual,
        version: digest(definition, files),
        files,
        sources: [source],
        status: enabled && (!definition.category || !definition.tags?.length) ? 'pending' : undefined,
      },
    };
  }
  async function put(input: Package): Promise<SkillImportResult> {
    const name = input.definition.name;
    const row = items.has(name) ? get(name) : undefined;
    if (row) {
      const lib = row.library;
      const version = digest(input.definition, input.files);
      if (lib.version === version) {
        const candidate = row.analysis ? { definition: row.definition, analysis: row.analysis } : build(input, row);
        if (lib.sources.includes(input.source)) {
          return importResult(row, candidate, 'duplicate', false);
        }
        lib.sources.push(input.source);
        lib.conflicts = lib.conflicts?.filter((c) => c.source !== input.source);
        await save(row);
        return importResult(row, candidate, 'source_added', true);
      }
      const updatesOwnDirectory =
        lib.sources.length === 1 && lib.sources[0] === input.source && input.source.startsWith('dir:');
      if (!updatesOwnDirectory) {
        const conflicts = lib.conflicts ?? [];
        const candidate = build(input, row);
        if (conflicts.some((c) => c.source === input.source && digest(c.definition, c.files) === version)) {
          return importResult(row, candidate, 'conflict', false);
        }
        lib.sources = lib.sources.filter((s) => s !== input.source || !s.startsWith('dir:'));
        lib.conflicts = [...conflicts.filter((c) => c.source !== input.source), input];
        await save(row);
        return importResult(row, candidate, 'conflict', true);
      }
    }
    const entry = build(input, row);
    entry.library.conflicts = row?.library.conflicts;
    await save(entry);
    return importResult(entry, entry, row ? 'updated' : 'created', true);
  }

  function uploadWithResults(files: Files) {
    return serialize(async () => {
      const results: SkillImportResult[] = [];
      for (const p of await packages(files)) {
        results.push(await put({ ...p, source: 'manual:' + digest(p.definition, p.files) }));
      }
      return results;
    });
  }

  async function removeMissingSources(prefix: string, live: ReadonlyMap<string, string>) {
    const retained: string[] = [];
    for (const [name, item] of items) {
      // 同一目录的 SKILL.md 改名时，旧技能也失去了这个来源。
      const keep = (source: string) => !source.startsWith(prefix) || live.get(source) === name;
      const old = item.library;
      if (old.sources.every(keep) && !old.conflicts?.some((c) => !keep(c.source))) {
        continue;
      }
      const row = get(name);
      row.library.sources = old.sources.filter(keep);
      row.library.conflicts = old.conflicts?.filter((c) => keep(c.source));
      if (row.library.sources.length) {
        await save(row);
      } else if (row.library.conflicts?.length) {
        const [next, ...other] = row.library.conflicts;
        const replacement = build(next);
        replacement.library.conflicts = other;
        await save(replacement);
      } else {
        if (store) {
          if (!store.deleteImportedSkill) {
            retained.push(name);
            continue;
          }
          await store.deleteImportedSkill(name);
        }
        items.delete(name);
        registry.removeSkill(name);
      }
    }
    if (retained.length) {
      throw new Error(`当前技能仓储不支持删除，已保留失去全部来源的技能：${retained.join('、')}`);
    }
  }

  async function scan(root: string) {
    const prefix = 'dir:' + resolve(root) + '/';
    const collected = await collectPackages(root, prefix);
    // 读完整个目录后再清理，避免一次读取失败被当成来源消失。
    const live = new Map(collected.map((item) => [item.source, item.definition.name]));
    await serialize(async () => {
      for (const item of collected) {
        await put(item);
      }
      await removeMissingSources(prefix, live);
    });
  }

  function sync() {
    if (pending) {
      again = true;
      return pending;
    }
    pending = (async () => {
      do {
        again = false;
        for (const root of new Set(roots.map((r) => resolve(r)))) {
          try {
            await scan(root);
            errors.delete(root);
          } catch (e) {
            errors.set(root, String(e));
          }
        }
      } while (again && !stopped);
    })().finally(() => {
      pending = undefined;
    });
    return pending;
  }
  function list(query = '', offset = 0, limit = 50) {
    const rows = [...items.values()].filter((r) =>
      [r.definition.name, effective(r).description, ...(effective(r).tags ?? [])]
        .join(' ')
        .toLowerCase()
        .includes(query.toLowerCase())
    );
    return {
      total: rows.length,
      errors: Object.fromEntries(errors),
      items: rows.slice(offset, offset + limit).map((r) => {
        const { instructions, ...meta } = effective(r);
        const { files, conflicts, ...info } = r.library;
        return structuredClone({ ...meta, ...info, conflicts: conflicts?.map((c) => c.source) });
      }),
    };
  }

  const stop = new AbortController();
  let running: Promise<void> | undefined;
  function proposal(model: ModelSelection) {
    const { modelKey, model: name, protocol, baseUrl, contextWindow, maxOutputTokens } = model;
    const channel = { modelKey, name, protocol, baseUrl, contextWindow, maxOutputTokens };
    const jobs = [...items.values()]
      .filter((r) => r.library.status === 'pending')
      .slice(0, 12)
      .map((r) => ({ name: r.definition.name, version: r.library.version }));
    return {
      id: createHash('sha256')
        .update(JSON.stringify([jobs, channel]))
        .digest('hex'),
      jobs,
      model: modelKey ?? name,
      limit: jobs.length,
      running: !!running,
    };
  }
  async function decide(selection: ModelSelection, id: string, approve: boolean) {
    if (running) {
      throw new AgentServiceError('SKILL_ANALYSIS_RUNNING', '技能分析正在进行，请等待当前分析结束', 409);
    }
    const batch = proposal(selection);
    if (id !== batch.id || !batch.limit) {
      throw new AgentServiceError('SKILL_BATCH_CHANGED', '技能分析批次或模型已变化，请刷新提案后重试', 409);
    }
    async function execute() {
      for (const { name, version } of batch.jobs) {
        if (stop.signal.aborted) {
          return;
        }
        const current = () => items.get(name)?.library.version === version;
        const entry = await serialize(async () => {
          if (!current()) {
            return;
          }
          const row = get(name);
          if (row.library.status !== 'pending') {
            return;
          }
          row.library.status = approve ? 'running' : 'declined';
          await save(row);
          return row;
        });
        if (!entry || !approve) {
          continue;
        }
        let result: Awaited<ReturnType<typeof analyze>> | undefined;
        let error = '';
        try {
          const candidates = [...items.values()]
            .filter((c) => c.definition.name !== name && c.definition.category === entry.definition.category)
            .slice(0, 3)
            .map(effective);
          result = await analyze(resolveModel(selection), effective(entry), candidates, stop.signal);
        } catch (e) {
          error = describeAnalysisFailure(name, e);
        }

        await serialize(async () => {
          if (!current()) {
            return;
          }
          const row = get(name);
          if (row.library.status !== 'running') {
            return;
          }
          if (result) {
            const { suggestions, ...fields } = result;
            row.definition = { ...row.definition, ...fields };
            row.library.suggestions = suggestions;
            row.library.status = 'done';
          } else {
            row.library.error = error;
            row.library.status = 'failed';
          }
          await save(row);
        });
      }
    }

    function describeAnalysisFailure(name: string, e: unknown): string {
      if (e instanceof SkillAnalysisError) {
        return e.message;
      }
      if (e instanceof SyntaxError) {
        return '模型未返回合法 JSON';
      }
      console.error('[SkillLibrary] 技能分析失败', name, e instanceof Error ? e.name : typeof e);
      return '技能分析失败，请检查模型配置后重试';
    }
    errors.delete('analysis');
    running = execute().finally(() => {
      running = undefined;
    });
    if (!approve) {
      await running;
    } else {
      void running.catch((error) => {
        console.error('[SkillLibrary] 保存分析结果失败', error instanceof Error ? error.name : typeof error);
        errors.set('analysis', '保存技能分析结果失败，请检查存储后重试');
      });
    }
  }
  return {
    proposal,
    decide,
    async restore() {
      for (const row of (await store?.listImportedSkills()) ?? []) {
        const d = row.definition;
        const library = row.library ?? { enabled: false, sources: ['legacy'], version: digest(d, {}), files: {} };
        if (library.status === 'running') {
          library.status = 'failed';
          library.error = '上次分析中断，请重试';
        }
        items.set(d.name, { ...row, library });
        if (library.enabled) {
          registry.registerSkill({ ...d, ...library.manual }, { skipSummary: true });
        }
      }
    },
    start(interval = 60000) {
      if (!roots.length) {
        return;
      }
      void sync();
      if (interval > 0) {
        timer = setInterval(sync, interval);
        timer.unref();
      }
    },
    async close() {
      stopped = true;
      stop.abort();
      await running;
      clearInterval(timer);
      await pending;
      await queue;
    },
    sync,
    list,
    get,
    counts() {
      let enabled = 0;
      for (const { library } of items.values()) {
        if (library.enabled) {
          enabled++;
        }
      }
      return { imported: items.size, enabled };
    },
    enabled: (mode: string | null) =>
      structuredClone(
        registry.listSkills().filter((s) => !s.allowedModes?.length || s.allowedModes.includes(mode ?? ''))
      ),
    importSkill: (definition: SkillDefinition) =>
      serialize(() => put({ definition, files: {}, source: 'conversation' })),
    uploadWithResults,
    upload: async (files: Files) => (await uploadWithResults(files)).map((result) => result.definition.name),
    update: (names: string[], change: { enabled?: boolean; manual?: Patch; retry?: boolean; use?: string }) =>
      serialize(async () => {
        const changes: Entry[] = [];
        for (let row of [...new Set(names)].map(get)) {
          if (change.use) {
            const next = row.library.conflicts?.find((c) => c.source === change.use);
            if (!next) {
              throw new AgentServiceError('SKILL_CONFLICT_NOT_FOUND', '未找到冲突版本', 404);
            }
            row = build(next, row);
          }
          const lib = row.library;
          if (change.manual) {
            lib.manual = { ...lib.manual, ...change.manual };
          }
          if (change.enabled !== undefined) {
            lib.enabled = change.enabled;
            if (lib.enabled && !lib.status && lib.incomplete) {
              lib.status = 'pending';
            }
            if (!lib.enabled && lib.status === 'pending') {
              delete lib.status;
            }
          }
          if (change.retry) {
            lib.status = 'pending';
            delete lib.error;
          }
          changes.push(row);
        }
        await save(...changes);
      }),
  };
}
export type SkillLibrary = ReturnType<typeof createSkillLibrary>;
