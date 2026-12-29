import type { AgentEvent, ContentBlock, InternalMessage, ProtocolFamily } from '#agent/protocol/types.ts';

/** 仅供持久化读取升级；新请求与公开类型只接受协议名。 */
export const LEGACY_PROTOCOL_NAMES = {
  'anthropic-messages': 'messages',
  'openai-chat': 'chat',
  'openai-responses': 'responses',
  'google-gemini': 'gemini',
} as const satisfies Record<string, ProtocolFamily>;

export function upgradeStoredProtocol(value: string): ProtocolFamily {
  return (LEGACY_PROTOCOL_NAMES[value as keyof typeof LEGACY_PROTOCOL_NAMES] ?? value) as ProtocolFamily;
}

export function upgradeStoredSelection<T extends { protocol?: string }>(selection: T): T {
  if (selection.protocol) {
    selection.protocol = upgradeStoredProtocol(selection.protocol);
  }
  return selection;
}

export function upgradeStoredMessage(message: InternalMessage): InternalMessage {
  upgradeStoredSelection(message);
  if (message.contextMeasurement) {
    upgradeStoredSelection(message.contextMeasurement);
  }
  for (const block of message.content) {
    upgradeStoredBlock(block);
  }
  return message;
}

function upgradeStoredBlock(block: ContentBlock): void {
  // 工具 input、output 和领域状态可能有同名业务字段，不递归改写。
  if ('opaque' in block && block.opaque) {
    upgradeStoredSelection(block.opaque);
  }
}

export function upgradeStoredEvent<T extends AgentEvent>(event: T): T {
  switch (event.type) {
    case 'message_committed':
      upgradeStoredMessage(event.message);
      break;
    case 'model_call_finished':
      upgradeStoredSelection(event.call);
      break;
    case 'model_stream':
      if ('opaque' in event.event && event.event.opaque) {
        upgradeStoredSelection(event.event.opaque);
      }
      break;
  }
  return event;
}
