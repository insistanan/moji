import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { kinds, type Entry, type Card, type Register } from './Clip.tsx';
import { pinKey, readPins, writePins } from './pinStorage.ts';

function indexCards(root: HTMLElement, entries: Map<string, Entry>) {
  const cards: Card[] = [];
  let turn = 0,
    question = '',
    heading = '';
  for (const node of root.querySelectorAll<HTMLElement>(
    '.question, .answer > :is(h1,h2,h3,h4,h5,h6), .answer > .illustrated > :first-child, [data-clip]'
  )) {
    if (node.closest('.turn-extras')) continue;
    if (node.matches('.question')) {
      turn++;
      question = node.textContent ?? '';
      heading = '';
    } else if (node.dataset.clip) {
      const entry = entries.get(node.dataset.clip);
      if (!entry) continue;
      const label = kinds[entry.kind][0];
      const columns = Array.from(node.querySelectorAll('th'), (th) => th.textContent).join(' · ');
      const name = entry.title || heading || columns || question.slice(0, 60) || label;
      const search = [label, name, heading, question, node.textContent, entry.keywords, `第${turn}轮`]
        .join(' ')
        .toLowerCase();
      cards.push({ ...entry, name, search, turn });
    } else heading = node.textContent?.trim() ?? '';
  }
  return cards;
}

function restorePins(key: string) {
  try {
    return { pins: readPins(key), notice: '' };
  } catch {
    return { pins: [], notice: '无法读取此对话的固定记录。' };
  }
}

export function useCards(session: string, aliases: Map<string, string>) {
  const storageKey = pinKey(session);
  const [{ pins: stored, notice }, setSaved] = useState(() => restorePins(storageKey));
  useLayoutEffect(() => {
    function sync(event: StorageEvent) {
      if (event.storageArea === localStorage && (event.key === storageKey || event.key === null)) {
        setSaved(restorePins(storageKey));
      }
    }
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [storageKey]);
  const pins = useMemo(() => [...new Set(stored.map((id) => aliases.get(id) ?? id))], [stored, aliases]);
  const [cards, setCards] = useState<Card[]>([]);
  const entries = useRef(new Map<string, Entry>());
  const [revision, refresh] = useState(0);
  const register = useCallback<Register>((entry) => {
    entries.current.set(entry.id, entry);
    refresh((n) => n + 1);
    return () => {
      entries.current.delete(entry.id);
      refresh((n) => n + 1);
    };
  }, []);
  useLayoutEffect(() => {
    const root = document.querySelector<HTMLElement>(`[data-session="${CSS.escape(session)}"] main`);
    if (root) setCards(indexCards(root, entries.current));
  }, [revision, session]);
  const byId = useMemo(() => new Map(cards.map((card) => [card.id, card])), [cards]);
  const pinned = pins.flatMap((id) => byId.get(id) ?? []);
  function save(next: string[]) {
    try {
      writePins(storageKey, next);
      setSaved({ pins: next, notice: '' });
    } catch {
      setSaved({ pins: next, notice: '无法保存固定记录，本次更改仅在此页面有效。' });
    }
  }
  function toggle(id: string) {
    save(pins.includes(id) ? pins.filter((key) => key !== id) : [...pins, id]);
  }
  function move(index: number, by: number) {
    // 撤回期间不可见的卡片仍可能通过撤销恢复，只交换当前可见的两项。
    const order = [...pins];
    const from = order.indexOf(pinned[index].id);
    const to = order.indexOf(pinned[index + by].id);
    [order[from], order[to]] = [order[to], order[from]];
    save(order);
  }
  return { cards, byId, pins, pinned, notice, register, toggle, move };
}
