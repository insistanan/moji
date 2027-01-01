import { createContext } from 'react';
import type { Part } from '@shared/chat/messages.ts';

export const WorkspaceSources = createContext<ReadonlyMap<string, string>>(new Map());

// Only return material that was actually shown to the model, never directory grants or attachment tickets.
export function workspaceSources(parts: Part[]) {
  const folders = new Map<string, string>();
  const byMessage = new Map<string, string>();
  let sources = '';
  for (const part of parts) {
    if (part.type === 'user') {
      for (const doc of part.documents ?? []) if (doc.count === 0) folders.set(doc.id, doc.name);
      const rows = (part.locations ?? []).flatMap((loc) => {
        const root = folders.get(loc.id);
        if (!root) return [];
        const where = loc.line ? `行 ${loc.line}` : `第 ${loc.page} 页`;
        const label = `${root}/${loc.path} · ${where} · ${loc.version ? `版本 ${loc.version.slice(0, 8)}` : '搜索命中'}`;
        return [loc.excerpt ? `${label}\n${loc.excerpt}` : label];
      });
      sources = rows.join('\n\n');
    }
    if (part.type === 'assistant' && part.messageId && sources) byMessage.set(part.messageId, sources);
  }
  return byMessage;
}

export function withSourceNotes(body: string, sources: string) {
  // Indent as literal code so file content cannot introduce remote images or active markdown.
  return `${body}\n\n---\n\n**本轮工作区摘录**\n\n${sources.replace(/\r\n?/g, '\n').replace(/^/gm, '    ')}`;
}
