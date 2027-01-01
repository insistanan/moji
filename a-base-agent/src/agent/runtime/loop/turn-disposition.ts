import type { ContentBlock, ModelStreamEvent } from '#agent/protocol/types.ts';
import { RuntimeFailure } from './runtime-failure.ts';

type StopReason = Extract<ModelStreamEvent, { type: 'done' }>['stopReason'];
type TurnDisposition =
  | { kind: 'fail'; error: RuntimeFailure }
  | { kind: 'continue-output' }
  | { kind: 'recover-truncated-tools' }
  | { kind: 'settle-answer' }
  | { kind: 'execute-tools' };

interface TurnLimits {
  aborted: boolean;
  hasToolCalls: boolean;
  budgetSpent: number;
  maxTotalTokens: number;
  outputLimitedByBudget: boolean;
  maxTokens: number | undefined;
  continuationsLeft: number;
  truncatedToolRecoveriesLeft: number;
}

function decideTruncation(blocks: ContentBlock[], limits: TurnLimits, balance: number): TurnDisposition {
  const budgetLimited = limits.outputLimitedByBudget || balance <= 0;
  if (!budgetLimited && limits.hasToolCalls && limits.truncatedToolRecoveriesLeft > 0) {
    return { kind: 'recover-truncated-tools' };
  }
  if (
    !budgetLimited &&
    !limits.hasToolCalls &&
    limits.continuationsLeft > 0 &&
    blocks.some((block) => block.type === 'text' && block.text.trim())
  ) {
    return { kind: 'continue-output' };
  }
  return {
    kind: 'fail',
    error: new RuntimeFailure(
      budgetLimited ? 'TOKEN_BUDGET_EXCEEDED' : 'MODEL_OUTPUT_LIMIT_EXCEEDED',
      `Model response reached its output limit (${limits.maxTokens} tokens)`
    ),
  };
}

/** 只决定已提交回复的下一步。插话、通知和取消状态在实际收尾时读取。 */
export function decideTurnDisposition(
  response: { stopReason: StopReason; assistantBlocks: ContentBlock[]; error?: RuntimeFailure },
  limits: TurnLimits
): TurnDisposition {
  if (response.error) {
    return { kind: 'fail', error: response.error };
  }
  const next = limits.hasToolCalls ? 'execute-tools' : 'settle-answer';
  // 已中止的工具仍须交给执行器生成配对结果，之后区分运行取消与超时。
  if (limits.aborted) {
    return { kind: next };
  }

  const { stopReason } = response;
  if (stopReason === 'incomplete' || stopReason === 'aborted') {
    const message =
      stopReason === 'aborted' ? 'Model stream aborted upstream' : 'Model stream ended without a complete response';
    return { kind: 'fail', error: new RuntimeFailure('MODEL_STREAM_INCOMPLETE', message) };
  }

  const balance = limits.maxTotalTokens > 0 ? limits.maxTotalTokens - limits.budgetSpent : Infinity;
  if (stopReason === 'max_tokens') {
    return decideTruncation(response.assistantBlocks, limits, balance);
  }

  // 文本回答可以恰好用完预算。执行工具还需要下一次推理，因此必须留有余额。
  if (balance < 0 || (balance === 0 && limits.hasToolCalls)) {
    return {
      kind: 'fail',
      error: new RuntimeFailure(
        'TOKEN_BUDGET_EXCEEDED',
        `Run token budget exhausted (spent ${limits.budgetSpent}, limit ${limits.maxTotalTokens})`
      ),
    };
  }
  return { kind: next };
}
