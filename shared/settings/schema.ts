import { z } from 'zod';
import { serviceUrl } from '../urls.ts';
import { approvalKinds, protocols, providers } from './channels.ts';
import { choice, modelName } from './model.ts';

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
export const connection = z.object({ url: endpoint, key, model: modelName });
const protocol = z.enum(Object.keys(protocols) as (keyof typeof protocols)[]);
export const credentials = z.object({ id: z.uuid().optional(), url: endpoint, key: key.optional(), protocol });
const chatInput = credentials.extend({
  name: z.string().trim().min(1, '请输入渠道名称'),
  models: z
    .array(modelName)
    .min(1, '请至少选择一个模型')
    .transform((items) => [...new Set(items)]),
});
export const chatChannel = chatInput.extend({ id: z.uuid(), key });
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
export const accessRequest = z.object({ tool: z.enum(approvalKinds), enabled: z.boolean() });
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

export type SettingsEdit = z.input<typeof settingsEdit>;
export type ChatInput = z.input<typeof chatInput>;
export type Credentials = z.input<typeof credentials>;
