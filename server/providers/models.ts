import { z } from 'zod';
import { AgentServiceError } from '../../a-base-agent/src/agent/index.ts';
import { normalizeProtocolBaseURL } from '../../a-base-agent/src/agent/model/url-utils.ts';
import type { Protocol } from '../../shared/contracts.ts';
import { ProviderHttpError, request } from './http.ts';

type Credentials = { url: string; protocol: Protocol; key: string };
const id = z.string().trim().min(1);
const catalog = z.object({
  data: z.array(z.object({ id })),
  has_more: z.boolean().optional(),
  last_id: z.string().nullish(),
});
const geminiCatalog = z.object({ models: z.array(z.object({ name: id })), nextPageToken: z.string().optional() });

async function fetchModels(chat: Credentials) {
  const base = normalizeProtocolBaseURL(chat.protocol, chat.url);
  const messages = chat.protocol === 'messages';
  const gemini = chat.protocol === 'gemini';
  const version = gemini ? '/v1beta' : messages ? '/v1' : '';
  const url = new URL(`${base}${version}/models`);
  const headers: Record<string, string> = gemini
    ? { 'x-goog-api-key': chat.key }
    : messages
      ? { 'x-api-key': chat.key, 'anthropic-version': '2023-06-01' }
      : { Authorization: `Bearer ${chat.key}` };
  const signal = AbortSignal.timeout(15000);
  const models = new Set<string>();
  const pages = new Set<string>();
  while (true) {
    if (pages.has(url.href)) throw new Error('模型列表分页重复');
    pages.add(url.href);
    const response = await request(url.href, 'GET', headers, undefined, signal);
    if (gemini) {
      const page = geminiCatalog.parse(response);
      for (const model of page.models) models.add(model.name.replace(/^models\//, ''));
      if (!page.nextPageToken) break;
      url.searchParams.set('pageToken', page.nextPageToken);
    } else {
      const page = catalog.parse(response);
      for (const model of page.data) models.add(model.id);
      if (!messages || !page.has_more) break;
      if (!page.last_id) throw new Error('模型列表缺少下一页标识');
      url.searchParams.set('after_id', page.last_id);
    }
  }
  return [...models].filter((name) => name && name !== chat.key && !/[\r\n]/.test(name));
}

export async function chatModels(chat: Credentials) {
  let models: string[];
  try {
    models = await fetchModels(chat);
  } catch (error) {
    const message =
      error instanceof ProviderHttpError
        ? error.message
        : error instanceof Error && error.name === 'TimeoutError'
          ? '读取模型列表超时'
          : '无法读取模型列表，请检查服务是否支持列出模型。';
    throw new AgentServiceError('MODELS_UNAVAILABLE', message, 502);
  }
  if (!models.length) throw new AgentServiceError('MODELS_EMPTY', '服务未返回模型，请手动填写模型 ID。', 502);
  return models;
}
