import type { ModelSelection, PublicSubagentDefinition, ToolContext, ToolDefinition } from '#agent/protocol/types.ts';
import { toPublicModelSelection } from '#agent/governance/modes/mode-config-schema.ts';
import type { BranchGovernanceState } from '#agent/governance/branch-state.ts';
import type { CatalogRegistry } from '#agent/governance/catalog/registry.ts';
import {
  evaluateModeToolAccess,
  type ModeRegistry,
  resolveModeToolApproval,
} from '#agent/governance/modes/mode-registry.ts';

export const SUBAGENT_TOOL_NAME = 'spawn_subagent';
export const SUBAGENT_TASK_KIND = 'subagent';
export const DEFAULT_SUBAGENT_MAX_DEPTH = 1;
export const DEFAULT_SUBAGENT_ROOT_CONCURRENCY = 8;

export type SubagentApproval<TState> = (
  tool: ToolDefinition<any, TState>,
  input: unknown,
  ctx: ToolContext<TState>
) => boolean | Promise<boolean>;

/** 返回继承的硬禁止原因；允许时返回 undefined。 */
export type SubagentAccess<TState> = (tool: ToolDefinition<any, TState>) => string | undefined;

export interface SubagentPolicy<TState> {
  modeId: string;
  instructions?: string;
  tools: ToolDefinition<any, TState>[];
  model?: ModelSelection;
  fallbackModel?: ModelSelection;
  maxDepth?: number;
  allowDelegation?: boolean;
  getParentApproval?: (sessionId: string) => Promise<SubagentApproval<TState>>;
  getParentAccess?: (sessionId: string) => Promise<SubagentAccess<TState>>;
}

/** 宿主在装配期声明的子代理固定模式与只读直出工具白名单。 */
export interface SubagentConfig {
  id?: string;
  modeId: string;
  toolNames: string[];
  allowDelegation?: boolean;
  maxDepth?: number;
  maxConcurrentPerRoot?: number;
  maxConcurrentPerParent?: number;
  /** 子代理任务工作时限，默认 120 秒，排除人工审批等待。 */
  timeoutMs?: number;
  /** 子代理模型：优先于固定模式的 modelOverride；均未配置时沿用主会话选模。 */
  model?: ModelSelection;
  fallbackModel?: ModelSelection;
}

/** 校验固定模式并连接动态执行策略；装配方须在扩展注册完成后调用 validateTools。 */
export function createSubagentPolicy<TState>(
  options: SubagentConfig,
  registry: CatalogRegistry<TState>,
  modeRegistry: ModeRegistry,
  getBranchState: (sessionId: string) => Promise<BranchGovernanceState>
): SubagentPolicy<TState> & { validateTools(): void } {
  const mode = modeRegistry.get(options.modeId);
  if (!mode) {
    throw new Error(`Unknown subagent mode: ${options.modeId}`);
  }

  const toolNames = [...new Set(options.toolNames)];
  const isSelectable = (tool: ToolDefinition<any, TState> | undefined): tool is ToolDefinition<any, TState> =>
    tool?.readOnly === true &&
    !tool.userInput &&
    !registry.isReservedToolName(tool.name) &&
    ((tool.catalog?.visibility ?? 'direct') === 'direct' ||
      (tool.catalog?.visibility === 'hidden' && tool.catalog.subagentSelectable === true));
  return {
    validateTools() {
      for (const name of toolNames) {
        const tool = registry.getTool(name);
        if (
          !isSelectable(tool) ||
          (modeRegistry.getSource(mode.id) !== 'custom' && !evaluateModeToolAccess(mode, tool).allowed)
        ) {
          throw new Error(`Tool "${name}" is not an allowed read-only subagent tool`);
        }
      }
    },
    modeId: mode.id,
    // 这里使用 getter，让后续修改模式时，提示词、模型和工具权限立即跟随更新。
    get instructions() {
      return modeRegistry.require(options.modeId).rolePrompt;
    },
    get model() {
      return options.model ?? modeRegistry.require(options.modeId).modelOverride; // 均未配置时，由子代理执行层沿用主会话选模
    },
    maxDepth: options.maxDepth, // 委派链允许的最大深度
    allowDelegation: options.allowDelegation ?? true,
    fallbackModel: options.fallbackModel,
    getParentApproval: async (parentId) => {
      const modeId = (await getBranchState(parentId)).activeModeId;
      const parentMode = modeId ? modeRegistry.require(modeId) : undefined;
      return (tool: ToolDefinition<any, TState>, input: unknown, ctx: ToolContext<TState>) =>
        resolveModeToolApproval(parentMode, tool, input, ctx); // 子代理执行工具时仍遵守父会话的审批规则
    },
    getParentAccess: async (parentId) => {
      const modeId = (await getBranchState(parentId)).activeModeId;
      const parentMode = modeId ? modeRegistry.require(modeId) : undefined;
      return (tool) =>
        evaluateModeToolAccess(parentMode, tool, {
          isMetaTool: registry.isReservedToolName(tool.name),
          allowReadOnlyDelegation: tool.name === SUBAGENT_TOOL_NAME,
        }).reason;
    },
    get tools() {
      const currentMode = modeRegistry.require(options.modeId);
      return toolNames.flatMap((name) => {
        const tool = registry.getTool(name);
        if (!isSelectable(tool)) {
          return [];
        }
        return evaluateModeToolAccess(currentMode, tool).allowed ? [tool] : [];
      });
    },
  };
}

/** 将当前子代理策略转换为宿主可查询的公开配置。 */
export function toPublicSubagentDefinition<TState>(
  options: SubagentConfig,
  policy: SubagentPolicy<TState>
): PublicSubagentDefinition {
  const model = policy.model; // 读取当前有效的子代理选模配置
  return {
    id: options.id ?? 'default',
    modeId: options.modeId,
    toolNames: policy.tools.map((tool) => tool.name),
    readOnly: true,
    allowDelegation: options.allowDelegation ?? true,
    maxDepth: options.maxDepth ?? 1,
    maxConcurrentPerParent: options.maxConcurrentPerParent ?? 3,
    maxConcurrentPerRoot: options.maxConcurrentPerRoot ?? 8,
    timeoutMs: options.timeoutMs ?? 120_000,
    ...(model ? { model: toPublicModelSelection(model) } : {}),
    ...(options.fallbackModel ? { fallbackModel: toPublicModelSelection(options.fallbackModel) } : {}),
  };
}
