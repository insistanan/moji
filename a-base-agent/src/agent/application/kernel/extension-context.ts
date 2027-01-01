import type { AgentServiceHooks, InternalMessage, ModelRequest } from '#agent/protocol/types.ts';
import type { ContextContribution, ContextContributor } from './extension-contracts.ts';
import { estimateTextTokens } from '#agent/runtime/context/context-window.ts';
import { createEphemeralMessage } from '#agent/runtime/context/ephemeral-messages.ts';

import { wrapReferenceData } from '#agent/prompts/context/reference-data.ts';

/** 每次均从运行时重建的请求贡献上下文；来源编号隔离 ID，不写持久历史。 */
export function createContextContributionHook<TState>(
  contributors: ContextContributor<TState>[]
): AgentServiceHooks<TState> {
  return {
    async beforeModelRequest(context) {
      let request = context.request;
      for (const [source, contribute] of contributors.entries()) {
        const seen = new Set<string>();
        for (const item of await contribute({ ...context, request })) {
          if (!item.id || seen.has(item.id)) {
            throw new Error(`Duplicate or empty context contribution ID: ${item.id}`);
          }
          seen.add(item.id);
          const text = item.kind === 'reference_data' ? wrapReferenceData(item.text) : item.text;
          if (!fitsContributionBudget(item, text)) {
            continue;
          }
          if (item.placement === 'system_prefix') {
            const [first, ...rest] = request.systemPrompts;
            request = {
              ...request,
              systemPrompts: first
                ? [{ ...first, text: `${first.text}\n\n${text}` }, ...rest]
                : [{ text, cacheControl: 'ephemeral' }],
            };
          } else {
            request = appendTail(request, createEphemeralMessage(context.sessionId, `ext-${source}-${item.id}`, text));
          }
        }
      }
      return request;
    },
  };
}

function fitsContributionBudget(item: ContextContribution, text: string): boolean {
  if (item.maxTokens === undefined) {
    return true;
  }
  if (!Number.isFinite(item.maxTokens) || item.maxTokens < 0) {
    throw new Error('Invalid contribution maxTokens');
  }
  if (estimateTextTokens(text) <= item.maxTokens) {
    return true;
  }
  if (item.onBudgetExceeded === 'error') {
    throw new Error(`Context contribution exceeds budget: ${item.id}`);
  }
  return false;
}

function appendTail(request: ModelRequest, message: InternalMessage): ModelRequest {
  return {
    ...request,
    messages: [...request.messages.filter((existing) => existing.id !== message.id), message],
  };
}
