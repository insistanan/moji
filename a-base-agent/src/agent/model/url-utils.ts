/**
 * 各协议的 Base URL 规范化。
 *
 * 配置中的上游接口地址可能带或不带 /v1、/v1beta 后缀，也可能带结尾斜杠，
 * 而各 SDK 会自行拼接版本路径。这里统一去除或补全，避免路径重复或缺失。
 * 调用方：models-store.ts 的 resolveCredentials()，以及各适配器构造 SDK 客户端时。
 * 修改规范化规则时只改本文件，保证各适配器解析结果一致。
 */
import type { ProtocolFamily } from '#agent/protocol/types.ts';

/**
 * Anthropic：去掉结尾斜杠与 /v1 后缀，避免与 Anthropic SDK 拼接的 /v1/messages 路径重复。空值返回 undefined。
 */
export function normalizeMessagesBaseURL(rawUrl?: string): string | undefined {
  if (!rawUrl) {
    return undefined;
  }
  const trimmed = rawUrl.trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  return trimmed || undefined;
}

/**
 * OpenAI 兼容协议（chat 与 responses 共用）：去掉结尾斜杠；只给域名时补上 /v1。
 */
export function normalizeChatResponsesBaseURL(rawUrl?: string): string | undefined {
  if (!rawUrl) {
    return undefined;
  }
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return undefined;
  }
  // OpenAI SDK 会在 baseURL 后拼接 /chat/completions 或 /responses；只给域名（如 http://localhost:9996）时补上 /v1。
  try {
    const u = new URL(trimmed);
    if (u.pathname === '' || u.pathname === '/') {
      return `${trimmed}/v1`;
    }
  } catch {
    // Keep non-URL strings as-is
  }
  return trimmed;
}

/**
 * Gemini 原生协议：去掉结尾斜杠，以及末尾的 /v1 或 /v1beta 后缀，版本路径由 SDK 自行拼接。
 */
export function normalizeGeminiBaseURL(rawUrl?: string): string | undefined {
  if (!rawUrl) {
    return undefined;
  }
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return undefined;
  }
  return trimmed.replace(/\/(v1beta|v1)$/, '') || undefined;
}

/**
 * 按协议分派到对应的规范化函数，由 ModelsStore.resolveCredentials() 调用。
 */
export function normalizeProtocolBaseURL(protocol: ProtocolFamily, rawUrl?: string): string | undefined {
  switch (protocol) {
    case 'messages':
      return normalizeMessagesBaseURL(rawUrl);
    case 'chat':
    case 'responses':
      return normalizeChatResponsesBaseURL(rawUrl);
    case 'gemini':
      return normalizeGeminiBaseURL(rawUrl);
  }
}
