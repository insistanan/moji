import { generateText } from '#agent/application/kernel/generate.ts';
import type { ResolvedModelTarget } from '#agent/model/adapter.ts';
import {
  BRANCH_SUMMARY_SYSTEM_PROMPT,
  buildBranchSummaryUserPrompt,
} from '#agent/prompts/compaction/branch-summary.ts';
import type { ContextPolicy, InternalMessage, ModelSelection } from '#agent/protocol/types.ts';
import { buildMessagesTranscript, DEFAULT_MAX_COMPACTION_INPUT_TOKENS } from '#agent/runtime/context/compaction.ts';
import { estimateTextTokens, modelInputBudget } from '#agent/runtime/context/context-window.ts';
import { DEFAULT_SUMMARY_MAX_TOKENS } from './compaction-summaries.ts';

interface GenerateBranchSummaryInput {
  messages: InternalMessage[];
  selection: ModelSelection;
  customInstructions?: string;
  policy?: ContextPolicy;
  timeoutMs?: number;
  signal?: AbortSignal;
  resolveModel: (selection: ModelSelection) => ResolvedModelTarget;
  shutdown: AbortSignal;
}

/** 将被离开的旧分支消息按预算降级转录，并调用模型生成交接摘要。 */
export async function generateBranchSummary(input: GenerateBranchSummaryInput): Promise<string> {
  const target = input.resolveModel(input.selection);
  const maxTokens = Math.min(
    input.policy?.summaryMaxTokens ?? DEFAULT_SUMMARY_MAX_TOKENS,
    target.maxOutputTokens ?? DEFAULT_SUMMARY_MAX_TOKENS
  );
  const instructionsOverhead = input.customInstructions?.trim()
    ? estimateTextTokens(input.customInstructions.trim()) + 40
    : 0;
  const maxTranscriptTokens = target.contextWindow
    ? Math.max(
        512,
        modelInputBudget(target.contextWindow, maxTokens, input.policy) -
          estimateTextTokens(BRANCH_SUMMARY_SYSTEM_PROMPT) -
          instructionsOverhead -
          64
      )
    : DEFAULT_MAX_COMPACTION_INPUT_TOKENS;

  const { transcript } = buildMessagesTranscript(input.messages, maxTranscriptTokens);
  const prompt = buildBranchSummaryUserPrompt(transcript, input.customInstructions);
  const result = await generateText(input.resolveModel, input.shutdown, {
    ...input.selection,
    systemPrompt: BRANCH_SUMMARY_SYSTEM_PROMPT,
    messages: [{ role: 'user', text: prompt }],
    maxTokens,
    timeoutMs: input.timeoutMs ?? 120_000,
    signal: input.signal,
  });
  const text = result.text.trim();
  if (!text) {
    throw new Error('分支摘要生成为空');
  }
  return text;
}
