import { buildCatalogIndex } from '#agent/prompts/governance/catalog.ts';
import { createHash } from 'node:crypto';
import type { CatalogEntry } from './entries.ts';

/** 宏观领域大纲缓存快照。 */
export interface DomainSummarySnapshot {
  version: number;
  hash: string;
  summaryText: string;
  categories: Array<{ category: string; count: number; sampleKeywords: string[] }>;
  updatedAt: number;
}

/**
 * 宏观领域大纲缓存（DomainSummaryCache）：
 * Skill / Tool 增删后防抖或异步刷新，供新会话冻结进第 1 层静态前缀；
 * 只管理全局内容快照、哈希与版本，不持有任何会话维度状态（会话级冻结见 application/governance/session-context.ts）。
 */
export class DomainSummaryCache {
  private started = 0;
  private version = 1;
  private snapshot: DomainSummarySnapshot;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(initialEntries: CatalogEntry[] = []) {
    this.snapshot = this.computeSnapshot(initialEntries, this.version);
  }

  getCurrent(): DomainSummarySnapshot {
    return this.snapshot;
  }

  getVersion(): number {
    return this.version;
  }

  /** 立即重算（通常在批量注册完成后调用）。 */
  recomputeNow(entries: CatalogEntry[], forceVersion = false): DomainSummarySnapshot {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.started = 0;
    const next = this.computeSnapshot(entries, this.version + 1);
    if (forceVersion || next.hash !== this.snapshot.hash) {
      this.version += 1;
      this.snapshot = { ...next, version: this.version };
    }
    return this.snapshot;
  }

  /** 防抖后台刷新（供导入/注销高频变更时异步概括大类，不阻塞前台调用）。 */
  scheduleRecompute(getEntries: () => CatalogEntry[], delayMs = 300): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.started ||= Date.now();
    this.debounceTimer = setTimeout(
      () => {
        this.debounceTimer = null;
        try {
          this.recomputeNow(getEntries());
        } catch (error) {
          console.error('技能摘要刷新失败', error);
        }
      },
      Math.max(0, Math.min(delayMs, this.started + 1000 - Date.now()))
    );
    this.debounceTimer.unref?.();
  }

  dispose(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private computeSnapshot(entries: CatalogEntry[], version: number): DomainSummarySnapshot {
    // 概括模式、技能和 deferred 工具；hidden 工具不进入公开摘要。
    const discoverable = entries.filter(
      (e) => e.kind === 'skill' || (e.kind === 'tool' && e.visibility === 'deferred')
    );

    const byCat = new Map<string, CatalogEntry[]>();
    for (const item of discoverable) {
      const cat = item.category || 'general';
      const list = byCat.get(cat) ?? [];
      list.push(item);
      byCat.set(cat, list);
    }

    const categories = Array.from(byCat.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([category, list]) => {
        const kwCounts = new Map<string, number>();
        for (const item of list) {
          for (const tag of item.tags) {
            kwCounts.set(tag, (kwCounts.get(tag) ?? 0) + 1);
          }
        }
        const sampleKeywords = Array.from(kwCounts.entries())
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 3)
          .map(([tag]) => tag);
        return { category, count: list.length, sampleKeywords };
      });

    const summaryText = buildCatalogIndex(discoverable.length, categories.slice(0, 16)).slice(0, 1200);

    const hash = createHash('sha256').update(summaryText).digest('hex');

    return { version, hash, summaryText, categories, updatedAt: Date.now() };
  }
}
