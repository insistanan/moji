import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AgentServiceError } from '@agent/errors.ts';
import { providers, type Settings } from '@shared/settings/channels.ts';
import { type ChatChoice, choice } from '@shared/settings/model.ts';
import {
  channel,
  chatChannel,
  connection,
  credentials,
  settingsEdit,
  type Credentials,
} from '@shared/settings/schema.ts';

export type SearchChannel = z.infer<typeof channel>;
const config = z
  .object({
    autoApprove: z.object({ search: z.boolean(), image: z.boolean() }).default({ search: true, image: false }),
    chatChannels: z.array(chatChannel),
    chat: choice.optional(),
    image: connection.optional(),
    channels: z.array(channel),
    searchId: z.uuid().optional(),
    readId: z.uuid().optional(),
  })
  .refine(
    ({ chat, chatChannels }) =>
      chat ? chatChannels.some((c) => c.id === chat.channelId && c.models.includes(chat.model)) : !chatChannels.length,
    '请选择已配置的对话模型'
  )
  .refine((s) => !s.searchId || s.channels.some((c) => c.id === s.searchId), '搜索渠道不存在')
  .refine(
    (s) => !s.readId || s.channels.some((c) => c.id === s.readId && providers[c.provider].read),
    '请选择支持网页读取的渠道'
  );

mkdirSync('data', { recursive: true, mode: 0o700 });
const path = 'data/connections.json';
function load() {
  const raw = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { channels: [] };
  if ('chatChannels' in raw) return config.parse(raw);
  if (!raw.chat) return config.parse({ ...raw, chatChannels: [] });
  const old = connection.extend({ protocol: credentials.shape.protocol }).parse(raw.chat);
  // 首次改动前不写回旧配置，使用固定标识以便跨重启恢复待审批的回复。
  const id = '00000000-0000-4000-8000-000000000001';
  return config.parse({
    ...raw,
    chat: { channelId: id, model: old.model },
    chatChannels: [{ ...old, id, name: new URL(old.url).host, models: [old.model] }],
  });
}
let current = load();
export const connections = () => current;
export function publicSettings(): Settings {
  const { chat, chatChannels, image, channels, searchId, readId } = current;
  return {
    autoApprove: current.autoApprove,
    chat,
    chatChannels: chatChannels.map(({ key, ...rest }) => rest),
    image: image && { model: image.model, url: image.url },
    channels: channels.map(({ key, ...rest }) => rest),
    searchId,
    readId,
  };
}

// 多个标签页共用配置，避免把正文交给另一个页面刚切换的渠道。
export function selectedChat(selected: ChatChoice) {
  if (!current.chatChannels.some((c) => c.id === selected.channelId && c.models.includes(selected.model)))
    throw new AgentServiceError('MODEL_CHANGED', '所选模型已移除，请重新选择。', 409);
  return selected;
}

export function chatCredentials(info: Credentials) {
  const saved = current.chatChannels.find((c) => c.id === info.id);
  if (info.id && !saved) throw new AgentServiceError('CHANNEL_MISSING', '此渠道已移除，请刷新页面。', 409);
  if (info.key) return { ...info, key: info.key };
  if (!saved || saved.url !== info.url) throw new AgentServiceError('KEY_REQUIRED', '请为此 API 地址填写密钥。');
  return { ...info, key: saved.key };
}

function updateChatChannel(
  next: typeof current,
  value: Extract<ReturnType<typeof settingsEdit.parse>, { kind: 'chat' }>['value']
) {
  const { name, models } = value;
  const info = chatCredentials(value);
  const id = info.id ?? randomUUID();
  if (models.includes(info.key) || name === info.key)
    throw new AgentServiceError('INVALID_NAME', '名称和模型 ID 不能与密钥相同。');
  if (next.chatChannels.some((c) => c.id !== id && c.name === name))
    throw new AgentServiceError('DUPLICATE_NAME', '渠道名称已存在，请换一个名称。');
  const entry = { ...info, id, name, models };
  if (info.id) next.chatChannels = next.chatChannels.map((c) => (c.id === id ? entry : c));
  else next.chatChannels.push(entry);
  if (!next.chat || (next.chat.channelId === id && !models.includes(next.chat.model)))
    next.chat = { channelId: id, model: models[0] };
}
export function changeSettings(body: unknown) {
  const edit = settingsEdit.parse(body);
  const next = structuredClone(current);
  switch (edit.kind) {
    case 'approval':
      next.autoApprove[edit.tool] = edit.enabled;
      break;
    case 'chat': {
      updateChatChannel(next, edit.value);
      break;
    }
    case 'removeChat': {
      next.chatChannels = next.chatChannels.filter((c) => c.id !== edit.id);
      const first = next.chatChannels[0];
      if (next.chat?.channelId === edit.id) next.chat = first && { channelId: first.id, model: first.models[0] };
      break;
    }
    case 'model':
      next.chat = edit.value;
      break;
    case 'image':
      next.image = edit.value ?? undefined;
      break;
    case 'select':
      next[edit.op] = edit.id;
      break;
    case 'remove':
      next.channels = next.channels.filter((c) => c.id !== edit.id);
      if (next.searchId === edit.id) next.searchId = next.channels[0]?.id;
      if (next.readId === edit.id) next.readId = next.channels.find((c) => providers[c.provider].read)?.id;
      break;
    case 'search': {
      const source = { ...edit.value, id: edit.value.id ?? randomUUID() };
      next.channels = [...next.channels.filter((c) => c.id !== source.id), source];
      next.searchId ??= source.id;
      if (providers[source.provider].read) next.readId ??= source.id;
      break;
    }
  }
  const validated = config.parse(next);
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(validated), { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
  current = validated;
  return publicSettings();
}
