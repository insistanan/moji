import type { Page } from '@shared/chat/events.ts';
import type { Part } from '@shared/chat/messages.ts';
import { pinKey, readPins, writePins } from './pinStorage.ts';

// 撤回后下标会复用，卡片和清单还需要所属提问的唯一标识。
export function messageKeys(session: string, parts: Part[]) {
  let turn = '';
  const keys = parts.map((part, index) => {
    if (part.type === 'user') turn = part.messageId ? `~${part.messageId}` : '';
    return `${session}-${index}${turn}`;
  });
  // 流式回答提交后仍沿用这一轮的清单进度。
  keys.push(`${session}-${parts.length}${turn}`);
  return keys;
}

const migrated = new Set<string>();

// 旧版本只用对话 ID 和下标。首次打开旧对话时，在渲染卡片前迁移。
export function upgradeMessageKeys({ id, parts }: Page) {
  if (migrated.has(id)) return;
  const keys = messageKeys(id, parts);
  const replace = (value: string) => {
    if (!value.startsWith(`${id}-`)) return value;
    const match = /^(\d+)(:\d+)$/.exec(value.slice(id.length + 1));
    if (!match || Number(match[1]) >= parts.length) return value;
    const key = keys[Number(match[1])];
    return key?.includes('~') ? key + match[2] : value;
  };
  const board = pinKey(id);
  const pins = readPins(board);
  const nextPins = pins.map(replace);
  if (nextPins.some((key, i) => key !== pins[i])) writePins(board, nextPins);
  for (const key of Object.keys(localStorage)) {
    const prefix = /^(talk:(?:tasks|check):)/.exec(key)?.[0];
    if (!prefix) continue;
    const next = prefix + replace(key.slice(prefix.length));
    if (next === key) continue;
    const value = localStorage.getItem(key);
    if (value === null) continue;
    if (localStorage.getItem(next) === null) localStorage.setItem(next, value);
    localStorage.removeItem(key);
  }
  migrated.add(id);
}
