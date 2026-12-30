import { z } from 'zod';
import { imageId, maxImages, protocols, providers } from './contracts.ts';
import { serviceUrl } from './urls.ts';

const endpoint = z
  .string()
  .trim()
  .refine((value) => Boolean(serviceUrl(value)), '请填写不带参数和凭据的 HTTP(S) 地址')
  .transform((value) => value.replace(/\/+$/, ''));
const key = z
  .string()
  .trim()
  .min(1, '请输入 API Key')
  .regex(/^[!-~]+$/, '密钥不能包含空格或换行');
const model = z.string().trim().min(1, '请输入模型名称');
export const connection = z.object({ url: endpoint, key, model });
const protocol = z.enum(Object.keys(protocols) as (keyof typeof protocols)[]);
export const credentials = z.object({ id: z.uuid().optional(), url: endpoint, key: key.optional(), protocol });
const chatInput = credentials.extend({
  name: z.string().trim().min(1, '请输入渠道名称'),
  models: z
    .array(model)
    .min(1, '请至少选择一个模型')
    .transform((items) => [...new Set(items)]),
});
export const chatChannel = chatInput.extend({ id: z.uuid(), key });
export const choice = z.object({ channelId: z.uuid(), model });
const searchInput = z
  .object({
    id: z.uuid().optional(),
    provider: z.enum(Object.keys(providers) as (keyof typeof providers)[]),
    name: z.string().trim().min(1),
    url: endpoint,
    key: z.union([key, z.literal('')]),
  })
  .refine((c) => c.provider === 'searxng' || !!c.key, '请输入搜索服务的 API Key');
export const channel = searchInput.safeExtend({ id: z.uuid() });
export const accessRequest = z.object({ tool: z.enum(['search', 'image']), enabled: z.boolean() });
export const settingsEdit = z.discriminatedUnion('kind', [
  accessRequest.extend({ kind: z.literal('approval') }),
  z.object({ kind: z.literal('chat'), value: chatInput }),
  z.object({ kind: z.literal('removeChat'), id: z.uuid() }),
  z.object({ kind: z.literal('model'), value: choice }),
  z.object({ kind: z.literal('image'), value: connection.nullable() }),
  z.object({ kind: z.literal('search'), value: searchInput }),
  z.object({ kind: z.literal('remove'), id: z.uuid() }),
  z.object({ kind: z.literal('select'), op: z.enum(['searchId', 'readId']), id: z.uuid() }),
]);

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
    documents: z.array(z.object({ id: z.uuid(), ticket: z.uuid() })).max(50).optional(),
    access: z.object({ search: z.boolean(), image: z.boolean() }).partial().optional(),
  })
  .refine((input) => input.text || input.images.length || input.documents?.length, '请输入文字或添加附件。');
export const stopRequest = z.object({ run: id });
export const approvalRequest = z.object({ runId: id, toolCallId: id, allow: z.boolean() });
export const titleRequest = z.object({ chat: choice, text: z.string().trim().min(1).max(16000) });

export type SettingsEdit = z.input<typeof settingsEdit>;
export type ChatInput = z.input<typeof chatInput>;
export type Credentials = z.input<typeof credentials>;
export type SendRequest = z.output<typeof sendRequest>;
export type MessageAction = z.infer<typeof messageAction>;
export type ApprovalRequest = z.infer<typeof approvalRequest>;
