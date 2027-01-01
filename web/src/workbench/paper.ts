import type { Box } from './Desktop.tsx';
import type { Material } from './References.tsx';

export type Kind = 'asset' | 'note';
export type Paper = Material & {
  id?: string;
  kind: Kind;
  tags: string;
  category: string;
  revision?: number;
  sources: { session: string; node?: string }[];
  view?: string;
};
export type Saved = Paper & { id: string; revision: number; updated: number };
export function paper(kind: Kind, m?: Material): Paper {
  const sources = m?.session ? [{ session: m.session, node: m.node }] : (m?.sources ?? []);
  return {
    kind,
    title: m?.title.slice(0, 180) ?? '',
    body: m?.body ?? '',
    created: m?.created,
    original: kind === 'asset' ? m?.original : undefined,
    category: kind === 'note' ? '笔记' : (m?.category ?? '摘录'),
    tags: '',
    sources,
    ...(m?.view ? { view: m.view } : {}),
  };
}
export function combine(old: Paper, value: Material) {
  const sources = [...old.sources];
  for (const src of paper('note', value).sources) {
    if (!sources.some((s) => s.session === src.session && s.node === src.node)) sources.push(src);
  }
  return { ...old, body: [old.body, value.body].filter(Boolean).join('\n\n'), sources };
}

export type Tab = Kind | 'editor' | 'compare';
export type Panel = Box & {
  tab: Tab;
  value?: Material;
  draft?: Paper;
  dirty?: boolean;
  locked?: boolean;
  previewing?: boolean;
};
