import { buildActiveModePrompt } from '#agent/prompts/governance/modes.ts';
import { buildActiveSkillsPrompt, buildLoadedToolsPrompt } from '#agent/prompts/governance/catalog.ts';
/**
 * 分支感知的治理状态归约器（BranchStateReducer）：
 * 绝不在内存里维护跨分支污染的全局集合；
 * 每次运行时从当前分支完整历史中的受信记录还原状态，模型摘要不参与权限裁决。
 */
import type { InternalMessage } from '#agent/protocol/types.ts';
import type { ModeRegistry } from '#agent/governance/modes/mode-registry.ts';
import type { GovernanceDeltaPayload } from '#agent/protocol/types.ts';
import type { CatalogRegistry } from '#agent/governance/catalog/registry.ts';

/** 分支实时归约出的治理状态（按消息树分支实时计算，天然隔离分支切换）。 */
export interface BranchGovernanceState {
  activeModeId: string | null;
  loadedTools: Set<string>;
  loadedSkills: Map<string, { name: string; category: string; instructions: string; mutexGroup?: string }>;
  /** 按 modeId 分桶的热能力偏好计数：{ [modeId]: { [itemName]: score } } */
  affinityByMode: Map<string, Map<string, number>>;
  /** 每个互斥组在各模式下当前锁定的胜出者：{ [modeId]: { [mutexGroup]: itemName } } */
  mutexWinnerByMode: Map<string, Map<string, string>>;
  /** 已在该分支知晓的最后 catalogVersion（用于决定是否发 Delta 提示） */
  seenCatalogVersion: number | null;
  modeSwitchesInLatestRun: number;
}

export class BranchStateReducer {
  private readonly registry: CatalogRegistry<any>;
  private readonly modeRegistry: ModeRegistry;

  constructor(registry: CatalogRegistry<any>, modeRegistry: ModeRegistry) {
    this.registry = registry;
    this.modeRegistry = modeRegistry;
  }

  /** 删除配置时只需判断分支最终选择的 ID，允许检查引用已缺失的分支。 */
  getBranchModeId(messages: InternalMessage[]): string | null {
    let modeId = this.modeRegistry.getDefaultModeId();
    for (const { delta, toolName } of this.readDeltas(messages)) {
      if (toolName !== 'call_loaded_tool' && delta.activeModeId !== undefined) {
        modeId = delta.activeModeId;
      }
    }
    return modeId;
  }

  reduceFromBranch(
    messages: InternalMessage[],
    options: { activeRunId?: string; lockedModeId?: string } = {}
  ): BranchGovernanceState {
    const state = this.replayBranch(messages, options);
    if (state.activeModeId !== null) {
      this.modeRegistry.require(state.activeModeId);
    }
    return state;
  }

  private replayBranch(
    messages: InternalMessage[],
    options: { activeRunId?: string; lockedModeId?: string }
  ): BranchGovernanceState {
    const state: BranchGovernanceState = {
      activeModeId: options.lockedModeId ?? this.modeRegistry.getDefaultModeId(),
      loadedTools: new Set(),
      loadedSkills: new Map(),
      affinityByMode: new Map(),
      mutexWinnerByMode: new Map(),
      seenCatalogVersion: null,
      modeSwitchesInLatestRun: 0,
    };
    // 沿激活分支顺序回放内核提交的治理记录。
    for (const { delta, toolName, runId } of this.readDeltas(messages)) {
      if (toolName === 'call_loaded_tool') {
        for (const usedTool of delta.loadedTools ?? []) {
          this.recordAffinity(state, usedTool);
        }
        continue;
      }

      this.applyDelta(
        state,
        options.lockedModeId !== undefined ? { ...delta, activeModeId: undefined } : delta,
        options.activeRunId
      );
      if (toolName === 'switch_mode' && options.activeRunId && runId === options.activeRunId) {
        state.modeSwitchesInLatestRun += 1;
      }
    }
    for (const name of state.loadedSkills.keys()) {
      const modes = this.registry.getSkill(name)?.allowedModes;
      if (modes?.length && !modes.includes(state.activeModeId ?? '')) {
        state.loadedSkills.delete(name);
      }
    }
    return state;
  }

  private *readDeltas(messages: InternalMessage[]) {
    for (const message of messages) {
      if (message.role !== 'tool') {
        continue;
      }
      for (const block of message.content) {
        if (block.type !== 'tool_result' || block.isError || !block.governanceDelta) {
          continue;
        }
        yield { delta: block.governanceDelta, toolName: block.toolName, runId: message.runId };
      }
    }
  }

  private applyDelta(state: BranchGovernanceState, delta: GovernanceDeltaPayload, runId?: string): void {
    if (delta.activeModeId !== undefined) {
      state.activeModeId = delta.activeModeId;
    }
    if (delta.seenCatalogVersion !== undefined) {
      state.seenCatalogVersion = delta.seenCatalogVersion;
    }
    const modeBucket = state.activeModeId ?? '__default__';

    if (delta.loadedTools?.length) {
      for (const name of delta.loadedTools) {
        state.loadedTools.add(name);
        this.recordAffinity(state, name);
        const tool = this.registry.getTool(name);
        const mutexGroup = tool?.catalog?.mutexGroup;
        if (mutexGroup) {
          this.pinMutexWinner(state, modeBucket, mutexGroup, name);
        }
      }
    }
    if (delta.loadedSkills?.length) {
      for (const s of delta.loadedSkills) {
        const skillDef = this.registry.getSkill(s.name, runId);
        if (!skillDef) {
          continue;
        }
        state.loadedSkills.set(s.name, {
          name: s.name,
          category: skillDef.category ?? s.category,
          instructions: skillDef.instructions,
          mutexGroup: skillDef.mutexGroup ?? s.mutexGroup,
        });
        this.recordAffinity(state, s.name);
        const mg = skillDef.mutexGroup ?? s.mutexGroup;
        if (mg) {
          this.pinMutexWinner(state, modeBucket, mg, s.name);
        }
      }
    }
  }

  private recordAffinity(state: BranchGovernanceState, itemName: string): void {
    const modeBucket = state.activeModeId ?? '__default__';
    let map = state.affinityByMode.get(modeBucket);
    if (!map) {
      map = new Map<string, number>();
      state.affinityByMode.set(modeBucket, map);
    }
    // 软衰减：每次记录新使用，其他同模式计数略微衰减，当前项 +1，避免永久死锁
    for (const [key, val] of map.entries()) {
      if (key !== itemName) {
        const decayed = Number((val * 0.85).toFixed(3));
        if (decayed < 0.05) {
          map.delete(key);
        } else {
          map.set(key, decayed);
        }
      }
    }
    map.set(itemName, Number(((map.get(itemName) ?? 0) + 1).toFixed(3)));
  }

  private pinMutexWinner(state: BranchGovernanceState, modeBucket: string, mutexGroup: string, name: string): void {
    let map = state.mutexWinnerByMode.get(modeBucket);
    if (!map) {
      map = new Map<string, string>();
      state.mutexWinnerByMode.set(modeBucket, map);
    }
    map.set(mutexGroup, name);
  }

  /** 生成可放入末尾动态上下文或 Compaction 摘要锚点的治理状态说明。 */
  formatTailGovernanceContext(
    state: BranchGovernanceState,
    options: { includeSkillInstructions?: boolean; catalogDeltaNotice?: string; includeCatalog?: boolean } = {}
  ): string {
    const parts: string[] = [];
    const activeMode = state.activeModeId ? this.modeRegistry.require(state.activeModeId) : undefined;
    if (activeMode) {
      parts.push(buildActiveModePrompt(activeMode));
    }
    if (options.includeCatalog === false) {
      if (options.catalogDeltaNotice) {
        parts.push(options.catalogDeltaNotice);
      }
      return parts.join('\n\n');
    }
    if (state.loadedSkills.size > 0) {
      parts.push(
        buildActiveSkillsPrompt(Array.from(state.loadedSkills.values()), Boolean(options.includeSkillInstructions))
      );
    }
    const availableTools = Array.from(state.loadedTools).filter((name) => {
      const tool = this.registry.getTool(name);
      return tool && tool.catalog?.visibility !== 'hidden';
    });
    if (availableTools.length > 0) {
      parts.push(buildLoadedToolsPrompt(availableTools));
    }
    if (options.catalogDeltaNotice) {
      parts.push(options.catalogDeltaNotice);
    }
    return parts.join('\n\n');
  }
}

const GOVERNANCE_MARKER_PREFIX = '[GOVERNANCE_DELTA]';
const GOVERNANCE_MARKER_REGEX = /\[GOVERNANCE_DELTA\]([\s\S]*?)\[\/GOVERNANCE_DELTA\]/g;

/** 清理历史摘要中的治理标记。权限只从消息树的结构化事实恢复。 */
export function stripGovernanceMarkers(text: string): string {
  if (!text.includes(GOVERNANCE_MARKER_PREFIX)) {
    return text;
  }
  GOVERNANCE_MARKER_REGEX.lastIndex = 0;
  return text
    .replace(GOVERNANCE_MARKER_REGEX, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
