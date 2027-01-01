import { webUrl } from '@shared/urls.ts';
import type { Part, Source } from '@shared/chat/messages.ts';
import type { WebImage } from '@shared/media/images.ts';
import { messageKeys } from './messageKeys.ts';

export type SearchGroup = {
  type: 'sources';
  first: number;
  messageId?: string;
  nodes: string[];
  items: Source[];
  images: WebImage[];
  rounds: { query?: string; note?: string; urls: string[] }[];
};
export type DisplayPart = Exclude<Part, { type: 'sources' }> | SearchGroup;

export function pageKey(url: URL) {
  const key = new URL(url);
  for (const name of new Set(key.searchParams.keys())) {
    if (/^(utm_.*|gclid|fbclid)$/i.test(name)) key.searchParams.delete(name);
  }
  return key.href;
}

// 保留原始下标，合并来源不改变后续卡片、清单的持久化标识。
export function groupSearch(parts: Part[], session: string) {
  const keys = messageKeys(session, parts);
  const display: { part: DisplayPart; index: number }[] = [];
  const groups = new Map<number, SearchGroup>();
  const aliases = new Map<string, string>();
  const links = new Map<string, number>();
  const seen = new Map<string, Source>();
  let group: SearchGroup | undefined;
  for (const [index, part] of parts.entries()) {
    if (part.type === 'user') {
      group = undefined;
      seen.clear();
    }
    if (part.type !== 'sources') {
      display.push({ part, index });
      continue;
    }
    const previous = parts[index - 1];
    let note: string | undefined;
    if (
      previous?.type === 'assistant' &&
      previous.searchStep &&
      previous.text.length <= 160 &&
      !/[\r\n`|#\[~]|https?:\/\/|^\s{4}/i.test(previous.text.trimEnd())
    ) {
      note = previous.text;
      display.pop();
    }
    if (!group) {
      group = {
        type: 'sources',
        first: index,
        messageId: part.messageId,
        nodes: [],
        items: [],
        images: [],
        rounds: [],
      };
      groups.set(index, group);
      display.push({ part: group, index });
    } else aliases.set(`${keys[index]}:0`, `${keys[group.first]}:0`);
    group.messageId = part.messageId;
    if (part.messageId) group.nodes.push(part.messageId);
    if (note && previous?.messageId) group.nodes.push(previous.messageId);
    for (const image of part.images ?? []) {
      if (!webUrl(image.src) || group.images.some((v) => v.src === image.src)) continue;
      group.images.push(image);
    }
    const urls = new Set<string>();
    for (const item of part.items) {
      const url = webUrl(item.url);
      const key = url ? pageKey(url) : item.url;
      let source = seen.get(key);
      if (!source) {
        source = { ...item };
        group.items.push(source);
        seen.set(key, source);
      } else if (!source.snippet && item.snippet) source.snippet = item.snippet;
      urls.add(source.url);
      if (url) links.set(key, group.first);
    }
    group.rounds.push({ query: part.query, note, urls: [...urls] });
  }
  return { display, groups, aliases, links, keys };
}
