/**
 * 模型协议注册表与适配器工厂。
 *
 * 将 ProtocolFamily 映射到具体适配器实现；由 resolve-target.ts 按解析出的凭证创建适配器。
 * 新增协议时需更新 protocol/model-config.ts 的 PROTOCOL_FAMILIES。
 */
import type { ProtocolFamily } from '#agent/protocol/types.ts';
import type { ModelAdapter } from './adapter.ts';
import { MessagesAdapter } from '#agent/model/adapters/messages-adapter.ts';
import { GeminiAdapter } from '#agent/model/adapters/gemini-adapter.ts';
import { ChatAdapter } from '#agent/model/adapters/chat-adapter.ts';
import { ResponsesAdapter } from '#agent/model/adapters/responses-adapter.ts';

const ADAPTERS = {
  messages: MessagesAdapter,
  chat: ChatAdapter,
  responses: ResponsesAdapter,
  gemini: GeminiAdapter,
} as const satisfies Record<ProtocolFamily, new (options?: { apiKey?: string; baseURL?: string }) => ModelAdapter>;

/** 按协议创建适配器，凭证由调用方显式注入。 */
export function createModelAdapter(
  protocol: ProtocolFamily,
  options: { apiKey?: string; baseURL?: string } = {}
): ModelAdapter {
  return new ADAPTERS[protocol](options);
}
