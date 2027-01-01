import { getToolIdentity } from '#agent/core/tool-identity.ts';
import type { ResolvedModelTarget } from '#agent/model/adapter.ts';
import type { AgentEvent, InternalMessage, ModelSelection, SkillDefinition } from '#agent/protocol/types.ts';
import type { AgentRuntimeConfig } from '#agent/runtime/loop/runtime-config.ts';
import {
  auditSkillSecurity,
  type BranchGovernanceState,
  type BranchStateReducer,
  type CatalogRegistry,
  getMetaToolNames,
  evaluateModeToolAccess,
  type ModeRegistry,
  resolveToolAuthorization,
} from '#agent/governance/index.ts';
import { buildBaseSystemPrompt } from '#agent/prompts/kernel/base.ts';
import { buildCatalogDeltaNotice } from '#agent/prompts/governance/catalog.ts';
import { SUBAGENT_TOOL_NAME, type SubagentPolicy } from '#agent/application/subagents/policy.ts';
import type { SessionContext } from '#agent/application/governance/session-context.ts';
import type { CreateAgentKernelConfig } from './kernel-config.ts';
import type { ExtensionToolAuthorizer } from './extension-contracts.ts';

interface KernelRuntimeDependencies<TState> {
  registry: CatalogRegistry<TState>;
  modeRegistry: ModeRegistry;
  loader: BranchStateReducer;
  catalogEnabled: boolean;
  staticDirectTools: AgentRuntimeConfig<TState>['tools'];
  getBranchState: (sessionId: string, activeRunId?: string) => Promise<BranchGovernanceState>;
  sessionContext: SessionContext;
  notify: (sessionId: string, event: AgentEvent<TState>) => Promise<void>;
  resolveModel: (selection: ModelSelection) => ResolvedModelTarget;
  subagentPolicy?: SubagentPolicy<TState>;
  authorizers: ExtensionToolAuthorizer<TState>[];
}

/** 运行时治理绑定；静态前缀和动态尾区分开生成以保持缓存稳定。 */
export function createKernelRuntime<TState>(
  config: CreateAgentKernelConfig<TState>,
  deps: KernelRuntimeDependencies<TState>
): Omit<AgentRuntimeConfig<TState>, 'adapter' | 'model' | 'repo' | 'approvalHandler' | 'eventBus' | 'publishEvent'> {
  const { modeRegistry, catalogEnabled, staticDirectTools, getBranchState, sessionContext, notify, resolveModel } =
    deps;
  const toolNames = new Set(staticDirectTools.map((tool) => tool.name));
  const basePromptText =
    config.baseSystemPrompt?.trim() ||
    buildBaseSystemPrompt({
      catalog: catalogEnabled,
      modeSwitch: toolNames.has('switch_mode'),
      tasks: toolNames.has('task_list'),
      subagents: toolNames.has(SUBAGENT_TOOL_NAME),
      questions: config.governance?.enableQuestions,
    });
  return {
    ...config.runtimeOptions,
    tools: staticDirectTools,
    // 第 1 层静态前缀：启动/首轮即按 sessionId 锁死宏观大纲与模式清单，老会话永不回改
    buildSystemPrompts: (_state, customPrompt, meta) => {
      const sessionId = meta?.sessionId ?? '__default__';
      const lockedCatalog = sessionContext.getInitialSnapshot(sessionId);
      const sections = [
        customPrompt?.trim() || basePromptText,
        catalogEnabled ? lockedCatalog.summaryText : undefined,
        sessionContext.getModesRoster(sessionId),
      ].filter(Boolean);
      return [{ text: sections.join('\n\n'), cacheControl: 'ephemeral' }];
    },
    // 第 3 层末尾动态注入：状态、活跃模式规约、已加载技能与目录变更提示全部置于末尾
    buildDynamicContext: async (state, meta) => await buildDynamicContext(config, deps, state, meta),
    // 按当前分支激活模式的 modelOverride 在每轮动态切换上游模型
    resolveTurnModel: async ({ sessionId, runId }) => {
      if (modeRegistry.list().length === 0) {
        return undefined;
      }
      const branchState = await getBranchState(sessionId, runId);
      const activeMode = branchState.activeModeId ? modeRegistry.require(branchState.activeModeId) : undefined;
      if (!activeMode?.modelOverride) {
        return undefined;
      }
      return resolveModel(activeMode.modelOverride);
    },
    metaToolNames: getMetaToolNames(config.governance?.enableQuestions),
    authorizeTool: async (req) => {
      const base: Exclude<
        Awaited<ReturnType<NonNullable<AgentRuntimeConfig<TState>['authorizeTool']>>>,
        void
      > = await resolveKernelToolExecution(deps, req);
      if (base.earlyError) {
        return base;
      }
      let claimed = false;
      for (const authorize of deps.authorizers) {
        const restriction = await authorize(req);
        if (!restriction) {
          continue;
        }
        claimed = true;
        if (restriction.earlyError) {
          return { earlyError: restriction.earlyError };
        }
        if (restriction.needsApproval === true) {
          base.needsApproval = true;
        }
        if (restriction.forceApproval === true) {
          base.forceApproval = true;
        }
        if (restriction.allowSessionAutoApprove === false) {
          base.allowSessionAutoApprove = false;
        }
      }
      if (req.tool.catalog?.sessionGated && !claimed) {
        return { earlyError: 'Session-gated tool has no authorizer' };
      }
      return base;
    },
    checkToolAvailability: async (tool, runTools, { sessionId, runId }) => {
      // 入口与真实目标分别校验访问权限；审批策略仅对解析后的目标求值一次。
      const state = await getBranchState(sessionId, runId);
      const mode = state.activeModeId ? modeRegistry.require(state.activeModeId) : undefined;
      const access = evaluateModeToolAccess(mode, tool, {
        isMetaTool: deps.registry.isReservedToolName(tool.name),
        allowReadOnlyDelegation: tool.name === SUBAGENT_TOOL_NAME && Boolean(deps.subagentPolicy),
      });
      if (!access.allowed) {
        return access.reason;
      }
      const current = deps.registry.getTool(tool.name);
      if (!current) {
        return `工具 "${tool.name}" 已下线，请改用其他可用能力。`;
      }
      if (current !== getToolIdentity(tool)) {
        return `工具 "${tool.name}" 已更新，请重新加载；直出工具在下次运行可用。`;
      }
      if ((tool.catalog?.visibility ?? 'direct') === 'direct' && runTools.get(tool.name) !== current) {
        return `直出工具 "${tool.name}" 不在本次运行的工具列表中，可在下次运行使用。`;
      }
    },
    // 分支级治理记录已写入权威消息树后，才发布模式切换事实（不早于提交）。
    // 技能导入是全局配置变更，其 skill_imported 事实在导入用例提交成功后立即发布，不经过此处。
    onGovernanceCommitted: async ({ sessionId, runId, message }) =>
      await publishCommittedGovernance(notify, sessionId, runId, message),
  };
}

/** 末尾动态上下文：目录版本变化时补变更提示，并在首次观察到新版本时发 catalog_delta。 */
async function buildDynamicContext<TState>(
  config: CreateAgentKernelConfig<TState>,
  deps: KernelRuntimeDependencies<TState>,
  state: TState,
  meta: { sessionId: string; runId: string; turnIndex: number; summary?: string | null } | undefined
): Promise<string | null> {
  const chunks: string[] = [];
  if (meta?.sessionId) {
    const governance = await buildGovernanceContext(config, deps, meta);
    if (governance) {
      chunks.push(governance);
    }
  }
  const hostDynamic = await config.buildDynamicContext?.(state, meta);
  if (hostDynamic?.trim()) {
    chunks.push(hostDynamic.trim());
  }
  return chunks.length > 0 ? chunks.join('\n\n') : null;
}

async function buildGovernanceContext<TState>(
  config: CreateAgentKernelConfig<TState>,
  deps: KernelRuntimeDependencies<TState>,
  meta: { sessionId: string; runId: string; summary?: string | null }
) {
  const { registry, modeRegistry, loader, catalogEnabled, getBranchState, sessionContext, notify } = deps;
  const { sessionId } = meta;
  const lockedSnapshot = sessionContext.getInitialSnapshot(sessionId);
  const currentSnapshot = registry.summaryCache.getCurrent();
  const governanceInert =
    !catalogEnabled &&
    modeRegistry.list().length === 0 &&
    registry.listSkills().length === 0 &&
    currentSnapshot.version === lockedSnapshot.version;
  if (governanceInert) {
    return;
  }
  const branchState = await getBranchState(sessionId, meta.runId);
  // 分支记录的版本不能超前于当前目录，否则按会话锁定的版本算。
  const knownVersion =
    branchState.seenCatalogVersion !== null && branchState.seenCatalogVersion <= currentSnapshot.version
      ? Math.max(lockedSnapshot.version, branchState.seenCatalogVersion)
      : lockedSnapshot.version;

  let catalogDeltaNotice = await notifyCatalogChange();
  async function notifyCatalogChange() {
    if (currentSnapshot.version <= knownVersion) {
      return;
    }
    const notice = catalogEnabled
      ? buildCatalogDeltaNotice(knownVersion, currentSnapshot.version, currentSnapshot.summaryText)
      : undefined;
    const prevEmitted = sessionContext.getNotifiedVersion(sessionId, lockedSnapshot.version);
    if (prevEmitted < currentSnapshot.version) {
      sessionContext.setNotifiedVersion(sessionId, currentSnapshot.version);
      await notify(sessionId, {
        type: 'catalog_delta',
        sessionId,
        fromVersion: knownVersion,
        toVersion: currentSnapshot.version,
        summary: currentSnapshot.summaryText,
      });
    }
    return notice;
  }
  if (currentSnapshot.version > lockedSnapshot.version) {
    const latestRoster = modeRegistry.buildStaticRosterPrompt(
      catalogEnabled ? (config.governance?.maxInlineModes ?? 8) : Infinity
    );
    if (latestRoster !== sessionContext.getModesRoster(sessionId)) {
      catalogDeltaNotice = [catalogDeltaNotice, latestRoster].filter(Boolean).join('\n\n');
    }
  }

  return loader.formatTailGovernanceContext(branchState, {
    includeSkillInstructions: config.governance?.includeLoadedSkillInstructionsInTail ?? Boolean(meta?.summary),
    catalogDeltaNotice,
    includeCatalog: catalogEnabled,
  });
}

type ToolExecutionRequest<TState> = Parameters<NonNullable<AgentRuntimeConfig<TState>['authorizeTool']>>[0];

/** 工具执行前的宿主闸门：子代理委派、技能导入审计，以及普通工具的模式权限。 */
async function resolveKernelToolExecution<TState>(
  deps: KernelRuntimeDependencies<TState>,
  req: ToolExecutionRequest<TState>
) {
  const { modeRegistry, getBranchState, subagentPolicy } = deps;
  const { tc, tool, parsedInput, ctx } = req;
  const branchState = await getBranchState(ctx.sessionId, ctx.runId);
  const activeMode = branchState.activeModeId ? modeRegistry.require(branchState.activeModeId) : undefined;

  if (
    tc.name === 'switch_mode' &&
    typeof tool.requiresApproval === 'function' &&
    (await tool.requiresApproval(parsedInput, ctx))
  ) {
    return { forceApproval: true };
  }
  if (tc.name === SUBAGENT_TOOL_NAME) {
    // 只读子代理可委派同样受限的工作，委派工具本身仍串行执行。
    const access = evaluateModeToolAccess(activeMode, tool, { allowReadOnlyDelegation: Boolean(subagentPolicy) });
    if (!access.allowed) {
      return { earlyError: access.reason };
    }
    const blocked = subagentPolicy?.tools.find((childTool) => !evaluateModeToolAccess(activeMode, childTool).allowed);
    if (blocked) {
      return { earlyError: `Current mode cannot delegate tool "${blocked.name}"` };
    }
    return {
      ...resolveToolAuthorization(activeMode, tool, parsedInput, { allowReadOnlyDelegation: Boolean(subagentPolicy) }),
      allowSessionAutoApprove: false,
    };
  }

  // skill_import 在弹出人工审批前先跑确定性静态安全审计，严重注入直接预阻断。
  if (tc.name === 'skill_import') {
    const security = auditSkillSecurity(parsedInput as SkillDefinition);
    if (security.riskLevel === 'blocked') {
      return { earlyError: `Skill import blocked by static security audit:\n${JSON.stringify(security, null, 2)}` };
    }
    return { exemptStrictApproval: true, needsApproval: false };
  }

  return resolveToolAuthorization(activeMode, tool, parsedInput, {
    isMetaTool: deps.registry.isReservedToolName(tc.name),
  });
}

/** 治理增量已写入消息树后发布模式切换事实。 */
async function publishCommittedGovernance<TState>(
  notify: KernelRuntimeDependencies<TState>['notify'],
  sessionId: string,
  runId: string,
  message: InternalMessage
): Promise<void> {
  for (const block of message.content) {
    if (block.type !== 'tool_result' || !block.governanceDelta?.modeSwitch) {
      continue;
    }
    const modeSwitch = block.governanceDelta.modeSwitch;
    await notify(sessionId, {
      type: 'mode_switched',
      sessionId,
      runId,
      fromModeId: modeSwitch.fromModeId,
      toModeId: modeSwitch.toModeId,
      reason: modeSwitch.reason,
    });
  }
}
