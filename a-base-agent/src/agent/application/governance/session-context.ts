import type { ModeRegistry } from '#agent/governance/modes/mode-registry.ts';
import type { DomainSummaryCache } from '#agent/governance/catalog/domain-summary-cache.ts';

/**
 * 会话级治理上下文（SessionContext）：
 * 持有每个会话首次冻结的模式清单、能力大纲快照，以及已通知的能力目录版本，
 * 使第 1 层静态系统提示词前缀对活跃会话字节级稳定，库变更只通过第 3 层末尾 Delta 告知。
 * 冻结保证范围为进程存续（不做持久恢复）。
 */
export class SessionContext {
  private readonly frozenModeRosters = new Map<string, string>();
  private readonly notifiedDeltaVersion = new Map<string, number>();
  private readonly sessionInitialSnapshots = new Map<string, { version: number; summaryText: string }>();

  constructor(
    private readonly modeRegistry: ModeRegistry,
    private readonly summaryCache: DomainSummaryCache,
    private readonly maxInlineModes: number
  ) {}

  /** 会话创建时固定其首次看到的模式清单与能力大纲。 */
  lockSession(sessionId: string): void {
    this.getModesRoster(sessionId);
    this.getInitialSnapshot(sessionId);
  }

  /** 会话删除时释放其内存状态。 */
  releaseSession(sessionId: string): void {
    this.frozenModeRosters.delete(sessionId);
    this.notifiedDeltaVersion.delete(sessionId);
    this.sessionInitialSnapshots.delete(sessionId);
  }

  /** 获取或冻结该会话首次看到的模式清单提示词。 */
  getModesRoster(sessionId: string): string {
    const existing = this.frozenModeRosters.get(sessionId);
    if (existing !== undefined) {
      return existing;
    }
    const roster = this.modeRegistry.buildStaticRosterPrompt(this.maxInlineModes);
    this.frozenModeRosters.set(sessionId, roster);
    return roster;
  }

  /** 获取或锁定该会话首次看到的宏观能力大纲快照。 */
  getInitialSnapshot(sessionId: string): { version: number; summaryText: string } {
    const locked = this.sessionInitialSnapshots.get(sessionId);
    if (locked) {
      return locked;
    }
    const current = this.summaryCache.getCurrent();
    const frozen = { version: current.version, summaryText: current.summaryText };
    this.sessionInitialSnapshots.set(sessionId, frozen);
    return frozen;
  }

  getNotifiedVersion(sessionId: string, fallback: number): number {
    return this.notifiedDeltaVersion.get(sessionId) ?? fallback;
  }

  setNotifiedVersion(sessionId: string, version: number): void {
    this.notifiedDeltaVersion.set(sessionId, version);
  }
}
