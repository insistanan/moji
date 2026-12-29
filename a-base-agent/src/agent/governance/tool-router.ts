/**
 * ToolRouter：代理执行与权限校验闸门。
 * 校验目标工具是否在册、非 hidden、已通过 direct 或 catalog_load 激活、且满足当前 Mode toolPolicy。
 */
import type { ToolDefinition } from '#agent/protocol/types.ts';
import type { BranchGovernanceState } from '#agent/governance/branch-state.ts';
import type { CatalogRegistry } from '#agent/governance/catalog/registry.ts';
import { evaluateModeToolAccess, type ModeRegistry } from '#agent/governance/modes/mode-registry.ts';

export class ToolRouter<TState = unknown> {
  private readonly registry: CatalogRegistry<TState>;
  private readonly modeRegistry: ModeRegistry;
  private readonly metaToolNames: Set<string>;

  constructor(registry: CatalogRegistry<TState>, modeRegistry: ModeRegistry, metaToolNames: Set<string> = new Set()) {
    this.registry = registry;
    this.modeRegistry = modeRegistry;
    this.metaToolNames = metaToolNames;
  }

  resolveTarget(
    targetName: string,
    state: BranchGovernanceState
  ): { ok: true; tool: ToolDefinition<any, TState> } | { ok: false; error: string } {
    const tool = this.registry.getTool(targetName);
    if (!tool) {
      return { ok: false, error: `工具 "${targetName}" 未注册或已下线，请通过 catalog_search 查找其他可用能力。` };
    }
    const visibility = tool.catalog?.visibility ?? 'direct';
    if (visibility === 'hidden') {
      return { ok: false, error: `Tool "${targetName}" is hidden and cannot be invoked directly.` };
    }
    if (visibility === 'deferred' && !state.loadedTools.has(targetName)) {
      return {
        ok: false,
        error: `Tool "${targetName}" is not loaded on this branch yet. Call catalog_load(names=["${targetName}"]) or catalog_search(autoLoad=true) first.`,
      };
    }

    const activeMode = state.activeModeId ? this.modeRegistry.require(state.activeModeId) : undefined;
    const access = evaluateModeToolAccess(activeMode, tool, {
      isMetaTool: this.metaToolNames.has(targetName),
    });
    if (!access.allowed) {
      return {
        ok: false,
        error: `${access.reason ?? `Tool "${targetName}" is blocked by current mode.`} Use switch_mode to switch if appropriate.`,
      };
    }

    return { ok: true, tool };
  }
}
