import { buildModeSwitchResult } from '#agent/prompts/governance/modes.ts';
/**
 * 动态模式切换元工具（switch_mode）：
 * 默认切换前需用户审批，支持同模式短路、未知模式纠错与单次 run 防乒乓切换上限。
 */
import { z } from 'zod';
import type { ToolDefinition } from '#agent/protocol/types.ts';
import { defineTool } from '#agent/tools/define-tool.ts';
import { recordGovernanceDelta } from '#agent/core/governance-output.ts';
import type { BranchGovernanceState } from '#agent/governance/branch-state.ts';
import type { ModeRegistry } from '#agent/governance/modes/mode-registry.ts';
import { META_CATALOG } from './presets.ts';

export interface SwitchModeToolDeps {
  modeRegistry: ModeRegistry;
  getBranchState: (sessionId: string, runId?: string) => BranchGovernanceState | Promise<BranchGovernanceState>;
  confirmBeforeModeSwitch?: boolean;
  maxModeSwitchesPerRun?: number;
}

export function createSwitchModeTool<TState = unknown>(deps: SwitchModeToolDeps): ToolDefinition<any, TState> {
  const maxSwitches = deps.maxModeSwitchesPerRun ?? 2;
  const defaultConfirm = deps.confirmBeforeModeSwitch ?? true;

  return defineTool<any, TState>({
    name: 'switch_mode',
    description: '申请切换当前分支模式。',
    schema: z.object({
      targetMode: z.string().trim().min(1).describe('目标模式 ID'),
      reason: z.string().trim().min(1).max(300).describe('切换理由'),
    }),
    concurrencySafe: false,
    allowSessionAutoApprove: false,
    requiresApproval: async (input, ctx) => {
      const state = await deps.getBranchState(ctx.sessionId, ctx.runId);
      if (state.activeModeId === input.targetMode) {
        return false;
      }
      if (state.modeSwitchesInLatestRun >= maxSwitches) {
        return false;
      }
      const target = deps.modeRegistry.get(input.targetMode);
      if (!target) {
        return false;
      }
      if (!defaultConfirm || target.confirmBeforeSwitch === false) {
        return false;
      }
      return true;
    },
    catalog: META_CATALOG,
    async execute(input, ctx) {
      const state = await deps.getBranchState(ctx.sessionId, ctx.runId);
      const target = deps.modeRegistry.get(input.targetMode);
      if (!target) {
        const available = deps.modeRegistry
          .list()
          .map((m) => `${m.id} (${m.name})`)
          .join(', ');
        return ctx.result.error(`Unknown mode "${input.targetMode}". Available modes: ${available || 'none'}`);
      }
      if (state.activeModeId === target.id) {
        return ctx.result.text(`Already operating in mode "${target.id}" (${target.name}).`);
      }
      if (state.modeSwitchesInLatestRun >= maxSwitches) {
        return ctx.result.error(
          `Mode switch limit (${maxSwitches}) reached in this run to prevent oscillation. Continue in "${state.activeModeId}" or ask the user to switch manually.`
        );
      }

      const fromModeId = state.activeModeId;
      const output = ctx.result.text(buildModeSwitchResult(fromModeId, target, input.reason));
      return recordGovernanceDelta(output, {
        activeModeId: target.id,
        modeSwitch: { fromModeId, toModeId: target.id, reason: input.reason },
      });
    },
  });
}
