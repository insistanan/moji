import type { Dispatch, SetStateAction } from 'react';
import type { ChatChoice } from '@shared/settings/model.ts';
import type { Conversation } from '@shared/chat/messages.ts';
import { box, type Box, type Branch, type Pane } from './Desktop.tsx';

const limit = 5;
type Slot = string | null;
type Overlay = Pick<Box, 'x' | 'y' | 'width' | 'height' | 'order'>;
export type Split = {
  anchor: string;
  slots: Slot[];
  layout: number;
  overlays: Map<string, Overlay>;
  temporary: Set<string>;
};

export function includeInSplit(split: Split, pane: Pane): Split {
  const slots = split.slots.slice();
  const vacancy = slots.indexOf(null);
  if (vacancy >= 0) {
    slots[vacancy] = pane.key;
    return { ...split, slots };
  }
  const overlays = new Map(split.overlays);
  const { x, y, width, height, order } = pane;
  overlays.set(pane.key, { x, y, width, height, order });
  return { ...split, overlays };
}

function familyOf(id: string, branches: Branch[]) {
  const parents = new Map<string, string>();
  const children = new Map<string, string[]>();
  for (const { session, parent } of branches) {
    parents.set(session, parent);
    const siblings = children.get(parent) ?? [];
    siblings.push(session);
    children.set(parent, siblings);
  }
  let root = id;
  while (parents.has(root)) root = parents.get(root)!;
  const family = new Set([root]);
  for (const parent of family) {
    for (const child of children.get(parent) ?? []) family.add(child);
  }
  return family;
}

interface Props {
  split?: Split;
  setSplit: Dispatch<SetStateAction<Split | undefined>>;
  panes: Pane[];
  setPanes: Dispatch<SetStateAction<Pane[]>>;
  center: Pane;
  branches: Branch[];
  items: Conversation[];
  isArchived: (item: Conversation) => boolean;
  modelFor: (id: string) => ChatChoice | undefined;
  hasQuotes: (key: string) => boolean;
}

function splitFamily({ panes, center, branches, items, isArchived }: Props, split?: Split) {
  const anchor = split?.anchor ?? center.id;
  const family = anchor ? familyOf(anchor, branches) : new Set<string>();
  const byId = new Map(items.map((item) => [item.id, item]));
  const opened = new Set(panes.map((p) => p.id ?? `fork-${p.key}`));
  const related = panes.filter((p) => {
    if (split?.overlays.has(p.key) || split?.slots.includes(p.key)) return true;
    if (p.id && p.place !== 'rest') return true;
    if (!family.has(p.id ?? p.origin?.parent ?? '')) return false;
    const item = p.id && byId.get(p.id);
    return p.place !== 'rest' || !item || !isArchived(item);
  });
  const history = items.filter((item) => family.has(item.id) && !opened.has(item.id) && !isArchived(item));
  return { anchor, byId, related, history };
}
export function useSplit(props: Props) {
  const { panes, setPanes, center, modelFor, hasQuotes } = props;
  const { split, setSplit } = props;
  const { anchor, byId, related, history } = splitFamily(props, split);
  const slots = split?.slots ?? [];
  const count = slots.length;
  const choices = count || Math.min(limit, related.length + history.length);
  const currentLayout = split?.layout ?? (choices === 2 && matchMedia('(max-width: 610px)').matches ? 1 : 0);
  const available = related.filter((p) => !slots.includes(p.key));
  const candidates = [
    ...available.map((p) => ({
      key: p.key,
      id: p.id,
      title: (p.id && byId.get(p.id)?.title) || p.quote?.slice(0, 42) || p.question || '未命名对话',
      state: split?.overlays.has(p.key) ? '浮窗' : p.parked ? '已收起' : '',
    })),
    ...history.map((item) => ({ key: undefined, id: item.id, title: item.title || '未命名对话', state: '' })),
  ];

  function exit() {
    if (!split) return;
    setSplit(undefined);
    if (split.temporary.size) {
      setPanes((all) =>
        all.filter((p) => !split.temporary.has(p.key) || p.place !== 'rest' || p.parked || p.dirty || hasQuotes(p.key))
      );
    }
  }
  function restore(id: string): Pane {
    return { ...box('rest'), id, model: modelFor(id) };
  }
  // 最后一扇窗口关闭后仍保留网格。第一个重新放回的对话接管空白主窗口。
  function showPanes(extra: Pane[], first: string | null) {
    const promote = first && !center.id && !center.origin;
    if (!extra.length && !promote) return;
    setPanes((all) => {
      const next = [...all, ...extra];
      if (!promote) return next;
      return next.map((p): Pane => {
        if (p.key === first) return { ...p, place: 'center', parked: false };
        if (p.key === center.key) return { ...p, place: 'rest' };
        return p;
      });
    });
  }
  function selectLayout(index = currentLayout, size = choices) {
    if (!anchor || size < 2 || size > limit) return;
    if (split && size === count) {
      setSplit({ ...split, layout: index });
      return;
    }
    const selected = split
      ? slots.filter((key): key is string => key !== null)
      : [center.key, ...related.filter((p) => p !== center && p.place !== 'rest').map((p) => p.key)];
    if (selected.indexOf(center.key) >= size) {
      selected.splice(selected.indexOf(center.key), 1);
      selected.unshift(center.key);
    }
    const next: Slot[] = selected.slice(0, size);
    const temporary = new Set(split?.temporary);
    const extra: Pane[] = [];
    for (const candidate of candidates) {
      if (next.length >= size) break;
      if (candidate.key) {
        if (!next.includes(candidate.key) && !split?.overlays.has(candidate.key)) next.push(candidate.key);
      } else if (candidate.id) {
        const pane = restore(candidate.id);
        extra.push(pane);
        temporary.add(pane.key);
        next.push(pane.key);
      }
    }
    while (next.length < size) next.push(null);
    showPanes(extra, next[0]);
    setSplit({ anchor, slots: next, layout: index, temporary, overlays: split?.overlays ?? new Map() });
  }

  function remove(key: string) {
    if (!split) return;
    const overlays = new Map(split.overlays);
    overlays.delete(key);
    setSplit({ ...split, overlays, slots: slots.map((k) => (k === key ? null : k)) });
  }
  function float(key: string, change: Partial<Box>) {
    if (!split) return;
    const base = split.overlays.get(key) ?? panes.find((p) => p.key === key)!;
    const { x, y, width, height } = { ...base, ...change };
    const overlays = new Map(split.overlays);
    overlays.set(key, { x, y, width, height, order: Date.now() });
    setSplit({ ...split, overlays, slots: slots.map((k) => (k === key ? null : k)) });
  }
  function drop(tile: number, id: string) {
    if (!byId.has(id)) return;
    const target = panes.find((p) => p.id === id || (p.origin && `fork-${p.key}` === id));
    fill(tile, { key: target?.key, id }, true);
  }
  function fill(tile: number, candidate: { key?: string; id?: string }, keep = false) {
    if (!split || slots[tile] !== null) return;
    const extra = !candidate.key && candidate.id ? restore(candidate.id) : undefined;
    const key = candidate.key ?? extra?.key;
    if (!key) return;
    const overlays = new Map(split.overlays);
    overlays.delete(key);
    const temporary = new Set(split.temporary);
    if (extra && keep) extra.parked = true;
    else if (extra) temporary.add(key);
    showPanes(extra ? [extra] : [], key);
    const next = slots.map((k) => (k === key ? null : k));
    next[tile] = key;
    setSplit({ ...split, slots: next, overlays, temporary });
  }
  function include(pane: Pane) {
    if (split) setSplit(includeInSplit(split, pane));
  }

  // 分屏只投影显示位置，拖出时不改变原来的停靠位置和窗口尺寸。
  const views = split
    ? panes.map((p): Pane => {
        const tile = slots.indexOf(p.key);
        const overlay = split.overlays.get(p.key);
        if (tile < 0 && !overlay) return { ...p, place: 'rest', parked: true };
        const place = p === center ? 'center' : 'float';
        return overlay ? { ...p, ...overlay, place, detached: true } : { ...p, place, tile };
      })
    : panes;
  const successor = [...slots, ...(split?.overlays.keys() ?? [])].find((key) => key && key !== center.key);
  const maxSize = Math.min(limit, Math.max(choices, related.length + history.length));
  return {
    views,
    count,
    choices,
    maxSize,
    currentLayout,
    selectLayout,
    exit,
    include,
    remove,
    float,
    fill,
    slots,
    drop,
    candidates,
    successor,
  };
}
