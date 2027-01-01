import { z } from 'zod';
import {
  type ModelSelection,
  PROTOCOL_FAMILIES,
  type PublicModeModelSelection,
  THINKING_LEVEL_OPTIONS,
} from '#agent/protocol/types.ts';

const text = z.string().trim().min(1);
const names = z.array(text);
export const publicModeModelSchema = z
  .strictObject({
    modelKey: text.optional(),
    protocol: z.enum(PROTOCOL_FAMILIES).optional(),
    model: text.optional(),
    reasoningEffort: z.enum(THINKING_LEVEL_OPTIONS).optional(),
    contextWindow: z.number().int().safe().positive().optional(),
    maxOutputTokens: z.number().int().safe().positive().optional(),
    imageInput: z.boolean().optional(),
    autoCompactThreshold: z.number().min(0.1).max(0.99).optional(),
  })
  .refine((value) => Boolean(value.modelKey || (value.protocol && value.model)), '模式覆盖必须明确选择模型');

/** 模式与子代理共用公开选模字段；凭证和服务地址留在进程内。 */
export function toPublicModelSelection(selection: ModelSelection): PublicModeModelSelection {
  return {
    modelKey: selection.modelKey,
    protocol: selection.protocol,
    model: selection.model,
    reasoningEffort: selection.reasoningEffort,
    contextWindow: selection.contextWindow,
    maxOutputTokens: selection.maxOutputTokens,
    imageInput: selection.imageInput,
    autoCompactThreshold: selection.autoCompactThreshold,
  };
}

export const modeSchema = z.strictObject({
  id: text.regex(/^[A-Za-z0-9_-]{1,128}$/),
  name: text,
  description: z.string(),
  rolePrompt: text,
  category: text.optional(),
  tags: names.optional(),
  triggers: names.optional(),
  antiTriggers: names.optional(),
  mutexGroup: text.optional(),
  conflictsWith: names.optional(),
  conditions: z.string().optional(),
  priority: z.number().finite().optional(),
  isDefault: z.boolean().optional(),
  diffSummary: z.string().optional(),
  toolPolicy: z
    .strictObject({
      readOnlyOnly: z.boolean().optional(),
      allowTools: names.optional(),
      denyTools: names.optional(),
      allowCategories: names.optional(),
      denyCategories: names.optional(),
      allowTags: names.optional(),
      denyTags: names.optional(),
    })
    .optional(),
  approvalPolicy: z
    .discriminatedUnion('mode', [
      z.strictObject({ mode: z.literal('inherit') }),
      z.strictObject({ mode: z.literal('always_ask'), exemptTools: names.optional() }),
      z.strictObject({ mode: z.literal('auto_allow'), denyTools: names.optional(), stillAskTools: names.optional() }),
    ])
    .optional(),
  skillBias: z.strictObject({ categories: names.optional(), tags: names.optional() }).optional(),
  modelOverride: publicModeModelSchema.optional(),
  confirmBeforeSwitch: z.boolean().optional(),
});
export const modePatchSchema = modeSchema.omit({ id: true }).partial().extend({
  toolPolicy: modeSchema.shape.toolPolicy.nullable(),
  approvalPolicy: modeSchema.shape.approvalPolicy.nullable(),
  skillBias: modeSchema.shape.skillBias.nullable(),
  modelOverride: modeSchema.shape.modelOverride.nullable(),
});
