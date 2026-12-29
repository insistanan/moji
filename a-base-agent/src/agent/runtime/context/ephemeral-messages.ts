import type { InternalMessage } from '#agent/protocol/types.ts';
import { buildTaskNotificationsPrompt } from '#agent/prompts/tasks/notifications.ts';

/** 仅用于当前模型请求、不写入会话历史的临时消息 ID 前缀。 */
const TAIL_PREFIX = 'ephemeral-';
const NOTIFICATION_PREFIX = 'background-task-notifications-';

export function isEphemeralMessage(message: Pick<InternalMessage, 'id'>): boolean {
  return message.id.startsWith(TAIL_PREFIX) || message.id.startsWith(NOTIFICATION_PREFIX);
}

function buildEphemeralMessage(sessionId: string, id: string, text: string): InternalMessage {
  return {
    id,
    parentId: null,
    sessionId,
    role: 'user',
    content: [{ type: 'text', text }],
    createdAt: Date.now(),
  };
}

/** 构造临时尾消息；key 决定同一来源跨轮刷新时的稳定身份。 */
export function createEphemeralMessage(sessionId: string, key: string, text: string): InternalMessage {
  return buildEphemeralMessage(sessionId, TAIL_PREFIX + key, text);
}

/** 后台任务通知沿用独立前缀，便于与普通临时尾消息区分来源。 */
export function createTaskNotificationMessage(
  sessionId: string,
  turnIndex: number,
  notifications: ReadonlyMap<string, string>
): InternalMessage {
  const text = buildTaskNotificationsPrompt([...notifications.values()]);
  return buildEphemeralMessage(sessionId, NOTIFICATION_PREFIX + turnIndex, text);
}

/** 多条通知共用一个文本块。钩子可原地修改请求，只有完整保留这一批才能确认。 */
export function includesTaskNotifications(
  messages: readonly InternalMessage[],
  turnIndex: number,
  notifications: ReadonlyMap<string, string>
): boolean {
  const text = buildTaskNotificationsPrompt([...notifications.values()]);
  return messages.some(
    (message) =>
      message.id === NOTIFICATION_PREFIX + turnIndex &&
      message.role === 'user' &&
      message.content.some((block) => block.type === 'text' && block.text === text)
  );
}
