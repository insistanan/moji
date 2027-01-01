import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { kinds, type Entry, type Card, type Register } from './Clip.tsx';
import { pinKey, readPins } from './pinStorage.ts';
import { useRemembered } from '../workbench/windowMemory.tsx';

function indexCards(root: HTMLElement, entries: Map<HTMLElement, Entry>) {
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
    } else if (node.hasAttribute('data-clip')) {
      const entry = entries.get(node);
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

export function useCards(session: string, aliases: Map<string, string>, main: HTMLElement | null) {
  const [initial] = useState(() => restorePins(pinKey(session)));
  const [{ pins: stored, notice }, setSaved] = useRemembered('boardPins', initial);
  const order = useMemo(() => [...new Set(stored.map((id) => aliases.get(id) ?? id))], [stored, aliases]);
  const [cards, setCards] = useState<Card[]>([]);
  const [pinError, setPinError] = useState('');
  const entries = useRef(new Map<HTMLElement, Entry>());
  const [revision, refresh] = useState(0);
  const register = useCallback<Register>((entry) => {
    entries.current.set(entry.node, entry);
    refresh((n) => n + 1);
    return () => {
      entries.current.delete(entry.node);
      refresh((n) => n + 1);
    };
  }, []);
  useLayoutEffect(() => {
    setCards(main ? indexCards(main, entries.current) : []);
  }, [revision, main]);
  const byId = useMemo(() => new Map(cards.map((card) => [card.id, card])), [cards]);
  // 撤回的卡片保留在固定顺序中，图钉和对照板只展示当前正文中的卡片。
  const pinned = order.flatMap((id) => byId.get(id) ?? []);
  const pins = pinned.map((card) => card.id);
  function save(next: string[]) {
    setPinError('');
    setSaved({ pins: next, notice: '' });
  }
  function toggle(id: string) {
    if (!byId.has(id)) {
      setPinError('未找到这张卡片，请重新打开对话后再试。');
      return false;
    }
    const adding = !pins.includes(id);
    save(adding ? [...order, id] : order.filter((key) => key !== id));
    return adding;
  }
  function move(index: number, by: number) {
    const next = [...order];
    const from = next.indexOf(pins[index]);
    const to = next.indexOf(pins[index + by]);
    [next[from], next[to]] = [next[to], next[from]];
    save(next);
  }
  return { cards, byId, pins, pinned, notice: pinError || notice, register, toggle, move };
}
