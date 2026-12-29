import { buildSubagentPrompt } from '#agent/prompts/subagents/role.ts';
import type { ResolvedModelTarget } from '#agent/model/adapter.ts';
import type { ModelSelection, SubagentSession, ToolDefinition } from '#agent/protocol/types.ts';
import type { AgentRuntimeConfig } from '#agent/runtime/loop/agent-loop.ts';
import type { BackgroundTaskManager } from '#agent/runtime/tasks/background-tasks.ts';
import {
  DEFAULT_SUBAGENT_MAX_DEPTH,
  SUBAGENT_TASK_KIND,
  SUBAGENT_TOOL_NAME,
  type SubagentAccess,
  type SubagentApproval,
  type SubagentPolicy,
} from './policy.ts';

/** 将委派策略转为通用运行配置。子运行仍由 AgentService 管理。 */
export function createSubagentRunProfile<TState>(
  policy: SubagentPolicy<TState>,
  child: SubagentSession,
  dependencies: {
    tools: ToolDefinition<any, TState>[];
    taskManager: BackgroundTaskManager;
    runId: string;
    resolveModel: (selection: ModelSelection) => ResolvedModelTarget;
    authorizeTool?: AgentRuntimeConfig<TState>['authorizeTool'];
    inheritedApproval?: SubagentApproval<TState>;
    inheritedAccess?: SubagentAccess<TState>;
    checkToolAvailability?: AgentRuntimeConfig<TState>['checkToolAvailability'];
  }
): Partial<AgentRuntimeConfig<TState>> {
  const delegationTool =
    policy.allowDelegation !== false && child.depth < (policy.maxDepth ?? DEFAULT_SUBAGENT_MAX_DEPTH)
      ? dependencies.tools.find((tool) => tool.name === SUBAGENT_TOOL_NAME)
      : undefined;
  const { fallbackModel } = policy;
  return {
    tools: delegationTool ? [...policy.tools, delegationTool] : policy.tools,
    resolveFallbackModel: fallbackModel ? () => dependencies.resolveModel(fallbackModel) : undefined,
    waitBeforeNextTurn: delegationTool
      ? (signal, onWaitingForUser) =>
          dependencies.taskManager.waitForRunTasks(dependencies.runId, SUBAGENT_TASK_KIND, signal, onWaitingForUser)
      : undefined,
    buildSystemPrompts: () => [
      {
        text: buildSubagentPrompt(policy.instructions, Boolean(delegationTool)),
        cacheControl: 'ephemeral',
      },
    ],
    buildDynamicContext: undefined,
    resolveTurnModel: undefined,
    toolContextPolicy: {
      taskGroupId: child.rootSessionId,
      allowStateUpdates: false,
      canSpawnTasks: (name) => name === delegationTool?.name,
    },
    // 真实目标在预检、审批及钩子之后都须保留整条委派链的硬限制。
    checkToolAvailability: (tool, tools, ctx) =>
      dependencies.inheritedAccess?.(tool) ?? dependencies.checkToolAvailability?.(tool, tools, ctx),
    authorizeTool: async (input) => {
      const resolution = await dependencies.authorizeTool?.(input);
      if (
        resolution?.earlyError ||
        !(await dependencies.inheritedApproval?.(input.tool, input.parsedInput, input.ctx))
      ) {
        return resolution;
      }
      return { ...resolution, forceApproval: true };
    },
  };
}
