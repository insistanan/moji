/**
 * 模式级工具授权纯函数：不持有状态，供运行时、代理执行与检索阶段共用。
 * - evaluateModeToolAccess：模式 toolPolicy 的允许/禁止裁决；
 * - resolveModeToolApproval：审批严格优先级（模式审批覆写 > 工具自身 requiresApproval）。
 */
import type { ModeDefinition, ToolCatalogMeta, ToolContext, ToolDefinition } from '#agent/protocol/types.ts';

export interface ModeToolAccessCheck {
  allowed: boolean;
  reason?: string;
}

/** 校验指定工具在当前 Mode 的 toolPolicy 下是否允许使用。 */
export function evaluateModeToolAccess<TState = unknown>(
  mode: ModeDefinition | undefined,
  tool: Pick<ToolDefinition<any, TState>, 'name' | 'readOnly' | 'catalog'>,
  options: { isMetaTool?: boolean; allowReadOnlyDelegation?: boolean } = {}
): ModeToolAccessCheck {
  if (!mode?.toolPolicy) {
    return { allowed: true };
  }
  const policy = mode.toolPolicy;
  const meta: ToolCatalogMeta = tool.catalog ?? {};
  const category = meta.category ?? 'general';
  const tags = meta.tags ?? [];

  const modeId = mode.id;
  const denial = explicitDenial();
  if (denial) {
    return denial;
  }

  function explicitDenial(): ModeToolAccessCheck | undefined {
    if (policy.denyTools?.includes(tool.name)) {
      return { allowed: false, reason: `工具 "${tool.name}" 被当前模式 "${modeId}" 明确禁止。` };
    }
    if (policy.denyCategories?.includes(category)) {
      return { allowed: false, reason: `分类 "${category}" 被当前模式 "${modeId}" 禁止。` };
    }
    if (policy.denyTags?.some((t) => tags.includes(t))) {
      return { allowed: false, reason: `工具 "${tool.name}" 命中当前模式 "${modeId}" 禁止的标签策略。` };
    }
  }
  // 保留控制面工具的可达性，但显式禁止策略对元工具仍然生效。
  if (options.isMetaTool) {
    return { allowed: true };
  }
  if (policy.readOnlyOnly && tool.readOnly !== true && !options.allowReadOnlyDelegation) {
    return {
      allowed: false,
      reason: `当前模式 "${mode.id}" 为只读模式，禁止执行非只读工具 "${tool.name}"。`,
    };
  }
  return checkAllowList();

  function checkAllowList(): ModeToolAccessCheck {
    if (policy.allowTools && !policy.allowTools.includes(tool.name)) {
      return { allowed: false, reason: `工具 "${tool.name}" 不在当前模式 "${modeId}" 的允许名单内。` };
    }
    if (policy.allowCategories && !policy.allowCategories.includes(category)) {
      return { allowed: false, reason: `分类 "${category}" 不在当前模式 "${modeId}" 允许范围内。` };
    }
    if (policy.allowTags && !policy.allowTags.some((t) => tags.includes(t))) {
      return { allowed: false, reason: `工具 "${tool.name}" 缺少当前模式 "${modeId}" 要求的功能标签。` };
    }
    return { allowed: true };
  }
}

/** 审批裁决严格优先级（假设已通过 Hard Deny 校验）：模式审批覆写 > 工具自身 requiresApproval(input, ctx)。 */
export function resolveModeToolApproval<TInput = any, TState = unknown>(
  mode: ModeDefinition | undefined,
  tool: ToolDefinition<TInput, TState>,
  input: TInput,
  ctx: ToolContext<TState>
): boolean | Promise<boolean> {
  return (
    resolveModeApprovalOverride(mode, tool.name, input) ??
    (typeof tool.requiresApproval === 'function' ? tool.requiresApproval(input, ctx) : Boolean(tool.requiresApproval))
  );
}

export function resolveModeApprovalOverride(
  mode: ModeDefinition | undefined,
  name: string,
  input: unknown
): boolean | undefined {
  const policy = mode?.approvalPolicy;
  if (policy?.mode === 'always_ask') {
    return !policy.exemptTools?.includes(name);
  }
  if (policy?.mode === 'auto_allow') {
    return Boolean(policy.stillAskTools?.includes(name) || policy.denyTools?.includes(name));
  }
  if (policy?.mode === 'custom') {
    return policy.resolve(name, input);
  }
}

/** 模式的访问硬边界与审批决策；会话档位由工具执行器叠加。 */
export function resolveToolAuthorization<TInput, TState>(
  mode: ModeDefinition | undefined,
  tool: ToolDefinition<TInput, TState>,
  input: TInput,
  options: { isMetaTool?: boolean; allowReadOnlyDelegation?: boolean } = {}
) {
  const access = evaluateModeToolAccess(mode, tool, options);
  if (!access.allowed) {
    return { earlyError: `${access.reason} Use switch_mode to switch if appropriate.` };
  }
  const policy = mode?.approvalPolicy;
  const override = resolveModeApprovalOverride(mode, tool.name, input);
  const forceApproval = override === true && (policy?.mode === 'custom' || policy?.mode === 'auto_allow');
  if (options.isMetaTool) {
    return { forceApproval, needsApproval: forceApproval || undefined };
  }
  return {
    forceApproval,
    needsApproval: override,
    allowSessionAutoApprove: override !== true,
    exemptStrictApproval: policy?.mode === 'always_ask' && policy.exemptTools?.includes(tool.name),
  };
}
