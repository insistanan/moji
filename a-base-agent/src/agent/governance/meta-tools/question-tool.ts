import { z } from 'zod';
import type { QuestionPolicy } from '#agent/protocol/types.ts';
import { defineTool } from '#agent/tools/define-tool.ts';
import { META_CATALOG } from './presets.ts';

const option = z.object({
  label: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(300).optional(),
});

const schema = z.object({
  question: z.string().trim().min(1).max(500),
  options: z
    .array(option)
    .min(2)
    .max(6)
    .refine((options) => new Set(options.map((item) => item.label)).size === options.length, '选项名称不能重复'),
  multiple: z.boolean().optional(),
});

const defaults: QuestionPolicy = { timeoutMs: 30 * 60_000, defaultAnswer: '用户没有给出建议' };

export function createQuestionTool<TState>(policy: QuestionPolicy = defaults) {
  const { timeoutMs, defaultAnswer } = policy;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647 || !defaultAnswer.trim()) {
    throw new RangeError('Invalid question policy');
  }
  return defineTool<typeof schema, TState>({
    name: 'question',
    description:
      policy.description ??
      `当用户偏好或关键取舍会影响下一步时，提供 2–6 个明确选项，multiple=true 允许多选。收到“${defaultAnswer}”时按已有信息继续，不要重复询问或假定已获授权。`,
    schema,
    catalog: META_CATALOG,
    readOnly: true,
    userInput: true,
    requiresApproval: false,
    allowSessionAutoApprove: false,
    maxOutputChars: Math.max(2500, defaultAnswer.length),
    async execute(input, ctx) {
      if (!ctx.askUser) {
        return ctx.result.error('当前运行不支持交互提问。');
      }
      return (await ctx.askUser(input, timeoutMs)) ?? defaultAnswer;
    },
  });
}
