/**
 * 参考消息的模型投影。所有"把参考正文交给模型"的路径都经过这里：
 * 运行时组装请求、压缩转录分级。包装后的文本只存在于请求副本，不写回消息树。
 */
import type { InternalMessage } from '#agent/protocol/types.ts';
import { wrapReferenceData } from '#agent/prompts/context/reference-data.ts';
import { estimateTextTokens, extractMessageText } from './context-window.ts';

/** 一条参考资料的估算 token（含包装开销），供入队、批次与窗口预算共用同一口径。 */
export function estimateReferenceTokens(text: string): number {
  return 10 + estimateTextTokens(wrapReferenceData(text));
}

/** 参考消息交给模型的正文：原文只包装一次，包装结果不写回历史。 */
function projectReferenceContent(message: InternalMessage): InternalMessage {
  if (!message.reference) {
    return message;
  }
  const { reference: _reference, ...projected } = message;
  return { ...projected, content: [{ type: 'text', text: wrapReferenceData(extractMessageText(message)) }] };
}

/** 请求副本投影：只改写参考消息，其余消息保持原对象。 */
export function projectReferencesForModel(messages: InternalMessage[]): InternalMessage[] {
  return messages.some((message) => message.reference) ? messages.map(projectReferenceContent) : messages;
}

/** 参考消息的来源标签，用于压缩转录与诊断，不复制正文。 */
export function describeReference(message: InternalMessage): string {
  if (!message.reference) {
    return '';
  }
  return message.reference.key ? `${message.reference.source}:${message.reference.key}` : message.reference.source;
}
