import { z } from 'zod';
import { imageId, maxImages } from '../media/images.ts';
import { choice } from '../settings/model.ts';

const id = z.string().min(1);
export const messageAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('fork'), messageId: id }),
  z.object({ action: z.literal('rewind'), messageId: id, leafId: id, token: z.uuid() }),
  z.object({ action: z.literal('undo'), token: z.uuid() }),
]);
export const sendRequest = z
  .object({
    id: id.optional(),
    leafId: id.nullable().optional(),
    chat: choice,
    text: z.string().trim().max(30000, '消息不能超过 30000 个字符，请分段发送。'),
    images: z.array(z.string().regex(imageId, '图片标识无效。')).max(maxImages).default([]),
    documents: z
      .array(z.object({ id: z.uuid(), ticket: z.uuid() }))
      .max(50)
      .optional(),
    access: z.object({ search: z.boolean(), image: z.boolean() }).partial().optional(),
  })
  .refine((input) => input.text || input.images.length || input.documents?.length, '请输入文字或添加附件。');
export const stopRequest = z.object({ run: id });
export const approvalRequest = z.object({ runId: id, toolCallId: id, allow: z.boolean() });
export const titleRequest = z.object({ chat: choice, text: z.string().trim().min(1).max(16000) });

export type SendRequest = z.output<typeof sendRequest>;
export type MessageAction = z.infer<typeof messageAction>;
export type ApprovalRequest = z.infer<typeof approvalRequest>;
